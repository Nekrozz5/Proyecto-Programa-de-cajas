const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { VERSION_VIGENTE, prepararVersion, actualizar, insertarCompra } = require('../fixtures/migrations');
const { ejecutarConContextoTenant, getQuery, runQuery } = require('../../server/repositories/db');
const { registrarVentaCompleta, anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');
const { abrirCaja, cerrarCaja, obtenerResumenCaja, reabrirCajaConPermiso,
    obtenerDatosCierreParaNotificacion } = require('../../server/repositories/cajas.repo');
const { obtenerPropinasTurno, registrarOperacionPropina, listarBeneficiariosPropina } = require('../../server/repositories/propinas.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL aislado' };
const efectivo = { importe: '5.00', medio: 'efectivo', confirmada: true };
const cuotas = [{ usuarioId: 1, importe: 1.67 }, { usuarioId: 2, importe: 1.67 }, { usuarioId: 3, importe: 1.66 }];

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
            metodoPago: 'efectivo', claveVenta: randomUUID(), propina: efectivo } };
    });
}

function prueba(nombre, ejecutar) {
    test(nombre, opciones, () => conBasesPostgres(['local'], async ({ local }) => {
        const { contexto, cajaId, venta } = await preparar(local, 'local');
        return ejecutarConContextoTenant(contexto, () => ejecutar(venta, cajaId));
    }));
}

