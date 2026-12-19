const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { conBasesPostgres } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion, revocarSesionesAdministrativas, NOMBRE_COOKIE_SESION } = require('../../server/lib/sesion');

const actual = { desde: '2025-01-01', hastaExclusivo: '2025-01-02' };

async function preparar(pool, tenantId, escala) {
    const insertar = async (sql, params) => Number((await pool.query(`${sql} RETURNING id`, params)).rows[0].id);
    const usuarios = {};
    for (const rol of ['admin', 'propietario', 'developer', 'user']) {
        usuarios[rol] = await insertar(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, $2, $2, 'fixture', $2)`, [tenantId, rol]);
    }
    const deviceId = await insertar(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
        VALUES ($1, 'Fixture', 'fixture', 'activo', $2)`, [tenantId, usuarios.admin]);
    const estacion = await insertar("INSERT INTO cajas_fisicas (nombre) VALUES ('Mostrador')", []);
    const otraEstacion = await insertar("INSERT INTO cajas_fisicas (nombre, activa) VALUES ('Histórica', 0)", []);
    const caja = await insertar(`INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial, estado)
        VALUES ($1, $2, 0, 'cerrada')`, [usuarios.user, estacion]);
    const otraCaja = await insertar(`INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial, estado)
        VALUES ($1, $2, 0, 'cerrada')`, [usuarios.user, otraEstacion]);
    const producto = await insertar("INSERT INTO productos (nombre, precio) VALUES ('Producto sintético', 10)", []);

    async function movimiento(monto, fecha, opciones = {}) {
        const { turno = caja, canal = 'local', estado = 'completado', tipo = 'ingreso', categoria = 'venta',
            detalle = true, descuento = 0, mixto = false, ventaOrigen = null } = opciones;
        const efectivo = mixto ? monto - 25 : monto;
        const qr = monto - efectivo;
        const id = await insertar(`INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable,
            monto, subtotal_bruto, descuento_total, metodo_pago, monto_efectivo, monto_qr, estado, fecha_hora, canal_venta)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [turno, usuarios.user, tipo, categoria, monto, monto + descuento, descuento, mixto ? 'mixto' : 'efectivo',
            efectivo, qr, estado, fecha, canal]);
        if (detalle) await pool.query(`INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad,
            precio_unitario, costo_unitario, subtotal) VALUES ($1, $2, 1, $3, 0, $3)`, [id, producto, monto + descuento]);
        await pool.query(`INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, pago_origen_id)
            VALUES ($1, 'efectivo', $2, (SELECT id FROM movimientos_pagos WHERE movimiento_id = $3 AND metodo_pago = 'efectivo'))`,
        [id, efectivo, ventaOrigen]);
        if (mixto) await pool.query("INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES ($1, 'qr', $2)", [id, qr]);
        return id;
    }

    await movimiento(100 * escala, '2025-01-01T03:59:59.999Z', { canal: null }); // 31 de diciembre en La Paz
    await movimiento(50 * escala, '2025-01-01T04:00:00Z', { descuento: 5 });
    await movimiento(75 * escala, '2025-01-02T03:59:59.999Z', { mixto: true });
    await movimiento(200 * escala, '2025-01-02T04:00:00Z'); // extremo excluido
    await movimiento(5 * escala, '2025-01-01T03:00:00Z', { turno: otraCaja });
    await movimiento(15 * escala, '2025-01-01T09:00:00Z', { turno: otraCaja });
    const original = await movimiento(40 * escala, '2025-01-01T03:00:00Z', { canal: 'mototaxi' });
    await movimiento(30 * escala, '2025-01-01T05:00:00Z', { canal: 'mototaxi' });
    const devolucion = await movimiento(10 * escala, '2025-01-01T12:00:00Z', {
        tipo: 'egreso', categoria: 'devolucion', detalle: false, ventaOrigen: original
    });
    // El egreso tiene canal local por defecto; su canal comercial procede de la venta original.
    await pool.query(`INSERT INTO devoluciones (movimiento_id, venta_id, clave, huella, rol_autorizante, motivo, resultado)
        VALUES ($1, $2, $3, 'fixture', 'admin', 'Devolución sintética', '{}'::jsonb)`, [devolucion, original, randomUUID()]);
    await pool.query(`INSERT INTO devoluciones_detalle (movimiento_id, detalle_id, cantidad, reponer, neto, descuento, costo)
        SELECT $1, id, 0.25, false, $2, 0, 0 FROM detalle_movimientos WHERE movimiento_id = $3`, [devolucion, 10 * escala, original]);
    await movimiento(999, '2025-01-01T09:00:00Z', { estado: 'anulado' });
    await movimiento(999, '2025-01-01T09:00:00Z', { categoria: 'aporte_cambio', detalle: false });
    await movimiento(999, '2025-01-01T09:00:00Z', { tipo: 'egreso', categoria: 'gasto_operativo', detalle: false });
    await movimiento(999, '2025-01-01T09:00:00Z', { detalle: false });
    await movimiento(10, '2024-02-29T04:00:00Z');
    await movimiento(20, '2024-03-01T04:00:00Z');
    await movimiento(100, '2099-01-01T04:00:00Z');
    await movimiento(100_000_000_000_000, '2025-02-01T04:00:00Z'); // fuera del rango monetario seguro

    const tokens = {};
    for (const [rol, id] of Object.entries(usuarios)) {
        tokens[rol] = await crearTokenSesion({ id, nombre: rol, rol, tenantId, deviceId });
    }
    return { estacion, otraEstacion, tokens };
}

async function registros(pool) {
    return (await pool.query(`SELECT jsonb_build_object(
        'movimientos', (SELECT jsonb_agg(m ORDER BY id) FROM movimientos m),
        'pagos', (SELECT jsonb_agg(p ORDER BY id) FROM movimientos_pagos p),
        'detalles', (SELECT jsonb_agg(d ORDER BY id) FROM detalle_movimientos d),
        'devoluciones', (SELECT jsonb_agg(d ORDER BY movimiento_id) FROM devoluciones d),
        'devoluciones_detalle', (SELECT jsonb_agg(d ORDER BY movimiento_id, detalle_id) FROM devoluciones_detalle d),
        'cajas', (SELECT jsonb_agg(c ORDER BY id) FROM cajas c)
    ) AS datos`)).rows[0].datos;
}

test('la acción compara ventas conciliadas, filtra ambos periodos y aísla sesiones de dos negocios', { timeout: 120_000 }, async (t) => {
    await conBasesPostgres(['control', 'primero', 'segundo'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ primero: plan.primero.url, segundo: plan.segundo.url });
        process.env.SESSION_SECRET = randomBytes(32).toString('hex');
        await ejecutarMigracionesControl();
        const negocios = {};
        for (const [slug, escala] of [['primero', 1], ['segundo', 2]]) {
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: plan[slug].base });
            await ejecutarMigracionesEnPool(pools[slug]);
            negocios[slug] = { tenantId: tenant.tenant_id, ...await preparar(pools[slug], tenant.tenant_id, escala) };
        }
        const { primero, segundo } = negocios;
        assert.equal(primero.estacion, segundo.estacion);
        let token = primero.tokens.admin;
        // Solo se sustituye la lectura de cookies de Next. Firma, sesión, rol, registro y consultas son reales.
        t.mock.method(require('next/headers'), 'cookies', async () => ({
            get: nombre => nombre === NOMBRE_COOKIE_SESION && token ? { value: token } : undefined
        }));
        const { obtenerComparacionVentasAction } = await import('../../server/actions/comparacion.actions.js');
        const filtros = { actual, cajaFisicaId: primero.estacion, canal: 'local', tenantId: segundo.tenantId };
        const inicial = await registros(pools.primero);
        const respuesta = await obtenerComparacionVentasAction(filtros);
        assert.equal(respuesta.ok, true, respuesta.error);
        const { data } = respuesta;
        assert.deepEqual(data.base, { desde: '2024-12-31', hastaExclusivo: '2025-01-01', dias: 1, incompleto: false,
            ventasTotales: 100, totalDevoluciones: 0, ventasNetas: 100, cantidadTickets: 1, ticketPromedio: 100 });
        assert.deepEqual(data.actual, { ...actual, dias: 1, incompleto: false,
            ventasTotales: 125, totalDevoluciones: 0, ventasNetas: 125, cantidadTickets: 2, ticketPromedio: 62.5 });
        assert.deepEqual(data.variaciones.ventasNetas, { absoluta: 25, porcentual: 25 });

        const mototaxi = await obtenerComparacionVentasAction({ ...filtros, canal: 'mototaxi' });
        assert.equal(mototaxi.ok, true, mototaxi.error);
        assert.equal(mototaxi.data.base.ventasNetas, 40);
        assert.equal(mototaxi.data.actual.ventasTotales, 30);
        assert.equal(mototaxi.data.actual.totalDevoluciones, 10);
        assert.equal(mototaxi.data.actual.ventasNetas, 20);
        assert.equal(mototaxi.data.actual.cantidadTickets, 1);
        assert.deepEqual(mototaxi.data.variaciones.ventasNetas, { absoluta: -20, porcentual: -50 });

        const historica = await obtenerComparacionVentasAction({ ...filtros, cajaFisicaId: primero.otraEstacion });
        assert.equal(historica.data.base.ventasNetas, 5);
        assert.equal(historica.data.actual.ventasNetas, 15);
        const global = await obtenerComparacionVentasAction({ actual });
        assert.equal(global.data.base.ventasNetas, 145);
        assert.equal(global.data.actual.ventasTotales, 170);
        assert.equal(global.data.actual.ventasNetas, 160);
        assert.equal(global.data.actual.cantidadTickets, 4);

        const vacia = await obtenerComparacionVentasAction({ ...filtros, base: { desde: '2024-02-26', hastaExclusivo: '2024-02-28' } });
        assert.equal(vacia.data.distintaDuracion, true);
        assert.equal(vacia.data.base.dias, 2);
        assert.deepEqual(vacia.data.variaciones.ventasNetas, { absoluta: 125, porcentual: null });
        const siguiente = await obtenerComparacionVentasAction({ ...filtros, actual: { desde: '2025-01-02', hastaExclusivo: '2025-01-03' } });
        assert.equal(siguiente.data.actual.ventasNetas, 200);
        assert.equal(siguiente.data.base.ventasNetas, 125);
        const bisiesto = await obtenerComparacionVentasAction({ ...filtros, actual: { desde: '2024-03-01', hastaExclusivo: '2024-03-02' } });
        assert.equal(bisiesto.data.base.ventasNetas, 10);
        assert.equal(bisiesto.data.actual.ventasNetas, 20);
        const futuro = await obtenerComparacionVentasAction({ ...filtros, actual: { desde: '2099-01-01', hastaExclusivo: '2099-01-02' } });
        assert.equal(futuro.data.actual.incompleto, true);
        assert.equal(futuro.data.actual.ventasNetas, 0);
        const repetidas = await Promise.all([obtenerComparacionVentasAction(filtros), obtenerComparacionVentasAction(filtros)]);
        for (const repetida of repetidas) {
            assert.equal(repetida.ok, true, repetida.error);
            assert.deepEqual(repetida.data.actual, data.actual);
            assert.deepEqual(repetida.data.base, data.base);
        }

        for (const rol of ['propietario', 'developer']) {
            token = primero.tokens[rol];
            const otraLectura = await obtenerComparacionVentasAction(filtros);
            assert.equal(otraLectura.ok, true, otraLectura.error);
            assert.deepEqual(otraLectura.data.actual, data.actual);
        }
        token = segundo.tokens.admin;
        const otroNegocio = await obtenerComparacionVentasAction({ ...filtros, tenantId: primero.tenantId });
        assert.equal(otroNegocio.ok, true, otroNegocio.error);
        assert.equal(otroNegocio.data.base.ventasNetas, 200);
        assert.equal(otroNegocio.data.actual.ventasNetas, 250);

        token = primero.tokens.user;
        assert.equal((await obtenerComparacionVentasAction(filtros)).status, 403);
        token = null;
        assert.equal((await obtenerComparacionVentasAction(filtros)).status, 401);
        token = primero.tokens.admin;
        assert.equal((await obtenerComparacionVentasAction({ ...filtros, cajaFisicaId: 99999 })).status, 400);
        assert.equal((await obtenerComparacionVentasAction({ ...filtros, canal: 'invalido' })).status, 400);
        assert.equal((await obtenerComparacionVentasAction({ ...filtros, actual: { desde: '2025-01-02', hastaExclusivo: '2025-01-01' } })).status, 400);
        const fueraDeRango = await obtenerComparacionVentasAction({ ...filtros, actual: { desde: '2025-02-01', hastaExclusivo: '2025-02-02' } });
        assert.deepEqual(fueraDeRango, { ok: false, success: false, data: null, error: 'No se pudo consultar la comparación de ventas.', status: 500 });
        assert.deepEqual(await registros(pools.primero), inicial);
        await revocarSesionesAdministrativas(primero.tenantId);
        assert.equal((await obtenerComparacionVentasAction(filtros)).status, 401);
    });
});
