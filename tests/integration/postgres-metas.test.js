const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { VERSION_VIGENTE, prepararVersion, actualizar, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarConContextoTenant, enTransaccion } = require('../../server/repositories/db');
const { crearTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { obtenerMetas, guardarMeta } = require('../../server/repositories/metas.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere PostgreSQL de prueba' };

async function prepararNegocio(pool, tenantId) {
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
        SELECT $1, rol, rol, rol, 'sintetico'
        FROM unnest(ARRAY['propietario','admin','developer','user']) AS roles(rol)
    `, [tenantId]);
    await pool.query(`
        INSERT INTO cajas_fisicas (nombre) VALUES ('Local');
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, 1, 0);
        INSERT INTO productos (nombre, precio) VALUES ('Artículo', 10);
        INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
        SELECT tenant_id, 'Caja', 'prueba', 'activo', id FROM usuarios WHERE id = 1
    `);
}

async function venta(pool, fecha, monto, sincronizada = null) {
    const { rows: [{ id }] } = await pool.query(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, metodo_pago, monto, monto_efectivo,
            subtotal_bruto, descuento_total, fecha_hora, origen_offline, sincronizado_en)
        VALUES (1, 1, 'ingreso', 'efectivo', $1, $1, $1::numeric + 2, 2, $2, $3::timestamptz IS NOT NULL, $3)
        RETURNING id
    `, [monto, fecha, sincronizada]);
    await pool.query(`
        INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
        VALUES ($1, 1, 1, $2, 0, $2), ($1, 1, 1, 2, 0, 2)
    `, [id, monto]);
    return id;
}

async function anular(pool, id, instante) {
    await pool.query(`UPDATE movimientos SET estado = 'anulado', anulado_por = 1,
        fecha_anulacion = $2, motivo_anulacion = 'Prueba de metas' WHERE id = $1`, [id, instante]);
}

