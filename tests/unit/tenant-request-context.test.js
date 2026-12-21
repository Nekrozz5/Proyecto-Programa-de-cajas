const test = require('node:test');
const assert = require('node:assert/strict');

const { ejecutarRequestEnTenant, exigirEntradaPlataforma } = require('../../server/tenancy/request-context');
const { limpiarCookieSesion } = require('../../server/lib/sesion');

test('resolución de tenant inválida devuelve JSON en vez de dejar escapar una respuesta HTML/vacía', async () => {
    const previo = process.env.TENANT_HOST_SUFFIX;
    const modoPrevio = process.env.TENANCY_MODE;
    process.env.TENANT_HOST_SUFFIX = 'localhost';
    process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';

    try {
        const respuesta = await ejecutarRequestEnTenant(
            { headers: new Headers({ host: 'localhost:3000' }) },
            async () => {
                throw new Error('La función no debe ejecutarse sin tenant válido.');
            }
        );

        assert.equal(respuesta.status, 400);
        assert.equal(respuesta.headers.get('content-type'), 'application/json');
        assert.deepEqual(await respuesta.json(), {
            ok: false,
            error: 'El host no pertenece al dominio multi-negocio configurado.'
        });
    } finally {
        if (previo === undefined) delete process.env.TENANT_HOST_SUFFIX;
        else process.env.TENANT_HOST_SUFFIX = previo;
        if (modoPrevio === undefined) delete process.env.TENANCY_MODE;
        else process.env.TENANCY_MODE = modoPrevio;
    }
});

test('sin Proxy · las entradas cruzadas y las escrituras sin origen se rechazan antes de control', async (t) => {
    const previo = process.env;
    process.env = {
        ...previo, NODE_ENV: 'test', TENANT_HOST_SUFFIX: 'localhost', TENANCY_MODE: 'AWS_MULTI_TENANT',
        CONTROL_DATABASE_URL: '', PORT: '3000', POS_E2E_BOUND_PORT: '3000',
        PANEL_HABILITADO: 'true', PANEL_ORIGEN: 'http://panel.localhost:3000'
    };
    t.after(() => { process.env = previo; });
    const panel = 'panel.localhost:3000';
    const negocio = 'cafeteria.localhost:3000';
    const operacion = t.mock.fn();
    for (const [host, ruta, origin, status] of [
        [panel, '/api/auth', `http://${panel}`, 404],
        [negocio, '/api/plataforma/login', `http://${negocio}`, 404],
        [negocio, '/api/auth', undefined, 403],
        [negocio, '/api/auth', `http://${panel}`, 403],
        ['cafeteria.localhost:3001', '/api/auth', null, 400]
    ]) {
        const request = new Request(`http://${host}${ruta}`, {
            method: 'POST', headers: origin ? { host, origin } : { host }
        });
        const respuesta = await ejecutarRequestEnTenant(request, operacion);
        assert.equal(respuesta.status, status);
        assert.equal((await respuesta.json()).ok, false);
        assert.throws(() => limpiarCookieSesion({ cookies: { set: operacion } }, request), { status });
    }
    assert.equal(operacion.mock.callCount(), 0);
    for (const [host, origin, status] of [[negocio, negocio, 404], [panel, negocio, 403], [panel, panel, 503]]) {
        const headers = new Headers({ host, origin: `http://${origin}` });
        await assert.rejects(exigirEntradaPlataforma({ method: 'POST', headers }), { status });
    }
});
