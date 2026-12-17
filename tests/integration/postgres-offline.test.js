const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { prepararDatosComerciales, productos } = require('../e2e/helpers/datos-comerciales');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery, allQuery } = require('../../server/repositories/db');
const { crearUsuario } = require('../../server/repositories/auth.repo');
const { abrirCaja, cerrarCaja } = require('../../server/repositories/cajas.repo');
const { registrarVentaCompleta, anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');
const { verificarIntegridadKardexInsumos, obtenerPrediccionComprasInsumos } = require('../../server/repositories/inventario.repo');
const { obtenerDatosReporteExcel } = require('../../server/repositories/reportes.repo');

async function conTurno(probar) {
    await conBasesPostgres(['offline'], async ({ offline: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        await prepararDatosComerciales(pool);
        await ejecutarConContextoTenant(contextoOperativo(pool), async () => {
            const usuarioId = await crearUsuario('Operador offline', randomUUID(), 'admin');
            const { id: estacion } = await getQuery('SELECT id FROM cajas_fisicas');
            const cajaId = await abrirCaja(usuarioId, 0, estacion);
            const { id: productoId } = await getQuery('SELECT id FROM productos WHERE nombre = $1', [productos.qr.nombre]);
            await probar({
                cajaId, usuarioId, items: [{ productoId, cantidad: 2 }], metodoPago: 'qr',
                origen_offline: true, claveVenta: randomUUID(), created_at: new Date().toISOString()
            }, pool);
        });
    });
}

test.skip('la clave confirmada pertenece al operador y al turno originales, incluso tras el cierre', () =>
    conTurno(async (venta) => {
        const { movimientoId } = await registrarVentaCompleta(venta);
        const otro = await crearUsuario('Otro administrador', randomUUID(), 'admin');
        await assert.rejects(registrarVentaCompleta({ ...venta, usuarioId: otro }), /clave/i);
        await assert.rejects(registrarVentaCompleta({ ...venta, cajaId: 99 }), /clave/i);
        await cerrarCaja(venta.cajaId, 0, venta.usuarioId, 40);
        await assert.rejects(registrarVentaCompleta({ ...venta, claveVenta: randomUUID() }), /no está abierta/);
        const repetida = await registrarVentaCompleta(venta);
        assert.equal(repetida.movimientoId, movimientoId);
        assert.equal(repetida.repetida, true);
        assert.equal(repetida.claveVenta, venta.claveVenta);
        assert.equal((await allQuery('SELECT id FROM movimientos')).length, 1);
    })
);

test.skip('dos solicitudes y una respuesta perdida conservan un movimiento, pago, consumo y solicitud fiscal', () =>
    conTurno(async (venta, pool) => {
        await pool.query("UPDATE configuracion_negocio SET regimen_tributario = 'regimen_general', emite_factura = 1 WHERE id = 1");
        const factura = { ...venta, tipoComprobante: 'factura', clienteTipoDocumento: 'CI', clienteNitCi: '1234567' };
        const resultados = await Promise.all([
            registrarVentaCompleta(factura),
            registrarVentaCompleta({ ...factura, claveVenta: factura.claveVenta.toUpperCase() })
        ]);
        const { movimientoId } = await registrarVentaCompleta(factura);
        assert.equal(resultados.filter(r => r.repetida).length, 1);
        for (const r of resultados) assert.equal(r.movimientoId, movimientoId);
        assert.deepEqual(await allQuery('SELECT id, clave_venta, fecha_hora FROM movimientos'), [
            { id: movimientoId, clave_venta: venta.claveVenta, fecha_hora: new Date(venta.created_at) }
        ]);
        assert.deepEqual(await allQuery('SELECT movimiento_id, monto FROM movimientos_pagos'), [{ movimiento_id: movimientoId, monto: 40 }]);
        assert.deepEqual(await allQuery('SELECT movimiento_id FROM solicitudes_fiscales'), [{ movimiento_id: movimientoId }]);
        assert.deepEqual(await allQuery("SELECT cantidad FROM movimientos_insumos WHERE tipo = 'consumo_venta'"), [{ cantidad: 2 }]);
        assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.qr.insumo])).stock_actual, -1);
    })
);

test.skip('el conflicto offline es informativo en el reporte y la anulación restituye solo el consumo', () =>
    conTurno(async (venta) => {
        const verificar = async (saldo, consumo) => {
            const integridad = await verificarIntegridadKardexInsumos();
            assert.equal(integridad.integridadOk, true);
            const fila = integridad.detalles.find(i => i.nombre === productos.qr.insumo);
            assert.equal(fila.stockInsumo, saldo);
            assert.equal(fila.saldoCalculadoKardex, saldo);
            const compras = await obtenerPrediccionComprasInsumos();
            assert.equal(compras.find(i => i.insumoId === fila.insumoId).consumoTotalPeriodo, consumo);
            const reporte = await obtenerDatosReporteExcel(null, {});
            assert.equal(reporte.insumosKardex.find(i => i.id === fila.insumoId).stock_actual, saldo);
            return reporte.kardexCronologicoInsumos.filter(i => i.insumo_id === fila.insumoId && i.movimiento_id)
                .map(i => [i.tipo, i.cantidad, i.stock_resultante]);
        };
        assert.deepEqual(await verificar(1, 0), []);
        const { movimientoId } = await registrarVentaCompleta(venta);
        const conflicto = [['consumo_venta', 2, -1], ['ajuste_offline', 0, -1]];
        assert.deepEqual(await verificar(-1, 2), conflicto);
        await anularMovimientoConPermiso(venta.usuarioId, movimientoId, 'Devolución de venta offline');
        await assert.rejects(anularMovimientoConPermiso(venta.usuarioId, movimientoId, 'Otro intento'), /ya fue anulado/);
        assert.equal((await registrarVentaCompleta(venta)).movimientoId, movimientoId);
        assert.deepEqual(await verificar(1, 0), [...conflicto, ['reingreso_anulacion', 2, 1]]);
    })
);

test.skip('sin fecha o UUID no se puede generar una venta offline', () =>
    conTurno(async (venta) => {
        await assert.rejects(registrarVentaCompleta({ ...venta, claveVenta: null }), /clave/i);
        await assert.rejects(registrarVentaCompleta({ ...venta, created_at: null }), /fecha/i);
        assert.deepEqual(await allQuery('SELECT id FROM movimientos'), []);
    })
);

test.skip('si cambió el precio de catálogo se conserva el cobro offline para revisión', () =>
    conTurno(async (venta) => {
        await assert.rejects(registrarVentaCompleta({ ...venta, montoQr: 36, montoEfectivo: 0 }), /importe/i);
        assert.deepEqual(await allQuery('SELECT id FROM movimientos'), []);
        assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.qr.insumo])).stock_actual, 1);
    })
);
