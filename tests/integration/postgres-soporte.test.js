const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { conBasesPostgres, cabecerasNegocio } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { crearCsrf, resumen } = require('../../server/lib/sesion-plataforma');
const acciones = require('../../server/actions/soporte.actions.js');

const permisos = ['sesion', 'negocios.leer', 'soporte.leer', 'soporte.gestionar', 'soporte.interno'];
const aleatorio = () => randomBytes(32).toString('hex');
const solicitud = () => ({ operacionId: randomUUID(), asunto: 'Impresora', texto: 'Falta el papel' });

function prueba(nombre, ejecutar) {
    test(nombre, { timeout: 30000 }, async t => {
        const previo = process.env;
        const origen = 'http://panel.localhost:3000';
        process.env = {
            ...previo, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: 'localhost',
            PORT: '3000', POS_E2E_BOUND_PORT: '3000', PANEL_HABILITADO: 'true', PANEL_ORIGEN: origen,
            SESSION_SECRET: aleatorio(), PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio()
        };
        t.after(() => { process.env = previo; });
        await conBasesPostgres(['control', 'a', 'b'], async (pools, plan) => {
            const { control } = pools;
            process.env.CONTROL_DATABASE_URL = plan.control.url;
            process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ a: plan.a.url, b: plan.b.url });
            await ejecutarMigracionesControl();
            await ejecutarMigracionesPlataforma({ soporte: true });
            assert.deepEqual((await control.query('SELECT version FROM plataforma_migraciones')).rows, [{ version: 1 }]);
            const tenants = {};
            const sesiones = {};
            for (const slug of ['a', 'b']) {
                const { tenant_id: tenantId } = await crearTenant({ slug, nombre: slug, databaseName: plan[slug].base });
                tenants[slug] = tenantId;
                await ejecutarMigracionesEnPool(pools[slug]);
                for (const [id, rol] of [[7, 'propietario'], [8, 'propietario'], [9, 'admin'], [10, 'developer']]) {
                    const nombre = 'persona' + id;
                    await pools[slug].query(`INSERT INTO usuarios
                        (id, tenant_id, nombre, nombre_usuario, pin_o_password, rol) VALUES ($1,$2,$3,$3,$4,$5)`,
                    [id, tenantId, nombre, aleatorio(), rol]);
                    sesiones[slug + id] = await crearTokenSesion({ id, nombre, rol, tenantId });
                }
            }
            const titular = randomUUID();
            const token = aleatorio();
            const csrf = crearCsrf(origen, 'sesion', token);
            await control.query(`INSERT INTO plataforma_identidad
                (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
                VALUES ($1,'titular',$2,'activa',$3,$4,1)`, [titular, aleatorio(), permisos, aleatorio()]);
            await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
                VALUES ($1,$2,now() - interval '1 second',now() - interval '1 second')`,
            [resumen(origen, 'sesion', token), titular]);
            let cabeceras;
            t.mock.method(require('next/headers'), 'headers', async () => cabeceras);
            function local(slug = 'a', id = 7, destino = slug) {
                cabeceras = cabecerasNegocio(destino, sesiones[slug + id]);
                return cabeceras;
            }
            function panel() {
                cabeceras = new Headers({
                    host: 'panel.localhost:3000', origin: origen, cookie: 'prueba_admicash_panel=' + token
                });
                return cabeceras;
            }
            local();
            await ejecutar({ control, local, panel, csrf, titular, tenants });
        });
    });
}

test('18.02 · extensión opcional sobre control v3, conciliación y rechazo de instalación parcial', async () => {
    await conBasesPostgres(['control'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma({ suscripciones: true });
        const negocio = await crearTenant({ slug: 'uno', nombre: 'Uno', databaseName: 'sintetica' });
        assert.equal((await control.query("SELECT to_regclass('soporte_casos') AS tabla")).rows[0].tabla, null);
        await ejecutarMigracionesPlataforma({ soporte: true });
        await ejecutarMigracionesPlataforma({ soporte: true });
        assert.deepEqual((await control.query('SELECT * FROM control_tenants')).rows, [negocio]);
        assert.deepEqual((await control.query('SELECT version FROM plataforma_migraciones ORDER BY version')).rows,
            [{ version: 1 }, { version: 2 }, { version: 3 }]);
        await control.query('ALTER TABLE soporte_historial DISABLE TRIGGER soporte_historial_inmutable');
        await assert.rejects(ejecutarMigracionesPlataforma({ soporte: true }), /incompleta/);
    });
});

prueba('18.02 · dos negocios, mismo usuario y clave, privacidad, paginación y autoría',
    async ({ control, local, panel, csrf, titular, tenants }) => {
        const alta = solicitud();
        const crear = () => acciones.crearCasoSoporteAction(alta);
        const resultados = await Promise.all([crear(), crear()]);
        assert.deepEqual(resultados.map(r => r.data?.repetida).sort(), [false, true]);
        const casoId = resultados[0].data.casoId;
        assert.equal(resultados[1].data.casoId, casoId);
        assert.equal((await acciones.crearCasoSoporteAction({ ...alta, texto: 'Cambio' })).status, 409);
        const detalle = () => acciones.obtenerMiCasoSoporteAction({ casoId });
        const antes = await detalle();
        assert.equal(antes.data.total, 1);
        assert.equal(antes.data.caso.numero, '1');
        assert.equal(antes.data.caso.estado, 'abierto');
        const lista = await acciones.listarMisCasosSoporteAction();
        assert.deepEqual(lista.data, { elementos: [antes.data.caso], siguiente: null });
        local('a', 8);
        assert.equal((await detalle()).status, 404);
        assert.deepEqual((await acciones.listarMisCasosSoporteAction()).data.elementos, []);
        local('b');
        const otro = await crear();
        assert.notEqual(otro.data.casoId, casoId);
        assert.equal((await detalle()).status, 404);
        assert.equal((await acciones.comentarCasoSoporteAction({ casoId, operacionId: randomUUID(), texto: 'Ajeno' })).status, 404);
        assert.equal((await acciones.cerrarMiCasoSoporteAction({ casoId, operacionId: randomUUID() })).status, 404);
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId, tenantId: tenants.a })).status, 400);
        assert.equal((await acciones.listarMisCasosSoporteAction({ cursor: casoId })).status, 404);
        assert.deepEqual((await acciones.listarMisCasosSoporteAction()).data.elementos.map(c => c.casoId), [otro.data.casoId]);

        panel();
        const base = { csrf, casoId, tenantId: tenants.a };
        const bandeja = await acciones.listarCasosSoportePlataforma({ csrf, limite: 1 });
        assert.equal(bandeja.data.elementos[0].negocio, 'b');
        const pagina = await acciones.listarCasosSoportePlataforma({ csrf, cursor: bandeja.data.siguiente });
        assert.deepEqual(pagina.data.elementos.map(c => c.casoId), [casoId]);
        assert.equal((await acciones.obtenerCasoSoportePlataforma({ ...base, tenantId: tenants.b })).status, 404);
        assert.equal((await acciones.asignarmeCasoSoportePlataforma({ ...base, operacionId: randomUUID() })).ok, true);
        const nota = { ...base, texto: 'Exclusivo del equipo', operacionId: randomUUID() };
        assert.equal((await acciones.anotarCasoSoportePlataforma(nota)).ok, true);
        const internos = (await acciones.listarInternosSoportePlataforma(base)).data;
        assert.equal(internos.caso.responsable, titular);
        assert.deepEqual(internos.elementos.map(e => e.texto), [null, 'Exclusivo del equipo']);
        assert.equal((await acciones.obtenerCasoSoportePlataforma(base)).data.total, 1);
        local();
        assert.deepEqual(await detalle(), antes);
        assert.deepEqual(await acciones.listarMisCasosSoporteAction(), lista);
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId, interno: true })).status, 400);
        const cursorPrivado = internos.elementos[1].id;
        panel();
        const respuesta = { ...base, texto: 'Prueba <papel> & confirma', operacionId: randomUUID() };
        const responder = () => acciones.responderCasoSoportePlataforma(respuesta);
        assert.deepEqual((await Promise.all([responder(), responder()])).map(r => r.data.repetida).sort(), [false, true]);
        assert.equal((await acciones.responderCasoSoportePlataforma(nota)).status, 409);
        local();
        const comentario = { casoId, texto: 'Resuelto', operacionId: randomUUID() };
        const comentar = () => acciones.comentarCasoSoporteAction(comentario);
        assert.deepEqual((await Promise.all([comentar(), comentar()])).map(r => r.data.repetida).sort(), [false, true]);
        const primera = (await acciones.obtenerMiCasoSoporteAction({ casoId, limite: 1 })).data;
        assert.equal(primera.total, 3);
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId, cursor: cursorPrivado })).status, 404);
        const segunda = (await acciones.obtenerMiCasoSoporteAction({ casoId, cursor: primera.siguiente })).data;
        assert.equal(segunda.total, 3);
        assert.equal(segunda.siguiente, null);
        assert.deepEqual(segunda.elementos.map(e => e.texto), ['Prueba <papel> & confirma', 'Resuelto']);
        assert.doesNotMatch(JSON.stringify(await detalle()), /Exclusivo|responsable|titular|interno|operacionId/);
        local('b');
        assert.equal((await detalle()).status, 404);
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId: otro.data.casoId })).data.total, 1);
        local();
        const cerrar = () => acciones.cerrarMiCasoSoporteAction({ casoId, operacionId: randomUUID() });
        assert.deepEqual((await Promise.all([cerrar(), cerrar()])).map(r => r.status).sort(), [200, 409]);
        assert.equal((await detalle()).data.caso.estado, 'cerrado');
        assert.equal((await comentar()).data.repetida, true);
        assert.equal((await acciones.comentarCasoSoporteAction({ ...comentario, operacionId: randomUUID() })).status, 409);
        panel();
        const reabrir = { ...base, operacionId: randomUUID() };
        assert.equal((await acciones.reabrirCasoSoportePlataforma(reabrir)).ok, true);
        assert.equal((await acciones.reabrirCasoSoportePlataforma(reabrir)).data.repetida, true);
        local();
        const final = (await detalle()).data;
        assert.equal(final.caso.estado, 'abierto');
        assert.deepEqual(final.elementos.map(e => [e.tipo, e.autor]), [
            ['crear', 'solicitante'], ['responder', 'soporte'], ['comentar', 'solicitante'],
            ['cerrar', 'solicitante'], ['reabrir', 'soporte']
        ]);
        const historial = await control.query(`SELECT tipo, solicitante, titular FROM soporte_historial
            WHERE caso_id = $1 ORDER BY orden`, [casoId]);
        assert.deepEqual(historial.rows.map(e => [e.tipo, e.solicitante, e.titular]), [
            ['crear', '7', null], ['asignar', '7', titular], ['nota', '7', titular], ['responder', '7', titular],
            ['comentar', '7', null], ['cerrar', '7', null], ['reabrir', '7', titular]
        ]);
        const eventos = (await control.query('SELECT * FROM plataforma_eventos')).rows;
        assert.ok(eventos.some(e => e.operacion === 'soporte.panel.nota' && e.actor === titular
            && e.destino === tenants.a && e.correlacion === casoId && e.resultado === 'aceptado'));
        assert.ok(eventos.some(e => e.operacion === 'soporte.local.cerrar' && e.resultado === 'rechazado'));
        assert.doesNotMatch(JSON.stringify(eventos), /Impresora|papel|Exclusivo|Resuelto|csrf/);
    });

prueba('18.02 · el host, origen, sesión, titular y permisos se revalidan en cada acción',
    async ({ control, local, panel, csrf, tenants }) => {
        const { casoId } = (await acciones.crearCasoSoporteAction(solicitud())).data;
        const base = { casoId, tenantId: tenants.a, csrf };
        const nota = () => acciones.anotarCasoSoportePlataforma({ ...base, texto: 'Interno', operacionId: randomUUID() });
        assert.equal((await nota()).status, 404);
        local('a', 7, 'b');
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId })).status, 401);
        for (const id of [9, 10]) {
            local('a', id);
            assert.equal((await acciones.crearCasoSoporteAction(solicitud())).status, 403);
        }
        local().delete('origin');
        assert.equal((await acciones.crearCasoSoporteAction(solicitud())).status, 403);
        panel().set('origin', 'http://a.localhost:3000');
        assert.equal((await nota()).status, 403);
        panel();
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId })).status, 404);
        assert.equal((await acciones.listarCasosSoportePlataforma({ csrf: 'incorrecta' })).status, 403);
        const quitar = permiso => control.query('UPDATE plataforma_identidad SET permisos = $1',
            [permisos.filter(p => p !== permiso)]);
        for (const permiso of permisos) {
            await quitar(permiso);
            assert.equal((await nota()).status, 403);
        }
        assert.equal((await acciones.listarInternosSoportePlataforma(base)).status, 403);
        assert.equal((await acciones.obtenerCasoSoportePlataforma(base)).status, 200);
        await quitar(null);
        await control.query('UPDATE plataforma_sesiones SET revocada_en = now()');
        assert.equal((await nota()).status, 401);
        local();
        await revocarSesionesAdministrativas(tenants.a, 7);
        assert.equal((await acciones.cerrarMiCasoSoporteAction({ casoId, operacionId: randomUUID() })).status, 401);
        assert.deepEqual((await control.query('SELECT tipo FROM soporte_historial')).rows, [{ tipo: 'crear' }]);
    });

prueba('18.02 · entrada cerrada, límite concurrente y reversión si falla la auditoría',
    async ({ control, local }) => {
        const crear = cambios => acciones.crearCasoSoporteAction({ ...solicitud(), ...cambios });
        for (const cambios of [{ adjunto: 'archivo' }, { texto: '  ' }, { asunto: 'a'.repeat(121) },
            { texto: 'a'.repeat(2001) }, { texto: 'contraseña: ejemplo' }, { operacionId: 8 }, { responsable: 7 }]) {
            assert.equal((await crear(cambios)).status, 400);
        }
        for (const limite of [0, 51, '2']) {
            assert.equal((await acciones.listarMisCasosSoporteAction({ limite })).status, 400);
        }
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId: '1' })).status, 400);
        local('b');
        assert.equal((await crear({ texto: 'Mi PIN 1234' })).status, 400);
        local();
        await control.query(`ALTER TABLE plataforma_eventos ADD CONSTRAINT fallo_auditoria
            CHECK (operacion <> 'soporte.local.crear' OR resultado <> 'aceptado')`);
        assert.equal((await crear({})).status, 503);
        for (const tabla of ['soporte_casos', 'soporte_historial']) {
            assert.equal((await control.query('SELECT count(*) FROM ' + tabla)).rows[0].count, '0');
        }
        // Siete entradas rechazadas y cuatro más dejan una plaza en la ventana.
        for (let i = 0; i < 4; i++) assert.equal((await crear({ texto: '' })).status, 400);
        const disputar = () => crear({ texto: '' });
        assert.deepEqual((await Promise.all([disputar(), disputar()])).map(r => r.status).sort(), [400, 429]);
        local('b');
        assert.equal((await disputar()).status, 400);
        local();
        await control.query("UPDATE soporte_limites SET inicio = now() - interval '61 seconds'");
        assert.equal((await disputar()).status, 400);
    });

prueba('18.02 · el cierre en competencia entre hosts registra una sola transición',
    async ({ control, panel, local, tenants, csrf }) => {
        const { casoId } = (await acciones.crearCasoSoporteAction(solicitud())).data;
        // El doble de headers captura el objeto de cada petición antes del primer await.
        const comercio = acciones.cerrarMiCasoSoporteAction({ casoId, operacionId: randomUUID() });
        panel();
        const central = acciones.cerrarCasoSoportePlataforma({
            tenantId: tenants.a, casoId, csrf, operacionId: randomUUID()
        });
        const resultados = await Promise.all([comercio, central]);
        assert.deepEqual(resultados.map(r => r.status).sort(), [200, 409]);
        const { rows } = await control.query(`SELECT titular IS NOT NULL AS panel FROM soporte_historial
            WHERE caso_id = $1 AND tipo = 'cerrar'`, [casoId]);
        assert.deepEqual(rows, [{ panel: resultados[1].ok }]);
        local();
        assert.equal((await acciones.reabrirMiCasoSoporteAction({ casoId, operacionId: randomUUID() })).status, 200);
        assert.equal((await acciones.obtenerMiCasoSoporteAction({ casoId })).data.total, 3);
    });

prueba('18.02 · límites inclusivos y fin de acceso 180 días después del cierre',
    async ({ control, panel, csrf, tenants }) => {
        const alta = { operacionId: randomUUID(), asunto: 'A'.repeat(120), texto: 'b'.repeat(2000) };
        const { casoId } = (await acciones.crearCasoSoporteAction(alta)).data;
        assert.equal((await acciones.cerrarMiCasoSoporteAction({ casoId, operacionId: randomUUID() })).status, 200);
        await control.query("UPDATE soporte_casos SET cerrado_en = now() - interval '180 days' WHERE id = $1", [casoId]);
        assert.deepEqual((await acciones.listarMisCasosSoporteAction()).data.elementos, []);
        assert.equal((await acciones.crearCasoSoporteAction(alta)).status, 404);
        assert.equal((await acciones.reabrirMiCasoSoporteAction({ casoId, operacionId: randomUUID() })).status, 404);
        panel();
        assert.equal((await acciones.obtenerCasoSoportePlataforma({ csrf, casoId, tenantId: tenants.a })).status, 404);
        assert.deepEqual((await acciones.listarCasosSoportePlataforma({ csrf })).data.elementos, []);
    });
