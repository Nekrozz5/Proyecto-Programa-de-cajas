const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, allQuery, getQuery, runQuery } = require('../../server/repositories/db');
const inventario = require('../../server/repositories/inventario.repo');
const catalogo = require('../../server/repositories/catalogo.repo');
const cajas = require('../../server/repositories/cajas.repo');
const ventas = require('../../server/repositories/ventas.repo');

test('caracterización del consumo observable de registrarVentaCompleta', { timeout: 60_000 }, (t) =>
    conBasesPostgres(['consumo'], async ({ consumo: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        const contexto = contextoOperativo(pool);
        await ejecutarConContextoTenant(contexto, async () => {
            const usuarioId = (await runQuery(
                'INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol) VALUES ($1, $2, $3, $4, $5) RETURNING id',
                [contexto.tenantId, 'Cajero consumo', 'cajero-consumo', randomUUID(), 'admin']
            )).lastID;
            await runQuery('INSERT INTO configuracion_negocio (id, usa_recetas_ensamblaje) VALUES (1, 1)');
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

            const reventa = (await catalogo.crearProductoConInsumos({
                nombre: 'Reventa', precio: 7, tipoComposicion: 'unitario',
                insumoNuevo: { nombre: 'Reventa física', unidadMedida: 'unidades', stockInicial: 8, costoPorUnidad: 4 }
            })).id;
            const insumoReventa = (await getQuery('SELECT insumo_id FROM recetas WHERE producto_id = $1', [reventa])).insumo_id;
            const combo = (await catalogo.crearProductoConInsumos({
                nombre: 'Combo mixto', precio: 20, tipoComposicion: 'combo',
                componentesCombo: [{ productoId: reventa, cantidad: 1 }, { productoId: receta, cantidad: 1 }]
            })).id;
            await t.test('e) combo consume reventa y receta, con costo de ambos componentes', async () => {
                const venta = await vender([{ productoId: combo, cantidad: 2 }]);
                assert.deepEqual(await detalle(venta.movimientoId), [{ producto_id: combo, cantidad: 2, precio_unitario: 20, costo_unitario: 6, subtotal: 40 }]);
                assert.deepEqual(await consumos(venta.movimientoId), [
                    { insumo_id: base, cantidad: 2, costo_unitario: 2 },
                    { insumo_id: insumoReventa, cantidad: 2, costo_unitario: 4 }
                ].sort((a, b) => a.insumo_id - b.insumo_id));
                assert.deepEqual((await allQuery('SELECT componente_producto_id, cantidad_unitaria, cantidad_total, costo_unitario_congelado FROM detalle_movimientos_combos WHERE detalle_movimiento_id = (SELECT id FROM detalle_movimientos WHERE movimiento_id = $1) ORDER BY componente_producto_id', [venta.movimientoId])), [
                    { componente_producto_id: receta, cantidad_unitaria: 1, cantidad_total: 2, costo_unitario_congelado: 2 },
                    { componente_producto_id: reventa, cantidad_unitaria: 1, cantidad_total: 2, costo_unitario_congelado: 4 }
                ].sort((a, b) => a.componente_producto_id - b.componente_producto_id));
            });

            await t.test('f) reventa repetida consume una sola rama de insumos', async () => {
                const venta = await vender([{ productoId: reventa, cantidad: 1 }, { productoId: reventa, cantidad: 1 }]);
                assert.deepEqual(await consumos(venta.movimientoId), [{ insumo_id: insumoReventa, cantidad: 2, costo_unitario: 4 }]);
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [insumoReventa])).stock_actual, 4);
                await ventas.anularMovimientoConPermiso(usuarioId, venta.movimientoId, 'Devolución de reventa');
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [insumoReventa])).stock_actual, 6);
            });

            const escaso = await inventario.crearInsumo('Escaso', 'unidades', 1, 2);
            const recetaEscasa = (await catalogo.crearProductoConInsumos({ nombre: 'Receta escasa', precio: 5, tipoComposicion: 'receta', insumosReceta: [{ insumoId: escaso, cantidad: 1 }] })).id;
            await t.test('g) stock insuficiente conserva mensajes exactos', async () => {
                await assert.rejects(vender([{ productoId: recetaEscasa, cantidad: 2 }]), { message: 'Stock insuficiente de insumo "Escaso": se requieren 2 unidades pero solo hay 1 unidades en inventario.' });
                await assert.rejects(
                    runQuery("INSERT INTO productos (nombre, precio, costo, tipo_inventario) VALUES ('Directo escaso', 5, 2, 'directo') RETURNING id"),
                    { code: '23514' }
                );
            });

            await t.test('h) conflicto offline deja stock negativo y conserva la trazabilidad', { skip: 'Ventas offline en desarrollo' }, async () => {
                const claveVenta = randomUUID();
                const fechaVenta = new Date(Date.now() - 60_000).toISOString();
                const datosVenta = {
                    cajaId, usuarioId, items: [{ productoId: recetaEscasa, cantidad: 2 }], metodoPago: 'qr',
                    opcionesExtra: { claveVenta, origen_offline: true, created_at: fechaVenta }
                };
                const venta = await ventas.registrarVentaCompleta(datosVenta);
                assert.equal(venta.stockInsuficiente, true);
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [escaso])).stock_actual, -1);
                assert.deepEqual(await consumos(venta.movimientoId), [{ insumo_id: escaso, cantidad: 2, costo_unitario: 2 }]);

                const movimiento = await getQuery(
                    'SELECT origen_offline, sincronizado_en, fecha_hora FROM movimientos WHERE id = $1',
                    [venta.movimientoId]
                );
                assert.equal(movimiento.origen_offline, true);
                assert.ok(movimiento.sincronizado_en instanceof Date);
                assert.equal(movimiento.fecha_hora.toISOString(), fechaVenta);
                assert.ok(movimiento.sincronizado_en >= movimiento.fecha_hora);

                const ajuste = await getQuery(
                    "SELECT cantidad, stock_resultante, observacion FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'ajuste_offline'",
                    [venta.movimientoId]
                );
                assert.equal(ajuste.cantidad, 0);
                assert.match(ajuste.observacion, /consumo de 2 .*consumo_venta/i);
                assert.equal(ajuste.stock_resultante, -1);
                assert.match(ajuste.observacion, /conflicto offline/i);

                const repetida = await ventas.registrarVentaCompleta(datosVenta);
                assert.equal(repetida.repetida, true);
                assert.equal(repetida.movimientoId, venta.movimientoId);
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [escaso])).stock_actual, -1);
                await assert.rejects(vender([{ productoId: recetaEscasa, cantidad: 1 }]), /Stock insuficiente/);

                await ventas.anularMovimientoConPermiso(usuarioId, venta.movimientoId, 'Anulación de conflicto offline');
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [escaso])).stock_actual, 1);
            });
        });
    })
);
