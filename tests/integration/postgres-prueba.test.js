const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, cabecerasNegocio } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { aleatorio, resumen, crearCsrf, opcionesCookie } = require('../../server/lib/sesion-plataforma');
const calendario = require('../../server/domain/suscripciones');
const planes = require('../../server/repositories/planes.repo');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');

const permisos = ['sesion', 'negocios.leer', 'suscripciones.leer', 'suscripciones.gestionar'];
const instalar = () => ejecutarMigracionesPlataforma({ suscripciones: true, pruebas: true });
const conceder = (tenantId, duracionDias = 2) => ({
    tenantId, tipo: 'conceder_prueba', operacionId: randomUUID(), revisionEsperada: 0, duracionDias
});
const convertir = ({ tenantId, operacionId }, revisionPlan = 1) => ({
    tenantId, tipo: 'convertir_prueba', operacionId: randomUUID(), revisionEsperada: 0, pruebaId: operacionId, revisionPlan
});
const alta = (tenantId, efectivaDesde) => ({
    tenantId, tipo: 'alta', operacionId: randomUUID(), revisionEsperada: 0, efectivaDesde
});
const asignar = (control, tenantId, revision = 1) => control.query(`
    INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
    VALUES ($1,$2,'premium',1,$3)`, [tenantId, revision, randomUUID()]);
function resultado(res) {
    assert.equal(res.ok, true, res.error);
    return res.data;
}

async function escenario(t, comprobar, operativo = false) {
    const anterior = process.env;
    process.env = {
        ...anterior, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', PORT: '3000', POS_E2E_BOUND_PORT: '3000',
        PANEL_HABILITADO: 'true', SESSION_SECRET: aleatorio(), PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio()
    };
    t.after(() => { process.env = anterior; });
    const acciones = await import('../../server/actions/suscripciones.actions.js');
    await conBasesPostgres(operativo ? ['control', 'a', 'b'] : ['control'], async (pools, plan) => {
        const { control } = pools;
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await instalar();
        const crear = async slug => (await crearTenant({ nombre: slug, slug, databaseName: plan[slug]?.base ?? slug })).tenant_id;
        const a = await crear('a');
        const b = await crear('b');
        const actor = randomUUID();
        await control.query(`INSERT INTO plataforma_identidad (id,usuario,password_hash,estado,permisos,factor,ultimo_paso)
            VALUES ($1,'titular',$2,'activa',$3,$4,1)`, [actor, aleatorio(), permisos, aleatorio()]);
        let headers;
        let csrf;
        t.mock.method(require('next/headers'), 'headers', async () => headers);
        async function panel(https = false) {
            const origen = https ? 'https://panel.admicash.com' : 'http://panel.localhost:3000';
            Object.assign(process.env, {
                PANEL_ORIGEN: origen, TENANT_HOST_SUFFIX: https ? 'admicash.com' : 'localhost',
                TRUST_PROXY: String(https), PANEL_PROXY_SECRET: aleatorio()
            });
            const token = aleatorio();
            csrf = crearCsrf(origen, 'sesion', token);
            headers = new Headers({ host: new URL(origen).host, origin: origen,
                cookie: opcionesCookie(origen, 'sesion').name + '=' + token });
            if (https) {
                headers.set('x-forwarded-proto', 'https');
                headers.set('x-panel-ingress', process.env.PANEL_PROXY_SECRET);
            }
            await control.query(`INSERT INTO plataforma_sesiones (resumen,actor,mfa_en,actividad_en)
                VALUES ($1,$2,now() - interval '1 second',now() - interval '1 second')`,
            [resumen(origen, 'sesion', token), actor]);
            return headers;
        }
        await panel();
        const fecha = calendario.fechaLaPaz;
        let instante = '2024-02-28T20:00:00Z';
        t.mock.method(calendario, 'fechaLaPaz', () => fecha(Date.parse(instante)));
        await comprobar({
            a, b, actor, crear, control, pools, plan, panel, reloj: valor => { instante = valor; },
            registrar: datos => acciones.registrarSuscripcionPlataforma({ csrf, ...datos }),
            ficha: (tenantId = a) => acciones.consultarSuscripcionPlataforma({ tenantId, csrf }),
            resumenCentral: () => acciones.resumenSuscripcionesPlataforma({ csrf }),
            local: (slug, token) => { headers = cabecerasNegocio(slug, token); },
            leer: acciones.consultarVigenciaLocalAction
        });
    });
}

