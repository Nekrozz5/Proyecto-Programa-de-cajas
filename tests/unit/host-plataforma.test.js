const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const {
    clasificarHost, exigirOrigen, esRutaPlataforma
} = require('../../server/tenancy/host-plataforma');
const { validarSlug } = require('../../server/tenancy/tenant-registry');

const local = {
    NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: 'localhost',
    PORT: '45920', POS_E2E_BOUND_PORT: '45920', PANEL_HABILITADO: 'true',
    PANEL_ORIGEN: 'http://panel.localhost:45920', ALLOWED_ORIGINS: '*.localhost:45920'
};
const produccion = {
    ...local, NODE_ENV: 'production', TENANT_HOST_SUFFIX: 'admicash.com', PORT: '3000',
    TRUST_PROXY: 'true', PANEL_ORIGEN: 'https://panel.admicash.com',
    PANEL_PROXY_SECRET: randomBytes(32).toString('hex')
};
const ingreso = { 'x-forwarded-proto': 'https', 'x-panel-ingress': produccion.PANEL_PROXY_SECRET };

function entrada(host, extras = {}, env = local) {
    return clasificarHost(new Headers({ host, ...extras }), env);
}

test('reserva normalizada para el alta, con etiquetas vecinas válidas', () => {
    for (const slug of ['panel', 'PANEL', ' \tPanel ']) assert.throws(() => validarSlug(slug), /reservado/);
    assert.equal(validarSlug(' PANEL-2 '), 'panel-2');
    for (const slug of ['panel-', '-panel', 'a.b', 'a'.repeat(64)]) assert.throws(() => validarSlug(slug));
});

test('H08, H10 y H11 · una sola etiqueta y autoridad, sin ambigüedad de puerto ni de proxy', () => {
    assert.equal(entrada('PaNeL.LOCALHOST:45920').panel, true);
    assert.equal(entrada('PANEL-2.localhost:45920').panel, false);
    for (const nombre of ['', 'localhost', 'panel.localhost.ajeno.test', 'panel.localhost.', 'x.panel.localhost',
        '-panel.localhost', 'pan el.localhost', 'a@panel.localhost', 'panel.localhost/ruta',
        'á.localhost', 'a'.repeat(64) + '.localhost', 'panel.localhost:45920,panel.localhost']) {
        assert.throws(() => entrada(`${nombre}:45920`), { status: 400 });
    }
    for (const puerto of ['', ':', ':3000', ':045920', ':0', ':65536', ':45920:443', ':+45920', ':45920x']) {
        assert.throws(() => entrada('panel.localhost' + puerto), { status: 400 });
    }
    for (const extras of [
        { 'x-forwarded-host': 'cafeteria.localhost:45920' },
        { 'x-forwarded-host': 'panel.localhost:45920, panel.localhost:45920' },
        { 'x-forwarded-port': '80' }, { forwarded: 'host=panel.localhost:45920' }
    ]) assert.throws(() => entrada('panel.localhost:45920', extras), { status: 400 });
    assert.throws(() => entrada('cafeteria.localhost:45920', { 'x-forwarded-host': 'panel.localhost:45920' }), { status: 400 });
    assert.throws(() => entrada('panel.localhost:45920', { 'x-forwarded-proto': 'https' }), { status: 403 });
});

test('H12 · HTTPS y prueba del intermediario para el panel publicado, sin confiar en el puerto interno', () => {
    const host = 'panel.admicash.com';
    assert.equal(entrada(host + ':443', { ...ingreso, 'x-forwarded-host': host }, produccion).origen, produccion.PANEL_ORIGEN);
    assert.throws(() => entrada(host + ':3000', ingreso, produccion), { status: 400 });
    for (const extras of [{}, { 'x-forwarded-proto': 'https' }, { ...ingreso, 'x-forwarded-proto': 'http' },
        { ...ingreso, 'x-forwarded-proto': 'https,http' }, { ...ingreso, 'x-panel-ingress': 'a'.repeat(64) }]) {
        assert.throws(() => entrada(host, extras, produccion), { status: 403 });
    }
    assert.throws(() => entrada(host, ingreso, { ...produccion, TRUST_PROXY: 'false' }), { status: 403 });
    assert.throws(() => entrada(host, ingreso, { ...produccion, PANEL_PROXY_SECRET: '' }), { status: 503 });
    const balanceador = { ...produccion, TENANT_HOST_SUFFIX: 'pos.test' };
    assert.throws(() => entrada('panel.pos.test', {}, balanceador), { status: 404 });
    assert.equal(entrada('a.pos.test:80', {}, balanceador).origen, 'http://a.pos.test');
    assert.equal(entrada('a.admicash.com', { 'x-forwarded-proto': 'https' }, produccion).panel, false);
});

