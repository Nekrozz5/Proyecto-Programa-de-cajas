const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { conBasesPostgres, cabecerasNegocio } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { resumen, crearCsrf, opcionesCookie } = require('../../server/lib/sesion-plataforma');
const { ejecutarAction } = require('../../server/actions/_wrapper');
const { cerrarCaja } = require('../../server/repositories/cajas.repo');
const {
    consultarPlanesPlataforma: consultar, crearVersionPlanPlataforma: versionar, asignarPlanPlataforma: asignar
} = require('../../server/actions/planes.actions.js');
const {
    obtenerComparacionVentasAction: comparar, obtenerAccesoComparacionAction: acceso
} = require('../../server/actions/comparacion.actions.js');

const aleatorio = () => randomBytes(32).toString('hex');
const permisos = ['sesion', 'negocios.leer', 'planes.leer', 'planes.asignar', 'planes.versionar'];
const periodo = { actual: { desde: '2025-01-01', hastaExclusivo: '2025-01-02' } };
const filtrado = { ...periodo, canal: 'local', cajaFisicaId: 1 };
const instalarPlanes = () => ejecutarMigracionesPlataforma({ planes: true });

function escenario(nombre, ejecutar, { operativo = false, https = false } = {}) {
    test('16.01 · ' + nombre, { timeout: 30000 }, async t => {
        const previo = process.env;
        const origen = https ? 'https://panel.admicash.com' : 'http://panel.localhost:3000';
        process.env = {
            ...previo, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', PORT: '3000',
            TENANT_HOST_SUFFIX: https ? 'admicash.com' : 'localhost', POS_E2E_BOUND_PORT: '3000',
            TRUST_PROXY: String(https), PANEL_ORIGEN: origen, PANEL_HABILITADO: 'true',
            SESSION_SECRET: aleatorio(), PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio(),
            PANEL_PROXY_SECRET: aleatorio()
        };
        t.after(() => { process.env = previo; });
        let headers;
        t.mock.method(require('next/headers'), 'headers', async () => headers);
        await conBasesPostgres(operativo ? ['control', 'a', 'b'] : ['control'], async (pools, plan) => {
            const { control } = pools;
            process.env.CONTROL_DATABASE_URL = plan.control.url;
            await ejecutarMigracionesControl();
            const a = await crearTenant({ nombre: 'Uno', slug: 'a', databaseName: plan.a?.base ?? 'a' });
            const b = await crearTenant({ nombre: 'Dos', slug: 'b', databaseName: plan.b?.base ?? 'b', plan: 'legado-X' });
            if (operativo) {
                process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ a: plan.a.url, b: plan.b.url });
                await ejecutarMigracionesPlataforma();
                assert.deepEqual((await control.query('SELECT version FROM plataforma_migraciones')).rows, [{ version: 1 }]);
            }
            await instalarPlanes();
            await instalarPlanes();
            await ejecutarMigracionesPlataforma();
            assert.deepEqual((await control.query('SELECT version FROM plataforma_migraciones ORDER BY version')).rows,
                [{ version: 1 }, { version: 2 }]);

            // Sesión sintética ya autenticada. El verificador y la transacción del panel son reales.
            const actor = randomUUID();
            const token = aleatorio();
            const csrf = crearCsrf(origen, 'sesion', token);
            await control.query(`INSERT INTO plataforma_identidad (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
                VALUES ($1, 'prueba', $2, 'activa', $3, $4, 1)`, [actor, aleatorio(), permisos, aleatorio()]);
            await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
                VALUES ($1, $2, clock_timestamp(), clock_timestamp())`, [resumen(origen, 'sesion', token), actor]);
            function panel(cambios) {
                headers = new Headers({
                    host: new URL(origen).host, origin: origen, cookie: opcionesCookie(origen, 'sesion').name + '=' + token,
                    ...(https && { 'x-forwarded-proto': 'https', 'x-panel-ingress': process.env.PANEL_PROXY_SECRET }),
                    ...cambios
                });
            }
            panel();
            function local(slug, sesion) {
                const host = slug + '.admicash.com';
                headers = process.env.NODE_ENV === 'production'
                    ? new Headers({ host, origin: 'https://' + host, 'x-forwarded-proto': 'https', cookie: 'pos_session=' + sesion })
                    : cabecerasNegocio(slug, sesion);
            }
            await ejecutar({ ...pools, local, panel, actor, csrf, uno: a.tenant_id, dos: b.tenant_id });
        });
    });
}

function propuesta(csrf, comparacion = 'general') {
    return { codigo: 'premium', versionEsperada: 1, operacionId: randomUUID(), csrf,
        comparacion, precioMenor: 1234, moneda: 'BOB', efectivaDesde: '2025-02-01T04:00:00.000Z' };
}

function cambio(csrf, tenantId, codigo, revisionEsperada, version = 1) {
    return { csrf, tenantId, codigo, revisionEsperada, version, operacionId: randomUUID() };
}

test('16.01 · un fallo en v2 conserva v1 y permite reintentar la migración', async () => {
    await conBasesPostgres(['control'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma();
        const historial = 'SELECT * FROM plataforma_migraciones ORDER BY version';
        const anterior = (await control.query(historial)).rows;
        await control.query('CREATE TABLE plataforma_asignaciones (marca integer)');
        await assert.rejects(instalarPlanes(), { code: '42P07' });
        assert.deepEqual((await control.query(historial)).rows, anterior);
        assert.equal((await control.query("SELECT to_regclass('plataforma_planes') AS tabla")).rows[0].tabla, null);
        await control.query('ALTER TABLE plataforma_asignaciones RENAME TO obstaculo_sintetico');
        await Promise.all([instalarPlanes(), instalarPlanes()]);
        const final = (await control.query(historial)).rows;
        assert.deepEqual(final.map(f => f.version), [1, 2]);
        assert.deepEqual(final[0], anterior[0]);
        assert.equal((await control.query('SELECT 1 FROM plataforma_planes')).rowCount, 3);
    });
});

escenario('entrada HTTPS, permiso en cada operación, sesión y auditoría', async ({ control, actor, csrf, uno, panel }) => {
    const datos = cambio(csrf, uno, 'premium', 0);
    const operaciones = [
        ['planes.leer', consultar, { csrf, tenantId: uno }],
        ['planes.versionar', versionar, propuesta(csrf)],
        ['planes.asignar', asignar, datos]
    ];
    for (const [permiso, accion, entrada] of operaciones) {
        panel({ host: 'a.admicash.com' });
        assert.equal((await accion(entrada)).status, 404);
        panel({ origin: 'https://a.admicash.com' });
        assert.equal((await accion(entrada)).status, 403);
        panel({ 'x-panel-ingress': '' });
        assert.equal((await accion(entrada)).status, 403);
        panel();
        assert.equal((await accion({ ...entrada, csrf: '' })).status, 403);
        await control.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2',
            [permisos.filter(p => p !== permiso), actor]);
        assert.equal((await accion(entrada)).status, 403);
    }
    await control.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2', [permisos, actor]);
    assert.equal((await consultar({ csrf, tenantId: uno })).status, 200);
    await control.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2',
        [permisos.filter(p => p !== 'planes.asignar' && p !== 'planes.versionar'), actor]);
    assert.deepEqual((await consultar({ csrf, tenantId: uno })).data.permisos, { versionar: false, asignar: false });
    await control.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2', [permisos, actor]);
    assert.equal((await asignar({ ...datos, actor })).status, 400);
    assert.equal((await asignar({ ...datos, tenantId: randomUUID() })).status, 404);
    await control.query('UPDATE plataforma_sesiones SET revocada_en = clock_timestamp() WHERE actor = $1', [actor]);
    for (const [, accion, entrada] of operaciones) assert.equal((await accion(entrada)).status, 401);
    const eventos = (await control.query("SELECT * FROM plataforma_eventos WHERE operacion LIKE 'planes.%'")).rows;
    assert.equal(eventos.filter(e => e.resultado === 'rechazado' && e.motivo === 'permiso').length, 3);
    assert.ok(eventos.every(e => e.actor === actor));
    assert.ok(!JSON.stringify(eventos).includes(csrf));
    assert.equal((await control.query('SELECT 1 FROM plataforma_asignaciones')).rowCount, 0);
    assert.equal((await control.query('SELECT 1 FROM plataforma_planes')).rowCount, 3);
}, { https: true });

escenario('versión y asignación concurrentes, reintento exacto y vigencia', async ({ control, csrf, uno, dos }) => {
    const versiones = [propuesta(csrf), propuesta(csrf, 'ninguna')];
    const resultados = await Promise.all(versiones.map(versionar));
    assert.deepEqual(resultados.map(r => r.status).sort(), [200, 409]);
    const indice = resultados.findIndex(r => r.ok);
    const ganadora = versiones[indice];
    assert.deepEqual(await versionar(ganadora), resultados[indice]);
    assert.equal((await versionar({ ...ganadora, moneda: 'USD' })).status, 409);
    const futura = { ...propuesta(csrf), versionEsperada: 2, efectivaDesde: '2999-01-01T00:00:00.000Z' };
    assert.equal((await versionar(futura)).data.version, 3);
    assert.equal((await asignar(cambio(csrf, uno, 'premium', 0, 3))).status, 409);
    assert.equal((await asignar(cambio(csrf, uno, 'premium', 0, 99))).status, 409);
    const intentos = [cambio(csrf, uno, 'premium', 0, 2), cambio(csrf, uno, 'estandar', 0)];
    const respuestas = await Promise.all(intentos.map(asignar));
    assert.deepEqual(respuestas.map(r => r.status).sort(), [200, 409]);
    const i = respuestas.findIndex(r => r.ok);
    const desactualizada = intentos[1 - i];
    assert.equal((await asignar(desactualizada)).status, 409);
    assert.equal((await asignar({ ...intentos[i], tenantId: dos })).status, 409);
    const segundo = cambio(csrf, uno, 'basico', 1);
    const duplicadas = await Promise.all([asignar(segundo), asignar(segundo)]);
    assert.equal(duplicadas[0].data.revision, 2);
    assert.deepEqual(duplicadas[0], duplicadas[1]);
    assert.deepEqual(await asignar(intentos[i]), respuestas[i]);
    const ficha = (await consultar({ csrf, tenantId: uno })).data;
    assert.equal(ficha.plan.codigo, 'basico');
    assert.equal(ficha.revision, 2);
    assert.deepEqual(ficha.permisos, { versionar: true, asignar: true });
    assert.deepEqual(ficha.anteriores.map(a => [a.revision, a.plan.codigo, a.plan.version]),
        [[1, intentos[i].codigo, intentos[i].version]]);
    assert.equal(ficha.catalogo.length, 5);
    assert.equal(ficha.catalogo.find(p => p.version === 3).disponible, false);
    const fichaDos = (await consultar({ csrf, tenantId: dos })).data;
    assert.equal(fichaDos.revision, 0);
    assert.deepEqual(fichaDos.anteriores, []);
    assert.equal((await control.query('SELECT 1 FROM plataforma_asignaciones')).rowCount, 2);
    await assert.rejects(control.query("UPDATE plataforma_planes SET moneda = 'USD' WHERE version = 2"), /solo inserción/);
    await assert.rejects(control.query('UPDATE plataforma_asignaciones SET revision = 9 WHERE revision = 1'), /solo inserción/);
});

escenario('fallar la auditoría revierte el cambio completo', async ({ control, csrf, uno }) => {
    await control.query(`CREATE FUNCTION rechazar_plan() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fallo sintético'; END $$;
        CREATE TRIGGER fallo BEFORE INSERT ON plataforma_eventos
            FOR EACH ROW WHEN (NEW.operacion IN ('planes.asignar', 'planes.versionar'))
            EXECUTE FUNCTION rechazar_plan()`);
    assert.equal((await asignar(cambio(csrf, uno, 'premium', 0))).status, 503);
    assert.equal((await versionar(propuesta(csrf))).status, 503);
    assert.equal((await control.query('SELECT 1 FROM plataforma_asignaciones')).rowCount, 0);
    assert.equal((await control.query('SELECT 1 FROM plataforma_planes')).rowCount, 3);
    assert.equal((await control.query('SELECT 1 FROM plataforma_eventos')).rowCount, 0);
});

async function prepararVenta(pool, tenantId, monto) {
    const version = await ejecutarMigracionesEnPool(pool);
    const { rows } = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(rows.map(r => r.version), Array.from({ length: version }, (_, i) => i + 1));
    await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Dueño', 'dueno', $2, 'propietario')`, [tenantId, aleatorio()]);
    await pool.query(`
        INSERT INTO cajas_fisicas (nombre) VALUES ('Caja');
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, 1, 10);
        INSERT INTO productos (nombre, precio) VALUES ('Café', 1)
    `);
    await pool.query(`INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, monto, metodo_pago, monto_efectivo, fecha_hora)
        VALUES (1, 1, 'ingreso', $1, $1, 'efectivo', $1, '2025-01-01T14:00:00Z')`, [monto]);
    await pool.query("INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES (1, 'efectivo', $1)", [monto]);
    await pool.query(`INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
        VALUES (1, 1, 1, $1, 0, $1)`, [monto]);
    return crearTokenSesion({ id: 1, nombre: 'Dueño', rol: 'propietario', tenantId });
}

escenario('actualizar v1, cambiar el plan con sesiones abiertas, aislar ventas y cerrar tras reducir',
    async ({ control, a, b, uno, dos, csrf, panel, local }) => {
        const tokenA = await prepararVenta(a, uno, 125);
        const tokenB = await prepararVenta(b, dos, 250);
        const consultarUno = () => consultar({ tenantId: uno, csrf });
        const inicial = (await consultarUno()).data;
        assert.equal(inicial.referencia, 'estandar');
        assert.equal(inicial.plan, null);
        assert.equal(inicial.simulacion, true);
        assert.deepEqual(inicial.catalogo.map(p => [p.codigo, p.version, p.precioMenor, p.moneda, p.comparacion]), [
            ['basico', 1, null, null, 'ninguna'], ['estandar', 1, null, null, 'general'], ['premium', 1, null, null, 'completa']
        ]);
        assert.equal((await consultar({ tenantId: dos, csrf })).data.referencia, 'desconocida');
        local('a', tokenA);
        assert.equal((await comparar(filtrado)).data.actual.ventasNetas, 125);
        assert.equal((await asignar(cambio(csrf, uno, 'premium', 0))).status, 404);
        local('b', tokenA);
        assert.equal((await comparar(periodo)).status, 401);
        local('b', tokenB);
        assert.equal((await comparar(filtrado)).data.actual.ventasNetas, 250);
        panel();
        assert.equal((await asignar(cambio(csrf, uno, 'estandar', 0))).status, 200);
        local('a', tokenA);
        assert.deepEqual((await acceso()).data, { consultar: true, filtrar: false });
        assert.equal((await comparar(periodo)).data.actual.ventasNetas, 125);
        assert.equal((await comparar(filtrado)).status, 403);
        panel();
        assert.equal((await asignar(cambio(csrf, uno, 'premium', 1))).status, 200);
        const propuestaNueva = propuesta(csrf, 'ninguna');
        assert.deepEqual((await versionar(propuestaNueva)).data, {
            codigo: 'premium', nombre: 'Premium', version: 2, comparacion: 'ninguna', precioMenor: 1234,
            moneda: 'BOB', efectivaDesde: '2025-02-01T04:00:00.000Z', preliminar: true
        });
        local('a', tokenA);
        assert.equal((await comparar(filtrado)).data.actual.ventasNetas, 125);
        panel();
        assert.equal((await asignar(cambio(csrf, uno, 'premium', 2, 2))).status, 200);
        local('a', tokenA);
        assert.equal((await comparar(periodo)).status, 403);
        panel();
        assert.equal((await asignar(cambio(csrf, uno, 'basico', 3))).status, 200);
        local('a', tokenA);
        assert.deepEqual((await acceso()).data, { consultar: false, filtrar: false });
        assert.equal((await comparar({ ...periodo, tenantId: dos, plan: 'premium' })).status, 403);
        const cierre = await ejecutarAction(['propietario'], usuario => cerrarCaja(1, 135, usuario.id, 0));
        assert.equal(cierre.data.efectivoEsperado, 135);
        assert.equal(cierre.data.diferenciaEfectivo, 0);
        assert.equal((await a.query('SELECT estado FROM cajas WHERE id = 1')).rows[0].estado, 'cerrada');
        assert.equal((await a.query('SELECT monto::int AS monto FROM movimientos WHERE id = 1')).rows[0].monto, 125);
        local('b', tokenB);
        assert.equal((await comparar(filtrado)).data.actual.ventasNetas, 250);
        assert.equal((await b.query('SELECT estado FROM cajas WHERE id = 1')).rows[0].estado, 'abierta');
        assert.deepEqual((await control.query('SELECT plan FROM control_tenants ORDER BY slug')).rows,
            [{ plan: 'standard' }, { plan: 'legado-X' }]);

        // Mismo control temporal y asignación de Básico, ahora con el perfil de producción.
        Object.assign(process.env, { NODE_ENV: 'production', TENANT_HOST_SUFFIX: 'admicash.com', TRUST_PROXY: 'true' });
        local('a', tokenA);
        assert.deepEqual((await acceso()).data, { consultar: true, filtrar: true });
        assert.equal((await comparar(filtrado)).data.actual.ventasNetas, 125);
    }, { operativo: true });