test('16.05 · una concesión en competencia, reintento y resumen sin duplicados', t =>
    escenario(t, async ({ a, b, actor, crear, registrar, ficha, resumenCentral, control, panel, reloj }) => {
        const peticiones = [conceder(a), conceder(a, 7)];
        const respuestas = await Promise.all(peticiones.map(registrar));
        assert.deepEqual(respuestas.map(r => r.status).sort(), [200, 409]);
        const indice = respuestas.findIndex(r => r.ok);
        const original = peticiones[indice];
        assert.equal((await control.query('SELECT * FROM plataforma_pruebas')).rowCount, 1);
        await control.query("UPDATE control_tenants SET nombre='Otro', slug='otro' WHERE tenant_id=$1", [a]);
        await control.query("UPDATE plataforma_identidad SET usuario='otro' WHERE id=$1", [actor]);
        await panel(true);
        reloj('2024-02-29T08:00Z');
        assert.deepEqual(await registrar(original), respuestas[indice]);
        for (const solicitud of [conceder(a), { ...original, duracionDias: 3 }, { ...original, tenantId: b },
            { ...alta(b, '2024-02-29'), operacionId: original.operacionId }, alta(a, '2024-02-29')]) {
            assert.equal((await registrar(solicitud)).status, 409);
        }
        assert.equal(resultado(await ficha()).prueba.inicio, '2024-02-28');
        resultado(await registrar(alta(b, '2024-02-29')));
        assert.equal((await registrar(conceder(b))).status, 409);
        await crear('c');
        const lista = resultado(await resumenCentral());
        assert.equal(lista.total, 3);
        assert.deepEqual(lista.totales, {
            sin_registro: 1, programada: 0, vigente: 1, gracia: 0, vencida: 0, cancelada: 0, prueba: 1
        });
        assert.equal(new Set(lista.listado.map(n => n.tenantId)).size, 3);
        assert.equal(lista.listado.find(n => n.tenantId === a).estado, 'prueba');
        assert.deepEqual(lista.proximos.map(n => n.tenantId), [a, b]);
    }));

