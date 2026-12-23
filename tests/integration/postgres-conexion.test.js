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

async function conTurno(probar) {
    await conBasesPostgres(['nube'], async ({ nube: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        await prepararDatosComerciales(pool);
        await ejecutarConContextoTenant(contextoOperativo(pool), async () => {
            const usuarioId = await crearUsuario('Operador', randomUUID(), 'admin');
            const { id: estacion } = await getQuery('SELECT id FROM cajas_fisicas');
            const cajaId = await abrirCaja(usuarioId, 0, estacion);
            const { id: productoId } = await getQuery('SELECT id FROM productos WHERE nombre = $1', [productos.qr.nombre]);
            await probar({
                cajaId, usuarioId, items: [{ productoId, cantidad: 1 }], metodoPago: 'qr',
                claveVenta: randomUUID()
            }, pool);
        });
    });
}

test('la clave confirmada pertenece al operador y al turno originales, incluso tras el cierre', () =>
    conTurno(async (venta) => {
        const { movimientoId } = await registrarVentaCompleta(venta);
        const otro = await crearUsuario('Otro administrador', randomUUID(), 'admin');
        await assert.rejects(registrarVentaCompleta({ ...venta, usuarioId: otro }), /clave/i);
        await assert.rejects(registrarVentaCompleta({ ...venta, cajaId: 99 }), /clave/i);
        await cerrarCaja(venta.cajaId, 0, venta.usuarioId, 20);
        await assert.rejects(registrarVentaCompleta({ ...venta, claveVenta: randomUUID() }), /no está abierta/);
        const repetida = await registrarVentaCompleta(venta);
        assert.equal(repetida.movimientoId, movimientoId);
        assert.equal(repetida.repetida, true);
        assert.equal(repetida.claveVenta, venta.claveVenta);
        assert.equal((await allQuery('SELECT id FROM movimientos')).length, 1);
    })
);

test('dos solicitudes y una respuesta perdida conservan un movimiento, pago, consumo y solicitud fiscal', () =>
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
        assert.deepEqual(await allQuery('SELECT id, clave_venta, origen_offline, sincronizado_en FROM movimientos'), [
            { id: movimientoId, clave_venta: venta.claveVenta, origen_offline: false, sincronizado_en: null }
        ]);
        assert.deepEqual(await allQuery('SELECT movimiento_id, monto FROM movimientos_pagos'), [{ movimiento_id: movimientoId, monto: 20 }]);
        assert.deepEqual(await allQuery('SELECT movimiento_id FROM solicitudes_fiscales'), [{ movimiento_id: movimientoId }]);
        assert.deepEqual(await allQuery("SELECT cantidad FROM movimientos_insumos WHERE tipo = 'consumo_venta'"), [{ cantidad: 1 }]);
        assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.qr.insumo])).stock_actual, 0);
    })
);

test('la aplicación rechaza solicitudes pendientes antiguas sin modificar caja, inventario ni facturación', () =>
    conTurno(async venta => {
        const previo = { origen_offline: true, created_at: new Date().toISOString() };
        for (const extra of [previo, { ...previo, opcionesExtra: {} }, { opcionesExtra: previo },
            { origen_offline: true }, { created_at: previo.created_at }]) {
            await assert.rejects(registrarVentaCompleta({ ...venta, ...extra }), { status: 422 });
        }
        for (const tabla of ['movimientos','movimientos_pagos','detalle_movimientos','solicitudes_fiscales']) {
            assert.deepEqual(await allQuery('SELECT 1 FROM ' + tabla), []);
        }
        assert.deepEqual(await allQuery("SELECT 1 FROM movimientos_insumos WHERE tipo IN ('consumo_venta','ajuste_offline')"), []);
        assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.qr.insumo])).stock_actual, 1);
    })
);

test('un reintento de la venta confirmada no duplica el consumo que restaura una anulación', () =>
    conTurno(async venta => {
        const original = await registrarVentaCompleta(venta);
        await assert.rejects(registrarVentaCompleta({ ...venta, origen_offline: true }), { status: 422 });
        assert.equal((await registrarVentaCompleta(venta)).movimientoId, original.movimientoId);
        await anularMovimientoConPermiso(venta.usuarioId, original.movimientoId, 'Anular por corrección');
        assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.qr.insumo])).stock_actual, 1);
    })
);

test('si cambió el precio de catálogo se rechaza un importe que no coincide', () =>
    conTurno(async (venta) => {
        await assert.rejects(registrarVentaCompleta({ ...venta, montoQr: 36, montoEfectivo: 0 }), /importe/i);
        assert.deepEqual(await allQuery('SELECT id FROM movimientos'), []);
        assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.qr.insumo])).stock_actual, 1);
    })
);