test('H13–H16 · origen exacto aun con comodín, incluidas acciones sin Referer', () => {
    for (const slug of ['panel', 'cafeteria', 'otro-negocio']) {
        const host = `${slug}.localhost:45920`;
        const destino = entrada(host);
        const validar = (origin, method = 'POST') => exigirOrigen({
            method, headers: new Headers(origin === undefined ? { referer: destino.origen } : { origin })
        }, destino);
        validar(destino.origen);
        validar(undefined, 'GET');
        validar(undefined, 'HEAD');
        for (const ajeno of [undefined, 'null', '', 'http://ajeno.test:45920', 'http://hermano.localhost:45920',
            `https://${host}`, `http://${slug}.localhost:3000`, destino.origen + '/', destino.origen + '?',
            destino.origen + '#', destino.origen + ', ' + destino.origen]) {
            for (const metodo of ['POST', 'PUT', 'PATCH', 'DELETE']) {
                assert.throws(() => validar(ajeno, metodo), { status: 403 });
            }
            if (ajeno !== undefined) assert.throws(() => validar(ajeno, 'GET'), { status: 403 });
        }
    }
});

test('H18–H22 · el fallo o apagado del panel deja al negocio disponible', () => {
    for (const [opciones, status] of [
        [{ PANEL_HABILITADO: undefined }, 404], [{ PANEL_HABILITADO: 'false' }, 404],
        [{ PANEL_ORIGEN: undefined }, 503], [{ PANEL_ORIGEN: 'http://a.localhost:45920' }, 503],
        [{ PANEL_ORIGEN: 'http://panel.localhost:45920/login' }, 503], [{ POS_E2E_BOUND_PORT: undefined }, 503]
    ]) {
        const env = { ...local, ...opciones };
        assert.throws(() => entrada('panel.localhost:45920', {}, env), { status });
        assert.equal(entrada('cafeteria.localhost:45920', {}, env).slug, 'cafeteria');
    }
    for (const opciones of [{ TENANCY_MODE: '' }, { TENANT_HOST_SUFFIX: '' }, { PORT: '0' },
        { TENANT_HOST_SUFFIX: '.localhost' }, { NODE_ENV: 'production' }]) {
        assert.throws(() => entrada('a.localhost:45920', {}, { ...local, ...opciones }), { status: 503 });
    }
});

test('T09–T10 · segmentos completos de la plataforma', () => {
    for (const ruta of ['/plataforma', '/plataforma/', '/PLATAFORMA/a', '/api/plataforma/negocios']) {
        assert.equal(esRutaPlataforma(ruta), true);
    }
    for (const ruta of ['/plataforma-2', '/api/plataformas', '/caja/plataforma']) {
        assert.equal(esRutaPlataforma(ruta), false);
    }
});

test('HTTPS de negocio conserva el origen público cuando Next completa el puerto del contenedor', () => {
    const host = 'cafeteria.admicash.com';
    const origen = 'https://' + host;
    const cabeceras = {
        'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-port': produccion.PORT
    };
    for (const puerto of ['443', produccion.PORT]) {
        const negocio = entrada(host, { ...cabeceras, 'x-forwarded-port': puerto }, produccion);
        assert.equal(negocio.slug, 'cafeteria');
        assert.equal(negocio.origen, origen);
        assert.equal(negocio.perfilHost.puerto, '443');
        exigirOrigen({ method: 'GET', headers: new Headers() }, negocio);
        exigirOrigen({ method: 'POST', headers: new Headers({ origin: origen }) }, negocio);
        for (const origin of [origen + ':3000', 'https://otro.admicash.com']) {
            assert.throws(() => exigirOrigen({ method: 'POST', headers: new Headers({ origin }) }, negocio),
                { status: 403 });
        }
    }
    for (const puerto of ['80', '3001', '3000, 443', '03000']) {
        assert.throws(() => entrada(host, { ...cabeceras, 'x-forwarded-port': puerto }, produccion), { status: 400 });
    }
    assert.throws(() => entrada(host + ':3000', cabeceras, produccion), { status: 400 });
    assert.throws(() => entrada(host, { ...cabeceras, 'x-forwarded-host': host + ':3000' }, produccion), { status: 400 });
    assert.throws(() => entrada(host, cabeceras, { ...produccion, PORT: '4000' }), { status: 400 });
    assert.throws(() => entrada(host, cabeceras, { ...produccion, TRUST_PROXY: 'false' }));
    assert.throws(() => entrada(host, { ...cabeceras, 'x-forwarded-proto': 'http' }, produccion));
    assert.throws(() => entrada('panel.admicash.com', { ...ingreso, 'x-forwarded-port': produccion.PORT },
        produccion), { status: 400 });
});