function pago(ventaId) {
    return { tipo: 'liquidar', ventaId, version: 0, clave: randomUUID(), beneficiarios: [3, 1, 2] };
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

prueba('propina y venta atómicas, vuelto, cero, rechazo sin residuos y reintento concurrente', async (venta, cajaId) => {
    for (const cambio of [{ usuarioId: 5 }, { usuarioId: 4 }, { montoRecibido: 44.99 }, { cambioEntregado: 1 },
        { propina: { ...efectivo, importe: -1 } }, { origen_offline: true }, { canalVenta: 'mototaxi' },
        { tipoComprobante: 'factura' }, { claveVenta: null }, { autorizacionId: randomUUID() }]) {
        await assert.rejects(registrarVentaCompleta({ ...venta, ...cambio }));
    }
    // Fuerza un fallo al final, después de la cabecera, el pago y el detalle.
    await runQuery('ALTER TABLE propinas ADD CONSTRAINT fallo_tardio CHECK (importe <> 6)');
    await assert.rejects(registrarVentaCompleta({ ...venta, propina: { ...efectivo, importe: 6 } }), { code: '23514' });
    assert.deepEqual(await getQuery(`SELECT (SELECT count(*)::int FROM movimientos) ventas,
        (SELECT count(*)::int FROM movimientos_pagos) pagos, (SELECT count(*)::int FROM detalle_movimientos) detalles,
        (SELECT count(*)::int FROM propinas) propinas`), { ventas: 0, pagos: 0, detalles: 0, propinas: 0 });
    const datos = { ...venta, montoRecibido: 50, cambioEntregado: 5 };
    const resultados = await Promise.all([registrarVentaCompleta(datos), registrarVentaCompleta(datos)]);
    assert.equal(resultados.filter(r => r.repetida).length, 1);
    for (const r of resultados) {
        assert.equal(r.movimientoId, resultados[0].movimientoId);
        assert.deepEqual([r.montoTotal, r.totalConPropina, r.propina.importe, r.propina.medio,
            Number(r.propina.receptorId), r.cambio], [40, 45, 5, 'efectivo', 1, 5]);
    }
    assert.deepEqual(await getQuery(`SELECT m.monto, m.monto_efectivo, m.monto_recibido, m.cambio, p.monto AS pago
        FROM movimientos m JOIN movimientos_pagos p ON m.id = p.movimiento_id`),
    { monto: 40, monto_efectivo: 40, monto_recibido: 50, cambio: 5, pago: 40 });
    await assert.rejects(registrarVentaCompleta({ ...datos, propina: undefined }), { status: 409 });
    await assert.rejects(registrarVentaCompleta({ ...datos, propina: { ...efectivo, importe: 6 } }), { status: 409 });
    const cero = await registrarVentaCompleta({ ...venta, claveVenta: randomUUID(), propina: { importe: '0' } });
    assert.equal(cero.propina, undefined);
    assert.equal((await obtenerPropinasTurno(2, cajaId)).length, 1);
    await assert.rejects(registrarOperacionPropina(2, pago(cero.movimientoId)), { status: 404 });
    assert.partialDeepStrictEqual(await obtenerResumenCaja(cajaId),
        { total_ventas: 80, cantidad_ventas: 2, propinas_efectivo: 5, efectivo_esperado: 95 });
});

prueba('propina en competencia, permisos, compensación, historial y anulación', async (venta, cajaId) => {
    const { movimientoId } = await registrarVentaCompleta(venta);
    const a = pago(movimientoId);
    for (const actor of [1, 4, 5]) {
        await assert.rejects(registrarOperacionPropina(actor, a), { status: 403 });
        await assert.rejects(obtenerPropinasTurno(actor, cajaId), { status: 403 });
        await assert.rejects(listarBeneficiariosPropina(actor), { status: 403 });
    }
    await runQuery('UPDATE usuarios SET activo = 0 WHERE id = 5');
    assert.deepEqual(await listarBeneficiariosPropina(2), [1, 2, 3].map(id => ({
        id: String(id), nombre: 'Persona ' + (id - 1)
    })));
    for (const id of [4, 5, 99]) {
        await assert.rejects(registrarOperacionPropina(2, { ...a, beneficiarios: [1, id] }), { status: 422 });
    }
    assert.deepEqual((await obtenerPropinasTurno(2, cajaId))[0].historial, []);
    const competencia = await Promise.allSettled([a, pago(movimientoId)].map(s => registrarOperacionPropina(2, s)));
    assert.equal(competencia.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(competencia.find(r => r.status === 'rejected').reason.status, 409);
    const { operacion } = competencia.find(r => r.value).value;
    const ganadora = { ...a, clave: operacion.clave };
    assert.deepEqual(operacion.reparto, cuotas);
    assert.deepEqual(await registrarOperacionPropina(2, ganadora), { operacion, repetida: true });
    await assert.rejects(registrarOperacionPropina(2, { ...ganadora, beneficiarios: [1] }), { status: 409 });
    await assert.rejects(registrarOperacionPropina(3, ganadora), { status: 409 });
    await assert.rejects(anularMovimientoConPermiso(2, movimientoId, 'Error'), { status: 409 });
    assert.partialDeepStrictEqual(await obtenerResumenCaja(cajaId), { efectivo_esperado: 50, total_ventas: 40, total_egresos: 0 });
    const correccion = { tipo: 'compensar', clave: randomUUID(), ventaId: movimientoId, version: 1, motivo: 'Reintegro' };
    const repetidos = await Promise.all([1, 2].map(() => registrarOperacionPropina(3, correccion)));
    assert.equal(repetidos.filter(r => r.repetida).length, 1);
    assert.deepEqual(repetidos[0].operacion.reparto.map(c => c.importe), [-1.67, -1.67, -1.66]);
    await assert.rejects(registrarOperacionPropina(2, pago(movimientoId)), { status: 409 });
    assert.equal((await registrarOperacionPropina(2, ganadora)).repetida, true);
    assert.equal((await obtenerResumenCaja(cajaId)).efectivo_esperado, 55);
    await anularMovimientoConPermiso(2, movimientoId, 'Error de venta');
    await assert.rejects(registrarOperacionPropina(2, { ...pago(movimientoId), version: 2 }), { status: 409 });
    await assert.rejects(runQuery('UPDATE propinas SET importe = 1 WHERE venta_id = $1', [movimientoId]), /inmutable/);
    await assert.rejects(runQuery('UPDATE operaciones_propina SET motivo = $1 WHERE version = 2', ['Cambio']), /inmutable/);
    const [detalle] = await obtenerPropinasTurno(3, cajaId);
    assert.deepEqual([detalle.estado, detalle.motivoAnulacion, detalle.historial.length], ['anulada', 'Error de venta', 2]);
    assert.partialDeepStrictEqual(await cerrarCaja(cajaId, 10, 1, 0), { ventasTotalesTurno: 0, propinasEfectivo: 0 });
});

prueba('una anulación y una liquidación de propina en competencia se excluyen', async (venta, cajaId) => {
    const { movimientoId } = await registrarVentaCompleta(venta);
    const [anulacion, liquidacion] = await Promise.allSettled([
        anularMovimientoConPermiso(2, movimientoId, 'Reintegro completo'),
        registrarOperacionPropina(3, pago(movimientoId))
    ]);
    const [detalle] = await obtenerPropinasTurno(2, cajaId);
    const resumen = await obtenerResumenCaja(cajaId);
    if (anulacion.status === 'fulfilled') {
        assert.equal(liquidacion.reason.status, 409);
        assert.deepEqual([detalle.estado, detalle.version, resumen.efectivo_esperado], ['anulada', 0, 10]);
    } else {
        assert.equal(anulacion.reason.status, 409);
        assert.equal(liquidacion.status, 'fulfilled');
        assert.deepEqual([detalle.estado, detalle.version, resumen.efectivo_esperado], ['liquidada', 1, 50]);
    }
});

prueba('custodia de propinas en efectivo y QR, pago posterior al cierre y reapertura', async (venta, cajaId) => {
    const primera = await registrarVentaCompleta({ ...venta, metodoPago: 'qr' });
    const segunda = await registrarVentaCompleta({ ...venta, claveVenta: randomUUID(), metodoPago: 'mixto',
        montoEfectivo: 15, montoQr: 25, propina: { ...efectivo, medio: 'qr', importe: 3.25 } });
    await assert.rejects(cerrarCaja(cajaId, 25, 1, 65), /motivo/);
    assert.partialDeepStrictEqual(await cerrarCaja(cajaId, 30, 1, 68.25), {
        ventasTotalesTurno: 80, efectivoEsperado: 30, qrEsperado: 68.25, diferenciaEfectivo: 0, diferenciaQr: 0,
        propinasEfectivo: 5, propinasQr: 3.25, ventasEfectivo: 15, ingresosQR: 65
    });
    await registrarOperacionPropina(2, pago(primera.movimientoId));
    await registrarOperacionPropina(3, pago(segunda.movimientoId));
    assert.partialDeepStrictEqual(await obtenerResumenCaja(cajaId),
        { efectivo_esperado: 30, qr_esperado: 68.25, propinas_efectivo: 5, propinas_qr: 3.25 });
    assert.partialDeepStrictEqual((await obtenerDatosCierreParaNotificacion(cajaId)).metricas,
        { totalVentas: 80, efectivoEsperado: 30, qrEsperado: 68.25, propinasEfectivo: 5, propinasQr: 3.25 });
    assert.deepEqual((await obtenerPropinasTurno(2, cajaId)).map(t => t.estado), ['liquidada', 'liquidada']);
    await reabrirCajaConPermiso(2, cajaId, 'Verificar custodia');
    assert.partialDeepStrictEqual(await cerrarCaja(cajaId, 25, 1, 65),
        { efectivoEsperado: 25, qrEsperado: 65, propinasEfectivo: 0, propinasQr: 0, ventasTotalesTurno: 80 });
});

test('propinas aisladas aunque coincidan venta, turno, actores y claves en dos negocios', opciones, () =>
    conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const uno = await preparar(a, 'uno');
        const dos = await preparar(b, 'dos');
        await ejecutarConContextoTenant(dos.contexto, async () => {
            await runQuery("UPDATE usuarios SET nombre = 'Solo segundo local' WHERE id = 1");
            assert.equal((await listarBeneficiariosPropina(3))[0].nombre, 'Solo segundo local');
        });
        const solicitud = pago(1);
        for (const local of [uno, dos]) {
            await ejecutarConContextoTenant(local.contexto, async () => {
                const venta = await registrarVentaCompleta({ ...local.venta, claveVenta: uno.venta.claveVenta });
                assert.equal(Number(venta.movimientoId), 1);
                assert.equal(Number(local.cajaId), 1);
                assert.equal((await obtenerPropinasTurno(2, 1))[0].version, 0);
                await registrarOperacionPropina(2, { ...solicitud, beneficiarios: local === uno ? [1] : [2] });
            });
        }
        await ejecutarConContextoTenant(uno.contexto, async () => {
            assert.equal((await listarBeneficiariosPropina(3))[0].nombre, 'Persona 0');
            assert.deepEqual((await obtenerPropinasTurno(2, 1))[0].historial[0].reparto, [{ usuarioId: 1, importe: 5 }]);
        });
    }));