test('16.05 · conversión única con plan confirmado, incluso tras el corte y un cambio de plan', t =>
    escenario(t, async ({ a, b, registrar, ficha, resumenCentral, control, reloj }) => {
        const inicio = conceder(a);
        const cambio = convertir(inicio);
        const [concedida, repeticion] = await Promise.all([registrar(inicio), registrar(inicio)]);
        assert.equal(resultado(concedida).fin, '2024-03-01');
        assert.deepEqual(repeticion, concedida);
        assert.equal((await registrar(cambio)).status, 409);
        await asignar(control, a);
        await asignar(control, a, 2);
        assert.equal((await registrar(cambio)).status, 409);
        cambio.revisionPlan = 2;
        assert.equal((await registrar({ ...cambio, pruebaId: randomUUID() })).status, 409);
        reloj('2024-03-01T03:59:59.999Z');
        const [primera, repetida] = await Promise.all([registrar(cambio), registrar(cambio)]);
        assert.deepEqual(primera, repetida);
        assert.equal(resultado(primera).venceEl, '2024-03-29');
        assert.equal(primera.data.efectivaDesde, '2024-02-29');
        await asignar(control, a, 3);
        reloj('2024-03-01T04:00:00Z');
        assert.deepEqual(await registrar(inicio), concedida);
        assert.deepEqual(await registrar(cambio), primera);
        for (const solicitud of [convertir(inicio, 3), { ...cambio, revisionPlan: 3 }, { ...cambio, tenantId: b },
            { ...alta(a, '2024-02-29'), operacionId: cambio.operacionId }, conceder(a)]) {
            assert.equal((await registrar(solicitud)).status, 409);
        }
        assert.equal((await registrar({ ...cambio, tipo: 'expirar_prueba' })).status, 400);
        const actual = resultado(await ficha());
        assert.equal(actual.estado, 'vigente');
        assert.equal(actual.prueba.estado, 'convertida');
        assert.equal(actual.prueba.fin, '2024-03-01');
        assert.equal(actual.prueba.conversion.revisionPlan, 2);
        assert.equal(actual.prueba.conversion.operacionId, cambio.operacionId);
        assert.equal(actual.historial.length, 1);
        assert.equal((await control.query('SELECT * FROM plataforma_suscripciones')).rowCount, 1);
        const lista = resultado(await resumenCentral());
        assert.deepEqual([lista.totales.prueba, lista.totales.vigente, lista.total], [0, 1, 2]);
        assert.deepEqual(lista.proximos, [{ tenantId: a, venceEl: '2024-03-29' }]);
        resultado(await registrar({ tenantId: a, tipo: 'renovar', operacionId: randomUUID(),
            revisionEsperada: 1, efectivaDesde: '2024-03-01' }));
        assert.deepEqual(await registrar(cambio), primera);
        assert.equal(resultado(await ficha()).venceEl, '2024-04-29');
    }));

test('16.05 · una prueba y un alta ordinaria en competencia no se solapan', t =>
    escenario(t, async ({ a, registrar, control }) => {
        const respuestas = await Promise.all([registrar(conceder(a)), registrar(alta(a, '2024-02-28'))]);
        assert.deepEqual(respuestas.map(r => r.status).sort(), [200, 409]);
        const { rows } = await control.query(`
            SELECT tenant_id FROM plataforma_pruebas UNION ALL SELECT tenant_id FROM plataforma_suscripciones
        `);
        assert.deepEqual(rows, [{ tenant_id: a }]);
    }));

