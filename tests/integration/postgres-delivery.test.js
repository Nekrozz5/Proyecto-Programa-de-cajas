const test = require('node:test');
const assert = require('node:assert/strict');
const { randomInt, randomUUID } = require('node:crypto');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearUsuario } = require('../../server/repositories/auth.repo');
const { abrirCaja, cerrarCaja, obtenerResumenCaja } = require('../../server/repositories/cajas.repo');
const { ejecutarConContextoTenant, allQuery, getQuery } = require('../../server/repositories/db');
const { registrarVentaCompleta, anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');
const { prepararDatosComerciales, productos } = require('../e2e/helpers/datos-comerciales');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');

const entrega = { cliente: 'Cliente de prueba', direccion: 'Calle 123', telefono: '+591 70012345' };
const leerMovimiento = (id) => getQuery(`
    SELECT canal_venta, datos_entrega::jsonb, referencia_externa, usuario_id, estado
    FROM movimientos WHERE id = $1
`, [id]);

test('PostgreSQL conserva el despacho y concilia las ventas locales y mototaxi', async () => {
    await conBasesPostgres(['delivery'], async ({ delivery: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        await prepararDatosComerciales(pool);
        await ejecutarConContextoTenant(contextoOperativo(pool), async () => {
            const operador = await crearUsuario('Operador delivery', String(randomInt(1000, 10000)), 'user');
            const admin = await crearUsuario('Admin delivery', randomUUID(), 'admin');
            const { id: productoId } = await getQuery('SELECT id FROM productos WHERE nombre = $1', [productos.efectivo.nombre]);
            const { id: estacion } = await getQuery('SELECT id FROM cajas_fisicas');
            const cajaId = await abrirCaja(operador, 100, estacion);
            const vender = (datos) => registrarVentaCompleta({
                cajaId, usuarioId: operador, items: [{ productoId, cantidad: 1 }], ...datos
            });

            const mototaxi = await vender({ metodoPago: 'efectivo', canalVenta: 'mototaxi', datosEntrega: entrega });
            assert.deepEqual(await leerMovimiento(mototaxi.movimientoId), {
                canal_venta: 'mototaxi', datos_entrega: entrega, referencia_externa: null,
                usuario_id: operador, estado: 'completado'
            });

            for (const datosEntrega of [[], { cliente: 123 }, { direccion: { calle: 'Calle 123' } }]) {
                await assert.rejects(vender({ metodoPago: 'efectivo', canalVenta: 'mototaxi', datosEntrega }), /datos de entrega/i);
            }
            assert.equal((await allQuery('SELECT id FROM movimientos WHERE caja_id = $1', [cajaId])).length, 1);
            assert.deepEqual(await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.efectivo.insumo]), {
                stock_actual: 9
            });

            const local = await vender({
                metodoPago: 'qr', canalVenta: 'local', datosEntrega: entrega, referenciaExterna: 'Pedido anterior',
                opcionesExtra: { referenciaQr: 'QR-LOCAL' }
            });
            assert.deepEqual(await leerMovimiento(local.movimientoId), {
                canal_venta: 'local', datos_entrega: null, referencia_externa: null,
                usuario_id: operador, estado: 'completado'
            });

            const mixta = await vender({
                metodoPago: 'mixto', canalVenta: 'mototaxi', datosEntrega: { direccion: '  Calle 123  ', telefono: ' ' },
                referenciaExterna: ' Despacho 42 ',
                opcionesExtra: { montoEfectivo: 10, montoQr: 15, referenciaQr: 'QR-MIXTO' }
            });
            assert.deepEqual(await leerMovimiento(mixta.movimientoId), {
                canal_venta: 'mototaxi', datos_entrega: { direccion: 'Calle 123' }, referencia_externa: 'Despacho 42',
                usuario_id: operador, estado: 'completado'
            });
            assert.deepEqual(await allQuery(`
                SELECT metodo_pago, monto, referencia FROM movimientos_pagos
                WHERE movimiento_id = $1 ORDER BY metodo_pago
            `, [mixta.movimientoId]), [
                { metodo_pago: 'efectivo', monto: 10, referencia: null },
                { metodo_pago: 'qr', monto: 15, referencia: 'QR-MIXTO' }
            ]);

            await assert.rejects(
                anularMovimientoConPermiso(operador, mototaxi.movimientoId, 'Pedido cancelado'),
                /permiso denegado/i
            );
            await anularMovimientoConPermiso(admin, mototaxi.movimientoId, 'Pedido cancelado');
            assert.deepEqual(await leerMovimiento(mototaxi.movimientoId), {
                canal_venta: 'mototaxi', datos_entrega: entrega, referencia_externa: null,
                usuario_id: operador, estado: 'anulado'
            });
            assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE nombre = $1', [productos.efectivo.insumo])).stock_actual, 8);

            const resumen = await obtenerResumenCaja(cajaId);
            assert.equal(resumen.ventas_locales, 25);
            assert.equal(resumen.ventas_mototaxi, 25);
            const cierre = await cerrarCaja(cajaId, 110, operador, 40);
            assert.equal(cierre.efectivoEsperado, 110);
            assert.equal(cierre.qrEsperado, 40);
            assert.equal(cierre.ventasTotalesTurno, 50);
            assert.equal(cierre.diferenciaEfectivo, 0);
            assert.equal(cierre.diferenciaQr, 0);
        });
    });
});
