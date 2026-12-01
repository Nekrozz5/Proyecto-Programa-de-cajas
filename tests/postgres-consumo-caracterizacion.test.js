const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('./postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { ejecutarConContextoTenant, allQuery, getQuery, runQuery } = require('../server/repositories/db');
const inventario = require('../server/repositories/inventario.repo');
const catalogo = require('../server/repositories/catalogo.repo');
const cajas = require('../server/repositories/cajas.repo');
const ventas = require('../server/repositories/ventas.repo');

test('caracterización del consumo observable de registrarVentaCompleta', { timeout: 60_000 }, (t) =>
    conBasesPostgres(['consumo'], async ({ consumo: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        const contexto = contextoOperativo(pool);
        await ejecutarConContextoTenant(contexto, async () => {
            const usuarioId = (await runQuery(
                'INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol) VALUES ($1, $2, $3, $4, $5) RETURNING id',
                [contexto.tenantId, 'Cajero consumo', 'cajero-consumo', randomUUID(), 'admin']
            )).lastID;
            await runQuery('INSERT INTO configuracion_negocio (id, usa_recetas_ensamblaje, usa_stock_directo) VALUES (1, 1, 1)');
            const estacion = await cajas.crearCajaFisica('Terminal consumo', usuarioId);
            const cajaId = await cajas.abrirCaja(usuarioId, 0, estacion);
            const vender = (items) => ventas.registrarVentaCompleta({ cajaId, usuarioId, items, metodoPago: 'qr' });
            const detalle = (movimientoId) => allQuery(
                'SELECT producto_id, cantidad, precio_unitario, costo_unitario, subtotal FROM detalle_movimientos WHERE movimiento_id = $1 ORDER BY id',
                [movimientoId]
            );
            const consumos = (movimientoId) => allQuery(
                "SELECT insumo_id, cantidad, costo_unitario FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'consumo_venta' ORDER BY insumo_id",
                [movimientoId]
            );
            const directos = (movimientoId) => allQuery(
                "SELECT producto_id, cantidad, costo_unitario FROM movimientos_productos_directos WHERE movimiento_id = $1 AND tipo = 'venta' ORDER BY producto_id",
                [movimientoId]
            );

            const base = await inventario.crearInsumo('Base', 'unidades', 40, 2);
            const extra = await inventario.crearInsumo('Extra', 'unidades', 40, 3);
            const sustituto = await inventario.crearInsumo('Sustituto', 'unidades', 40, 5);
            const receta = (await catalogo.crearProductoConInsumos({
                nombre: 'Receta', precio: 10, tipoComposicion: 'receta', insumosReceta: [{ insumoId: base, cantidad: 1 }]
            })).id;
            const grupo = await catalogo.crearGrupoModificadores({
                nombre: 'Cambios', opciones: [
                    { nombre: 'Extra', insumoId: extra, cantidadInsumo: 2, precioAdicional: 1 },
                    { nombre: 'Reemplazo', insumoId: sustituto, insumoReemplazadoId: base, cantidadInsumo: 1 },
                    { nombre: 'Presentación' }
                ]
            }, usuarioId);
            await catalogo.asignarModificadoresAProducto(receta, [grupo], usuarioId);
            const opciones = (await catalogo.obtenerGruposModificadores()).find((g) => g.id === grupo).opciones;
            const opcion = (nombre) => opciones.find((o) => o.nombre === nombre).id;

            await t.test('a) receta simple en cantidades 1 y 3', async () => {
                for (const cantidad of [1, 3]) {
                    const venta = await vender([{ productoId: receta, cantidad }]);
                    assert.deepEqual(await detalle(venta.movimientoId), [{ producto_id: receta, cantidad, precio_unitario: 10, costo_unitario: 2, subtotal: cantidad * 10 }]);
                    assert.deepEqual(await consumos(venta.movimientoId), [{ insumo_id: base, cantidad, costo_unitario: 2 }]);
                }
            });

            await t.test('b) modificador extra suma insumo, precio y costo', async () => {
                const venta = await vender([{ productoId: receta, cantidad: 1, modificadores: [opcion('Extra')] }]);
                assert.deepEqual(await detalle(venta.movimientoId), [{ producto_id: receta, cantidad: 1, precio_unitario: 11, costo_unitario: 8, subtotal: 11 }]);
                assert.deepEqual(await consumos(venta.movimientoId), [
                    { insumo_id: base, cantidad: 1, costo_unitario: 2 },
                    { insumo_id: extra, cantidad: 2, costo_unitario: 3 }
                ]);
                assert.equal(venta.items[0].textoModificadores, 'Extra (+Bs 1.00)');
                assert.equal((await getQuery('SELECT costo_adicional FROM detalle_movimientos_modificadores WHERE detalle_movimiento_id = (SELECT id FROM detalle_movimientos WHERE movimiento_id = $1)', [venta.movimientoId])).costo_adicional, 6);
            });

            await t.test('c) reemplazo quita base y agrega sustituto', async () => {
                const venta = await vender([{ productoId: receta, cantidad: 1, modificadores: [opcion('Reemplazo')] }]);
                assert.deepEqual(await detalle(venta.movimientoId), [{ producto_id: receta, cantidad: 1, precio_unitario: 10, costo_unitario: 5, subtotal: 10 }]);
                assert.deepEqual(await consumos(venta.movimientoId), [{ insumo_id: sustituto, cantidad: 1, costo_unitario: 5 }]);
                assert.equal((await getQuery('SELECT costo_adicional FROM detalle_movimientos_modificadores WHERE detalle_movimiento_id = (SELECT id FROM detalle_movimientos WHERE movimiento_id = $1)', [venta.movimientoId])).costo_adicional, 3);
            });

            await t.test('d) dos líneas con modificadores distintos acumulan el insumo base', async () => {
                const venta = await vender([
                    { productoId: receta, cantidad: 1, modificadores: [opcion('Extra')] },
                    { productoId: receta, cantidad: 1, modificadores: [opcion('Presentación')] }
                ]);
                assert.deepEqual((await detalle(venta.movimientoId)).map((d) => [d.cantidad, d.precio_unitario, d.costo_unitario]), [[1, 11, 8], [1, 10, 2]]);
                assert.deepEqual(await consumos(venta.movimientoId), [
                    { insumo_id: base, cantidad: 2, costo_unitario: 2 },
                    { insumo_id: extra, cantidad: 2, costo_unitario: 3 }
                ]);
            });

            const directo = await catalogo.crearProducto('Directo', 7, 4, '', 8);
            const combo = (await catalogo.crearProductoConInsumos({
                nombre: 'Combo mixto', precio: 20, tipoComposicion: 'combo',
                componentesCombo: [{ productoId: directo, cantidad: 1 }, { productoId: receta, cantidad: 1 }]
            })).id;
            await t.test('e) combo consume directo y receta, con costo de ambos componentes', async () => {
                const venta = await vender([{ productoId: combo, cantidad: 2 }]);
                assert.deepEqual(await detalle(venta.movimientoId), [{ producto_id: combo, cantidad: 2, precio_unitario: 20, costo_unitario: 6, subtotal: 40 }]);
                assert.deepEqual(await consumos(venta.movimientoId), [{ insumo_id: base, cantidad: 2, costo_unitario: 2 }]);
                assert.deepEqual(await directos(venta.movimientoId), [{ producto_id: directo, cantidad: 2, costo_unitario: 4 }]);
                assert.deepEqual((await allQuery('SELECT componente_producto_id, cantidad_unitaria, cantidad_total, costo_unitario_congelado FROM detalle_movimientos_combos WHERE detalle_movimiento_id = (SELECT id FROM detalle_movimientos WHERE movimiento_id = $1) ORDER BY componente_producto_id', [venta.movimientoId])), [
                    { componente_producto_id: receta, cantidad_unitaria: 1, cantidad_total: 2, costo_unitario_congelado: 2 },
                    { componente_producto_id: directo, cantidad_unitaria: 1, cantidad_total: 2, costo_unitario_congelado: 4 }
                ].sort((a, b) => a.componente_producto_id - b.componente_producto_id));
            });

            await t.test('f) lote específico y salida automática FEFO', async () => {
                const loteado = await catalogo.crearProducto('Loteado', 9, 4, '', 0);
                await inventario.registrarCompraProductoDirecto(loteado, 3, 12, '2090-01-01');
                await inventario.registrarCompraProductoDirecto(loteado, 3, 12, '2090-02-01');
                const lotes = await allQuery('SELECT id, stock FROM producto_lotes WHERE producto_id = $1 ORDER BY fecha_vencimiento', [loteado]);
                const venta = await vender([{ productoId: loteado, cantidad: 1, loteId: lotes[1].id }, { productoId: loteado, cantidad: 1 }]);
                assert.deepEqual(await directos(venta.movimientoId), [{ producto_id: loteado, cantidad: 2, costo_unitario: 4 }]);
                assert.deepEqual((await allQuery('SELECT id, stock FROM producto_lotes WHERE producto_id = $1 ORDER BY fecha_vencimiento', [loteado])).map((l) => l.stock), [2, 2]);
            });

            await t.test('g) stock insuficiente conserva mensajes exactos', async () => {
                const escaso = await inventario.crearInsumo('Escaso', 'unidades', 1, 2);
                const recetaEscasa = (await catalogo.crearProductoConInsumos({ nombre: 'Receta escasa', precio: 5, tipoComposicion: 'receta', insumosReceta: [{ insumoId: escaso, cantidad: 1 }] })).id;
                await assert.rejects(vender([{ productoId: recetaEscasa, cantidad: 2 }]), { message: 'Stock insuficiente de insumo "Escaso": se requieren 2 unidades pero solo hay 1 unidades en inventario.' });
                const directoEscaso = await catalogo.crearProducto('Directo escaso', 5, 2, '', 1);
                await assert.rejects(vender([{ productoId: directoEscaso, cantidad: 2 }]), { message: 'Stock insuficiente del producto "Directo escaso": se requieren 2 unidades pero solo hay 1 unidades en stock.' });
            });
        });
    })
);