test('16.05 · aislamiento local, cambio de usuario y vencimiento sin proceso periódico', t =>
    escenario(t, async ({ a, b, control, pools, plan, panel, local, leer, registrar, ficha, resumenCentral, reloj }) => {
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ a: plan.a.url, b: plan.b.url });
        for (const [slug, id] of [['a', a], ['b', b]]) {
            const pool = pools[slug];
            const version = await ejecutarMigracionesEnPool(pool);
            const historial = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
            assert.deepEqual(historial.rows.map(r => r.version), Array.from({ length: version }, (_, i) => i + 1));
            await pool.query(`INSERT INTO usuarios (id,tenant_id,nombre,nombre_usuario,pin_o_password,rol)
                VALUES (7,$1,'Ana','ana','','propietario'),(8,$1,'Luis','luis','','admin')`, [id]);
            await pool.query('INSERT INTO productos (id,nombre,precio) VALUES (1,$1,25)', [slug]);
            await asignar(control, id);
        }
        const token = (tenantId, id = 7) => crearTokenSesion({ tenantId, id, nombre: 'Prueba', rol: id === 7 ? 'propietario' : 'admin' });
        const peticion = conceder(a);
        resultado(await registrar(peticion));
        const otra = conceder(b);
        resultado(await registrar(otra));
        resultado(await registrar(convertir(otra)));
        const propietario = await token(a);
        local('b', propietario);
        assert.equal((await leer()).ok, false);
        local('a', propietario);
        const inicio = resultado(await leer({ tenantId: b }));
        assert.deepEqual(inicio.prueba, { inicio: '2024-02-28', fin: '2024-03-01', duracionDias: 2, diasRestantes: 2, estado: 'prueba' });
        assert.equal(inicio.apertura, true);
        // Un propietario del comercio no puede usar las operaciones centrales
        // para extender su prueba ni conceder otra, aunque conozca el UUID.
        for (const solicitud of [{ ...peticion, duracionDias: 365 }, conceder(a, 365), convertir(peticion)]) {
            assert.equal((await registrar(solicitud)).ok, false);
        }
        assert.deepEqual(resultado(await leer()).prueba, inicio.prueba);
        reloj('2024-03-01T03:59:59Z');
        for (const id of [7, 8]) {
            local('a', await token(a, id));
            assert.equal(resultado(await leer()).prueba.diasRestantes, 1);
        }
        reloj('2024-03-01T04:00:00Z');
        const fin = resultado(await leer());
        assert.deepEqual([fin.estado, fin.apertura, fin.consultar, fin.filtrar, fin.prueba.diasRestantes],
            ['vencida', false, false, false, 0]);
        const contexto = { tenantId: a, tenant: { tenant_id: a } };
        await assert.rejects(ejecutarConContextoTenant(contexto, planes.exigirAperturaLocal), { status: 403 });
        local('b', await token(b));
        assert.equal(resultado(await leer()).estado, 'vigente');
        for (const slug of ['a', 'b']) {
            assert.deepEqual((await pools[slug].query('SELECT nombre FROM productos WHERE id=1')).rows, [{ nombre: slug }]);
        }
        await panel();
        assert.equal(resultado(await resumenCentral()).totales.vencida, 1);
        assert.equal((await registrar(convertir(peticion))).status, 409);
        assert.equal((await registrar(conceder(a))).status, 409);
        resultado(await registrar(alta(a, '2024-03-01')));
        const actual = resultado(await ficha());
        assert.equal(actual.estado, 'vigente');
        assert.equal(actual.prueba.estado, 'vencida');
        assert.equal(actual.prueba.conversion, null);
    }, true));

test('16.05 · la extensión conserva v3, admite instalación concurrente y revierte el DDL si falla', () =>
    conBasesPostgres(['previa', 'fallo'], async ({ previa, fallo }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.previa.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma({ suscripciones: true });
        const { tenant_id: id } = await crearTenant({ nombre: 'Anterior', slug: 'antes', databaseName: 'antes' });
        await previa.query(`INSERT INTO plataforma_suscripciones
            (tenant_id,revision,operacion_id,tipo,efectiva_desde,vence_el,dia_ancla)
            VALUES ($1,1,$2,'alta','2024-01-01','2024-02-01',1)`, [id, randomUUID()]);
        const inventario = async () => (await previa.query(`
            SELECT * FROM control_tenants JOIN plataforma_suscripciones USING (tenant_id)
            CROSS JOIN plataforma_migraciones ORDER BY version`)).rows;
        const original = await inventario();
        assert.deepEqual(original.map(f => f.version), [1, 2, 3]);
        await Promise.all([instalar(), instalar()]);
        assert.deepEqual(await inventario(), original);
        assert.equal((await previa.query('SELECT * FROM plataforma_pruebas')).rowCount, 0);
        process.env.CONTROL_DATABASE_URL = plan.fallo.url;
        await ejecutarMigracionesControl();
        await fallo.query('CREATE TABLE plataforma_conversiones (id int)');
        await assert.rejects(instalar());
        assert.deepEqual((await fallo.query(`SELECT to_regclass('plataforma_pruebas') AS pruebas,
            to_regclass('plataforma_migraciones') AS historial`)).rows, [{ pruebas: null, historial: null }]);
    }));