test('límites del mes boliviano, cabeceras con descuento y devolución por fecha del egreso', opciones, () =>
    conBasesPostgres(['local'], async ({ local: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        const tenantId = randomUUID();
        await prepararNegocio(pool, tenantId);
        const previa = await venta(pool, '2024-02-01T03:59:59.999Z', 50);
        await venta(pool, '2024-02-01T04:00:00Z', 30);
        const ultimoDia = await venta(pool, '2024-02-29T04:00:00Z', 80);
        await venta(pool, '2024-03-01T03:59:59.999Z', 5);
        await venta(pool, '2024-03-01T04:00:00Z', 70);
        await pool.query(`
            WITH egreso AS (
                INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, metodo_pago,
                    monto, monto_efectivo, fecha_hora)
                VALUES (1, 1, 'egreso', 'devolucion', 'efectivo', 5, 5, '2024-02-29T05:00:00Z')
                RETURNING id
            )
            INSERT INTO devoluciones (movimiento_id, venta_id, clave, huella, rol_autorizante, motivo, resultado)
            SELECT id, $1, $2, 'caso', 'admin', 'Parcial', '{}' FROM egreso
        `, [previa, randomUUID()]);
        await pool.query(`
            INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, metodo_pago, monto, fecha_hora)
            VALUES (1, 1, 'ingreso', 'venta', 'efectivo', 200, '2024-02-29T09:00:00Z'),
                   (1, 1, 'ingreso', 'aporte_cambio', 'efectivo', 25, '2024-02-29T09:00:00Z'),
                   (1, 1, 'egreso', 'gasto_operativo', 'efectivo', 10, '2024-02-29T09:00:00Z')
        `);
        const consultar = fecha => ejecutarConContextoTenant(contextoOperativo(pool, 'local', tenantId),
            () => obtenerMetas({ fecha }, { tenantId, id: 1, rol: 'propietario' }));
        const febrero = await consultar('2024-02-29');
        assert.equal(febrero.diaria.ventasNetas, 80);
        assert.equal(febrero.mensual.ventasNetas, 110);
        assert.equal(febrero.mensual.estado, 'cerrado');
        assert.equal((await consultar('2024-03-01')).diaria.ventasNetas, 70);

        // Simula dos objetivos ya vigentes antes del cierre de febrero.
        await pool.query(`
            INSERT INTO metas_venta (tenant_id, tipo, desde, version, objetivo_centavos, usuario_id, clave, registrada_en)
            VALUES ($1, 'diaria', '2024-02-29', 1, 10000, 1, $2, '2024-02-29T06:00:00Z'),
                   ($1, 'mensual', '2024-02-01', 1, 20000, 1, $3, '2024-01-29T06:00:00Z')
        `, [tenantId, randomUUID(), randomUUID()]);
        const cierre = await consultar('2024-02-29');
        assert.equal(cierre.diaria.porcentaje, 80);
        assert.equal(cierre.diaria.editable, false);
        assert.equal(cierre.mensual.porcentaje, 55);
        assert.equal(cierre.mensual.versiones[0].vigenteDesde, '2024-02-01T04:00:00.000Z');
        await anular(pool, ultimoDia, '2024-03-01T04:00:00Z');
        await venta(pool, '2024-02-29T21:00:00Z', 12, '2024-03-01T05:00:00Z');
        const tardia = await consultar('2024-02-29');
        assert.equal(tardia.diaria.ventasNetas, 80);
        assert.equal(tardia.diaria.ventasNetasActualizadas, 12);
        assert.equal(tardia.mensual.ventasNetas, 110);
        assert.equal(tardia.mensual.ventasNetasActualizadas, 42);
    }));

test('actualización v24 con rollback, historial, importes y reaplicación intactos', opciones, () =>
    conBasesPostgres(['local'], async ({ local: pool }) => {
        const historial = await prepararVersion(pool, 24);
        const tenantId = randomUUID();
        await prepararNegocio(pool, tenantId);
        await venta(pool, '2024-03-01T04:00:00Z', 80.25);
        await assert.rejects(ejecutarMigracionesEnPool(pool, async client => {
            await client.query('SELECT * FROM metas_venta');
            throw new Error('Fallo después del DDL');
        }), /Fallo después del DDL/);
        assert.deepEqual(await verificarHistorial(pool, 24), historial);
        assert.equal((await pool.query("SELECT to_regclass('metas_venta') AS tabla")).rows[0].tabla, null);
        await actualizar(pool, historial);
        await actualizar(pool, await verificarHistorial(pool));
        assert.equal((await pool.query('SELECT monto FROM movimientos')).rows[0].monto, '80.25');
        assert.equal((await pool.query('SELECT * FROM metas_venta')).rowCount, 0);

        const usuario = { id: 1, tenantId, rol: 'propietario' };
        const futura = { tipo: 'mensual', fecha: '2099-06-20', clave: randomUUID(), objetivo: 100, versionEsperada: 0 };
        await ejecutarConContextoTenant(contextoOperativo(pool, 'local', tenantId), async () => {
            await assert.rejects(enTransaccion(async () => {
                await guardarMeta(futura, usuario);
                throw new Error('Fallo tras insertar');
            }), /Fallo tras insertar/);
            assert.equal((await pool.query('SELECT * FROM metas_venta')).rowCount, 0);
            const version = await guardarMeta(futura, usuario);
            assert.equal(version.version, 1);
            assert.equal(version.vigenteDesde, '2099-06-01T04:00:00.000Z');
            const consulta = await obtenerMetas({ fecha: '2099-06-01' }, usuario);
            assert.equal(consulta.mensual.estado, 'futuro');
            assert.equal(consulta.mensual.objetivo, 100);
            assert.equal(consulta.diaria.objetivo, null);
        });
    }));

test('acciones con sesión vigente, dos negocios, concurrencia, reintentos y anulación', opciones, t =>
    conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        const { obtenerMetasAction, guardarMetaAction } = await import('../../server/actions/metas.actions.js');
        const entorno = { TENANCY_MODE: 'AWS_MULTI_TENANT', SESSION_SECRET: randomBytes(32).toString('hex') };
        for (const [nombre, valor] of Object.entries(entorno)) {
            const original = process.env[nombre];
            process.env[nombre] = valor;
            t.after(() => {
                if (original === undefined) delete process.env[nombre];
                else process.env[nombre] = original;
            });
        }
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url });
        await ejecutarMigracionesControl();
        const tenants = { uno: randomUUID(), dos: randomUUID() };
        for (const [slug, tenantId] of Object.entries(tenants)) {
            await pools.control.query(`INSERT INTO control_tenants (tenant_id, slug, nombre, database_name)
                VALUES ($1, $2, $2, $3)`, [tenantId, slug, plan[slug].base]);
            assert.equal(await ejecutarMigracionesEnPool(pools[slug]), VERSION_VIGENTE);
            await verificarHistorial(pools[slug]);
            await prepararNegocio(pools[slug], tenantId);
        }
        // Solo se sustituye el transporte de la cookie de Next.
        let token;
        t.mock.method(require('next/headers'), 'cookies', async () => ({
            get: nombre => nombre === 'pos_session' && token ? { value: token } : undefined
        }));
        async function entrar(slug, id, rol) {
            token = await crearTokenSesion({ tenantId: tenants[slug], id, nombre: rol, rol, deviceId: 1 });
        }
        function rechazo(respuesta, status) {
            assert.equal(respuesta.ok, false);
            assert.equal(respuesta.data, null);
            assert.equal(respuesta.status, status, respuesta.error);
        }
        function exito(respuesta) {
            assert.equal(respuesta.ok, true, respuesta.error);
            return respuesta.data;
        }
        const leer = async datos => exito(await obtenerMetasAction(datos));
        const contar = async pool => (await pool.query('SELECT count(*)::int AS n FROM metas_venta')).rows[0].n;
        rechazo(await obtenerMetasAction(), 401);
        await entrar('uno', 1, 'propietario');
        const inicial = await leer();
        const { fecha } = inicial;
        assert.equal(inicial.diaria.objetivo, null);
        assert.equal(inicial.diaria.porcentaje, null);
        assert.equal(inicial.mensual.estado, 'en_curso');
        const alta = { fecha, tipo: 'diaria', objetivo: '100.00', versionEsperada: 0, clave: randomUUID() };
        rechazo(await guardarMetaAction({ ...alta, objetivo: 0 }), 400);
        rechazo(await guardarMetaAction({ ...alta, tenantId: tenants.dos }), 400);
        rechazo(await obtenerMetasAction({ tenantId: tenants.dos }), 400);
        rechazo(await guardarMetaAction({ ...alta, fecha: '2020-02-29' }), 409);
        assert.equal(await contar(pools.uno), 0);

        const [primera, repetida] = await Promise.all([guardarMetaAction(alta), guardarMetaAction(alta)]);
        assert.deepEqual(exito(primera), exito(repetida));
        assert.equal(primera.data.version, 1);
        assert.equal(primera.data.usuarioId, '1');
        assert.equal(primera.data.registradaEn, primera.data.vigenteDesde);
        assert.equal(await contar(pools.uno), 1);
        rechazo(await guardarMetaAction({ ...alta, objetivo: 90 }), 409);
        const mensual = { ...alta, tipo: 'mensual', objetivo: 400, clave: randomUUID() };
        exito(await guardarMetaAction(mensual));
        const inicio = fecha + 'T04:00:00Z';
        await venta(pools.uno, inicio, 80);
        const avance = await leer();
        assert.equal(avance.diaria.porcentaje, 80);
        assert.equal(avance.diaria.falta, 20);
        assert.equal(avance.diaria.excedente, 0);
        assert.equal(avance.mensual.porcentaje, 20);
        assert.equal(avance.mensual.falta, 320);
        const extra = await venta(pools.uno, inicio, 40);
        const superada = await leer();
        assert.equal(superada.diaria.porcentaje, 120);
        assert.equal(superada.diaria.excedente, 20);
        await anular(pools.uno, extra, new Date());
        for (let i = 0; i < 2; i++) {
            const despues = await leer();
            assert.deepEqual(despues.diaria, avance.diaria);
            assert.deepEqual(despues.mensual, avance.mensual);
        }
        await entrar('uno', 2, 'admin');
        rechazo(await guardarMetaAction(alta), 409);
        const intentos = [125, 150].map(objetivo => ({
            ...alta, objetivo, versionEsperada: 1, clave: randomUUID()
        }));
        const resultados = await Promise.all(intentos.map(datos => guardarMetaAction(datos)));
        const ganadora = resultados.findIndex(res => res.ok);
        assert.notEqual(ganadora, -1);
        rechazo(resultados[1 - ganadora], 409);
        const editada = (await leer()).diaria;
        assert.equal(editada.objetivo, intentos[ganadora].objetivo);
        assert.equal(editada.version, 2);
        assert.deepEqual(editada.versiones.map(v => v.usuarioId), ['2', '1']);
        assert.deepEqual(editada.versiones[1], primera.data);
        await entrar('uno', 1, 'propietario');
        assert.deepEqual(exito(await guardarMetaAction(alta)), primera.data);
        assert.equal((await leer()).diaria.version, 2);
        assert.equal(await contar(pools.uno), 3);
        await assert.rejects(pools.uno.query('UPDATE metas_venta SET objetivo_centavos = 42 WHERE version = 1'),
            /inmutable/);

        await entrar('uno', 3, 'developer');
        assert.equal((await leer()).diaria.editable, false);
        rechazo(await guardarMetaAction(alta), 403);
        await entrar('uno', 4, 'user');
        rechazo(await obtenerMetasAction(), 403);
        rechazo(await guardarMetaAction(alta), 403);
        await entrar('dos', 1, 'propietario');
        assert.equal((await leer()).diaria.objetivo, null);
        exito(await guardarMetaAction({ ...alta, objetivo: 200 }));
        await venta(pools.dos, inicio, 50);
        const otro = await leer();
        assert.equal(otro.diaria.porcentaje, 25);
        assert.equal(otro.mensual.objetivo, null);
        await venta(pools.dos, '2020-04-01T04:00:00Z', '90071992547410');
        const fueraDeRango = await obtenerMetasAction({ fecha: '2020-04-01' });
        rechazo(fueraDeRango, 500);
        assert.equal(fueraDeRango.error, 'No se pudo procesar la operación de metas.');
        assert.equal((await leer()).diaria.porcentaje, 25);
        await revocarSesionesAdministrativas(tenants.dos, 1);
        rechazo(await guardarMetaAction(mensual), 401);
        rechazo(await obtenerMetasAction(), 401);
        assert.equal(await contar(pools.dos), 1);
        assert.equal(await contar(pools.uno), 3);
    }));
