const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { VERSION_VIGENTE, prepararVersion, actualizar, insertarCompra } = require('../fixtures/migrations');
const { ejecutarConContextoTenant, getQuery, runQuery } = require('../../server/repositories/db');
const { registrarVentaCompleta, anularMovimientoConPermiso, obtenerMovimientosCaja } = require('../../server/repositories/ventas.repo');
const { abrirCaja, cerrarCaja, obtenerResumenCaja, reabrirCajaConPermiso,
    obtenerDatosCierreParaNotificacion } = require('../../server/repositories/cajas.repo');
const { obtenerTicketVenta } = require('../../server/repositories/tickets.repo');
const { obtenerDatosReporteExcel, generarReporteCSV } = require('../../server/repositories/reportes.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL aislado' };

async function preparar(pool, slug) {
    const contexto = contextoOperativo(pool, slug);
    assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
    return ejecutarConContextoTenant(contexto, async () => {
        for (const [i, rol] of ['user', 'admin', 'propietario', 'developer', 'user'].entries()) {
            await runQuery(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
                            VALUES ($1, $2, $2, '', $3)`, [contexto.tenantId, 'Persona ' + i, rol]);
        }
        await runQuery("INSERT INTO cajas_fisicas (nombre) VALUES ('Mostrador')");
        await runQuery("INSERT INTO productos (nombre, precio) VALUES ('Almuerzo', 40)");
        const cajaId = await abrirCaja(1, 10);
        return { contexto, cajaId, venta: { cajaId, usuarioId: 1, items: [{ productoId: 1, cantidad: 1 }],
            metodoPago: 'efectivo', claveVenta: randomUUID() } };
    });
}

function prueba(nombre, ejecutar) {
    test(nombre, opciones, () => conBasesPostgres(['local'], async ({ local }) => {
        const { contexto, cajaId, venta } = await preparar(local, 'local');
        const usuario = { id: 1, tenantId: contexto.tenantId, rol: 'user' };
        return ejecutarConContextoTenant(contexto, () => ejecutar(venta, cajaId, usuario));
    }));
}

function sinDetalle(valor) {
    assert.doesNotMatch(JSON.stringify(valor), /propina|receptorId|beneficiarios|reparto/i);
}

test('propinas v18 a v19 revierte fallo, conserva el historial y no infiere propinas', opciones, () =>
    conBasesPostgres(['legado'], async ({ legado }) => {
        const historial = await prepararVersion(legado, 18);
        await insertarCompra(legado);
        const previo = await legado.query('SELECT * FROM movimientos_insumos');
        await assert.rejects(ejecutarMigracionesEnPool(legado, () => { throw new Error('fallo simulado'); }), /simulado/);
        assert.equal((await legado.query("SELECT to_regclass('propinas') AS tabla")).rows[0].tabla, null);
        await actualizar(legado, historial);
        await actualizar(legado, historial);
        assert.deepEqual((await legado.query('SELECT * FROM movimientos_insumos')).rows, previo.rows);
        assert.deepEqual((await legado.query('SELECT * FROM propinas')).rows, []);
    }));

prueba('un cliente anterior no puede añadir un importe personal a una venta', async (venta, cajaId) => {
    for (const medio of ['efectivo', 'qr']) {
        const propina = { importe: '5.00', medio, confirmada: true };
        for (const datos of [{ propina }, { opcionesExtra: { propina } }, { propina, opcionesExtra: {} }]) {
            await assert.rejects(registrarVentaCompleta({ ...venta, ...datos }), { status: 422 });
        }
    }
    assert.equal((await obtenerResumenCaja(cajaId)).cantidad_ventas, 0);
    for (const tabla of ['movimientos', 'movimientos_pagos', 'propinas', 'operaciones_propina']) {
        assert.equal(await getQuery('SELECT 1 FROM ' + tabla + ' LIMIT 1'), undefined);
    }
});

prueba('Bs 40 con billete de 50 deja Bs 10 de vuelto y un único cobro', async (venta, cajaId, usuario) => {
    const datos = { ...venta, montoRecibido: 50, cambioEntregado: 10 };
    const resultados = await Promise.all([registrarVentaCompleta(datos), registrarVentaCompleta(datos)]);
    assert.equal(resultados.filter(v => v.repetida).length, 1);
    const { movimientoId } = resultados[0];
    for (const v of resultados) {
        assert.partialDeepStrictEqual(v, { movimientoId, montoTotal: 40, cambio: 10 });
        sinDetalle(v);
    }
    for (const ejemplar of ['original', 'copia']) {
        const ticket = await obtenerTicketVenta(movimientoId, usuario, ejemplar);
        assert.partialDeepStrictEqual(ticket, { montoTotal: 40, recibido: 50, cambio: 10 });
        sinDetalle(ticket);
    }
    await anularMovimientoConPermiso(2, movimientoId, 'Corrección de venta');
    assert.equal((await obtenerResumenCaja(cajaId)).efectivo_esperado, 10);
});

prueba('QR, mixto, cierre y reapertura usan solo pagos comerciales', async (venta, cajaId) => {
    await registrarVentaCompleta({ ...venta, metodoPago: 'qr' });
    await registrarVentaCompleta({ ...venta, claveVenta: randomUUID(), metodoPago: 'mixto',
        montoEfectivo: 15, montoQr: 25 });
    for (let i = 0; i < 2; i++) {
        if (i) await reabrirCajaConPermiso(2, cajaId, 'Revisar el cierre');
        const cierre = await cerrarCaja(cajaId, 25, 1, 65);
        assert.partialDeepStrictEqual(cierre, { ventasTotalesTurno: 80, efectivoEsperado: 25,
            qrEsperado: 65, diferenciaEfectivo: 0, diferenciaQr: 0 });
        sinDetalle(cierre);
        sinDetalle(await obtenerDatosCierreParaNotificacion(cajaId));
        sinDetalle(await obtenerResumenCaja(cajaId));
    }
});

async function insertarHistorico(cajaId, clave) {
    const { lastID: id } = await runQuery(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, subtotal_bruto, descuento_total,
            monto, metodo_pago, monto_efectivo, monto_recibido, cambio, clave_venta)
        VALUES ($1, 1, 'ingreso', 'venta', 40, 0, 40, 'efectivo', 40, 50, 5, $2) RETURNING id
    `, [cajaId, clave]);
    await runQuery(`INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
                    VALUES ($1, 1, 1, 40, 0, 40)`, [id]);
    await runQuery("INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES ($1, 'efectivo', 40)", [id]);
    await runQuery(`INSERT INTO propinas (venta_id, receptor_id, importe, medio, huella)
                    VALUES ($1, 1, 5, 'efectivo', $2)`, [id, randomUUID()]);
    return id;
}

prueba('venta histórica conserva el original en la base y solo muestra importes comerciales', async (venta, cajaId, usuario) => {
    const id = await insertarHistorico(cajaId, venta.claveVenta);
    const copia = await obtenerTicketVenta(id, { ...usuario, id: 3, rol: 'propietario' }, 'copia');
    assert.partialDeepStrictEqual(copia, { montoTotal: 40, recibido: null, cambio: null });
    sinDetalle(copia);
    const repetida = await registrarVentaCompleta(venta);
    assert.partialDeepStrictEqual(repetida, { movimientoId: id, cambio: null, repetida: true });
    sinDetalle(repetida);
    const resumen = await obtenerResumenCaja(cajaId);
    assert.partialDeepStrictEqual(resumen, { total_ventas: 40, efectivo_esperado: 50 });
    sinDetalle(resumen);
    const excel = await obtenerDatosReporteExcel(cajaId, {});
    for (const filas of [excel.movimientos, await obtenerMovimientosCaja(cajaId)]) {
        assert.equal(filas.length, 1);
        assert.partialDeepStrictEqual(filas[0], { monto: 40, monto_recibido: null, cambio: null });
        sinDetalle(filas);
    }
    const csv = await generarReporteCSV(cajaId);
    assert.deepEqual(csv.split('\n')[1].split(';').slice(18, 20), ['', '']);
    const original = await getQuery(`SELECT m.monto_recibido, m.cambio, p.importe FROM movimientos m
        JOIN propinas p ON p.venta_id = m.id WHERE m.id = $1`, [id]);
    assert.deepEqual(original, { monto_recibido: 50, cambio: 5, importe: 5 });
});

prueba('al consultar un cierre histórico se conserva el arqueo que ya quedó guardado', async (venta, cajaId) => {
    await insertarHistorico(cajaId, venta.claveVenta);
    await runQuery(`UPDATE cajas SET estado = 'cerrada', fecha_cierre = now(), efectivo_esperado = 55,
        efectivo_real = 55, diferencia_efectivo = 0, qr_esperado = 0 WHERE id = $1`, [cajaId]);
    const resumen = await obtenerResumenCaja(cajaId);
    assert.partialDeepStrictEqual(resumen, { efectivo_esperado: 55, efectivo_real: 55, total_ventas: 40 });
    sinDetalle(resumen);
    const datos = await obtenerDatosCierreParaNotificacion(cajaId);
    assert.equal(datos.metricas.efectivoEsperado, 55);
    sinDetalle(datos);
});