test('16.05 · acceso central por petición, auditoría y rechazo sin escrituras comerciales', t =>
    escenario(t, async ({ a, b, actor, control, panel, registrar, ficha, resumenCentral }) => {
        const solicitud = conceder(a);
        const acceso = await panel(true);
        const ingreso = acceso.get('x-panel-ingress');
        acceso.delete('x-panel-ingress');
        assert.equal((await registrar(solicitud)).ok, false);
        acceso.set('x-panel-ingress', ingreso);
        acceso.set('origin', 'https://a.admicash.com');
        assert.equal((await registrar(solicitud)).ok, false);
        acceso.set('origin', 'https://panel.admicash.com');
        acceso.set('host', 'a.admicash.com');
        assert.equal((await registrar(solicitud)).ok, false);
        await panel();
        assert.equal((await registrar({ ...solicitud, csrf: 'invalido' })).ok, false);
        assert.equal((await registrar({ ...solicitud, duracionDias: 0 })).status, 400);
        assert.equal((await registrar(conceder(randomUUID()))).status, 404);
        const autorizar = lista => control.query('UPDATE plataforma_identidad SET permisos=$1 WHERE id=$2', [lista, actor]);
        await autorizar(['sesion', 'negocios.leer']);
        for (const accion of [ficha, resumenCentral, () => registrar(solicitud)]) assert.equal((await accion()).status, 403);
        await autorizar(permisos);
        await control.query('UPDATE plataforma_sesiones SET revocada_en=now() WHERE actor=$1', [actor]);
        assert.equal((await registrar(solicitud)).ok, false);
        await panel();
        await control.query("UPDATE control_tenants SET estado='suspendido' WHERE tenant_id=$1", [b]);
        assert.equal((await registrar(conceder(b))).status, 409);
        assert.equal((await control.query('SELECT * FROM plataforma_pruebas')).rowCount, 0);
        resultado(await registrar(solicitud));
        const eventos = (await control.query(`SELECT actor, destino, resultado, motivo FROM plataforma_eventos
            WHERE operacion='suscripciones.gestionar' AND correlacion=$1 ORDER BY resultado`, [solicitud.operacionId])).rows;
        assert.deepEqual(eventos, [
            { actor, destino: a, resultado: 'aceptado', motivo: 'ok' },
            { actor, destino: a, resultado: 'rechazado', motivo: 'permiso' }
        ]);
        await asignar(control, a);
        await autorizar(['sesion', 'negocios.leer', 'suscripciones.leer']);
        assert.equal((await registrar(convertir(solicitud))).status, 403);
        assert.equal(resultado(await ficha()).puedeGestionar, false);
        assert.equal((await control.query('SELECT * FROM plataforma_suscripciones')).rowCount, 0);
    }));

test('16.05 · un fallo de auditoría revierte concesión y conversión, el reintento conserva el historial', t =>
    escenario(t, async ({ a, control, registrar, ficha }) => {
        await asignar(control, a);
        await control.query(`CREATE TRIGGER simular_fallo BEFORE INSERT ON plataforma_eventos FOR EACH ROW
            WHEN (NEW.operacion='suscripciones.gestionar' AND NEW.resultado='aceptado')
            EXECUTE FUNCTION proteger_eventos_plataforma()`);
        const inicio = conceder(a);
        for (const solicitud of [inicio, convertir(inicio)]) {
            const antes = resultado(await ficha());
            const fallo = await registrar(solicitud);
            assert.equal(fallo.status, 503);
            assert.doesNotMatch(fallo.error, /plataforma_eventos|inserción/);
            assert.deepEqual(resultado(await ficha()), antes);
            await control.query('ALTER TABLE plataforma_eventos DISABLE TRIGGER simular_fallo');
            resultado(await registrar(solicitud));
            await control.query('ALTER TABLE plataforma_eventos ENABLE TRIGGER simular_fallo');
        }
        assert.equal(resultado(await ficha()).prueba.estado, 'convertida');
        await assert.rejects(control.query('UPDATE plataforma_pruebas SET fin=fin WHERE tenant_id=$1', [a]), /solo inserción/);
        await assert.rejects(control.query('UPDATE plataforma_conversiones SET revision_plan=1 WHERE tenant_id=$1', [a]), /solo inserción/);
    }));
