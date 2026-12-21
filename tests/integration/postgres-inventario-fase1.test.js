const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery, allQuery, runQuery } = require('../../server/repositories/db');
const inventario = require('../../server/repositories/inventario.repo');
const catalogo = require('../../server/repositories/catalogo.repo');
const cajas = require('../../server/repositories/cajas.repo');
const ventas = require('../../server/repositories/ventas.repo');

test('Inventario: saldo único, reventa y vencimiento', { timeout: 60_000 }, (t) =>
    conBasesPostgres(['inventario'], async ({ inventario: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        const contexto = contextoOperativo(pool);
        await ejecutarConContextoTenant(contexto, async () => {
            const admin = (await runQuery(
                'INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol) VALUES ($1, $2, $3, $4, $5) RETURNING id',
                [contexto.tenantId, 'Responsable inventario', 'responsable-inventario', randomUUID(), 'admin']
            )).lastID;

            await t.test('ajuste de insumo de 10 a 4 conserva integridad del Kardex', async () => {
                const id = await inventario.crearInsumo('Insumo de ajuste', 'unidades', 10, 2);
                await inventario.actualizarInsumo(id, { stockActual: 4 }, admin);
                const movimiento = await getQuery('SELECT cantidad FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = $2', [id, 'ajuste']);
                assert.equal(movimiento.cantidad, -6);
                assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
            });

            await t.test('alta directa queda obsoleta y reventa crea insumo con receta 1:1', async () => {
                await assert.rejects(catalogo.crearProductoConInsumos({
                    nombre: 'Directo', precio: 5, tipoComposicion: 'directo'
                }), /crea una reventa vinculada a un insumo/i);
                const reventa = await catalogo.crearProductoConInsumos({
                    nombre: 'Agua', precio: 8, tipoComposicion: 'unitario',
                    usuarioId: admin,
                    insumoNuevo: { nombre: 'Agua física', unidadMedida: 'unidades', stockInicial: 3, costoPorUnidad: 2, stockSeguridad: 1 }
                });
                const receta = await getQuery('SELECT insumo_id, cantidad_requerida FROM recetas WHERE producto_id = $1', [reventa.id]);
                assert.equal(receta.cantidad_requerida, 1);
                assert.deepEqual(await getQuery('SELECT stock_antes, cpp_antes, usuario_id FROM movimientos_insumos WHERE insumo_id = $1', [receta.insumo_id]), { stock_antes: 0, cpp_antes: 0, usuario_id: admin });
                assert.equal((await getQuery('SELECT stock_seguridad FROM insumos WHERE id = $1', [receta.insumo_id])).stock_seguridad, 1);
            });

            await t.test('baja de producto de reventa conserva el saldo del insumo', async () => {
                const insumo = await inventario.crearInsumo('Baja física', 'unidades', 3, 2);
                const producto = (await catalogo.crearProductoConInsumos({ nombre: 'Baja comercial', precio: 8, tipoComposicion: 'unitario', insumoUnitarioId: insumo })).id;
                await catalogo.eliminarProducto(producto, admin);
                assert.equal((await getQuery('SELECT activo FROM productos WHERE id = $1', [producto])).activo, 0);
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [insumo])).stock_actual, 3);
            });

            await t.test('venta rechaza receta vacía sola y como componente de combo', async () => {
                await runQuery("INSERT INTO configuracion_negocio (id, usa_recetas_ensamblaje) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET usa_recetas_ensamblaje = 1");
                const receta = (await runQuery("INSERT INTO productos (nombre, precio, costo, tipo_inventario) VALUES ('Receta vacía', 8, 0, 'receta') RETURNING id")).lastID;
                const combo = (await runQuery("INSERT INTO productos (nombre, precio, costo, tipo_inventario) VALUES ('Combo vacío', 8, 0, 'combo') RETURNING id")).lastID;
                await runQuery('INSERT INTO combo_componentes (combo_producto_id, componente_producto_id, cantidad) VALUES ($1, $2, 1)', [combo, receta]);
                const estacion = await cajas.crearCajaFisica('Caja inventario', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                const vender = (productoId) => ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId, cantidad: 1 }], metodoPago: 'qr' });
                await assert.rejects(vender(receta), /El producto "Receta vacía" no tiene ingredientes en su receta\./);
                await assert.rejects(vender(combo), /El componente "Receta vacía" del combo "Combo vacío" no tiene ingredientes en su receta\./);
                assert.equal(Number((await getQuery('SELECT COUNT(*) AS total FROM movimientos')).total), 0);
                await cajas.cerrarCaja(caja, 0, admin, 0, 'Conciliación de prueba');
            });

            await t.test('compra registra base de CPP y vencimiento informativo R2', async () => {
                const id = await inventario.crearInsumo('Fecha con saldo', 'unidades', 5, 2, 1, 1, '2090-06-01');
                assert.deepEqual(await getQuery(
                    "SELECT stock_antes, cpp_antes FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'inventario_inicial'", [id]
                ), { stock_antes: 0, cpp_antes: 0 });
                await inventario.registrarCompraInsumo(id, 5, 20, 'Compra', null, {}, '2090-07-01');
                assert.deepEqual(await getQuery(
                    "SELECT stock_antes, cpp_antes FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'compra' ORDER BY id DESC LIMIT 1", [id]
                ), { stock_antes: 5, cpp_antes: 2 });
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [id])).fecha_vencimiento, '2090-06-01');
                await inventario.registrarCompraInsumo(id, 1, 4, 'Compra', null, {}, '2090-05-01');
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [id])).fecha_vencimiento, '2090-05-01');
                await inventario.registrarCompraInsumo(id, 1, 4);
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [id])).fecha_vencimiento, '2090-05-01');
                const agotado = await inventario.crearInsumo('Fecha sin saldo', 'unidades', 0, 0, 0, 1, '2090-01-01');
                await inventario.registrarCompraInsumo(agotado, 2, 6, 'Compra', null, {}, '2090-08-01');
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [agotado])).fecha_vencimiento, '2090-08-01');
                await inventario.registrarMermaInsumo(agotado, 2, 'Agotado');
                await inventario.registrarCompraInsumo(agotado, 1, 3);
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [agotado])).fecha_vencimiento, '2090-08-01');
            });

            await t.test('bote de café se compra por presentación y la receta consume gramos', async () => {
                const cafe = await inventario.crearInsumo('Café soluble para presentaciones', 'gramos', 0, 0);
                const presentacionNueva = { cantidadPresentaciones: 1, nuevaPresentacion: { nombre: 'Bote Nescafé 170 g', cantidadBase: 170 } };
                await inventario.registrarCompraInsumo(cafe, null, 45, 'Compra de café', null, { usuarioId: admin }, null, presentacionNueva);
                const compra = await getQuery(
                    "SELECT cantidad, cantidad_presentaciones, factor_base_snapshot, nombre_presentacion_snapshot, costo_promedio_resultante, stock_antes, cpp_antes FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'compra' ORDER BY id DESC LIMIT 1",
                    [cafe]
                );
                assert.equal(compra.cantidad, 170);
                assert.equal(compra.cantidad_presentaciones, 1);
                assert.equal(compra.factor_base_snapshot, 170);
                assert.equal(compra.nombre_presentacion_snapshot, 'Bote Nescafé 170 g');
                assert.equal(compra.costo_promedio_resultante, 0.264706);
                assert.deepEqual([compra.stock_antes, compra.cpp_antes], [0, 0]);
                const kardexCompra = (await inventario.obtenerKardexDetallado({ insumoId: cafe })).kardexInsumos[0];
                assert.equal(kardexCompra.nombre_presentacion_snapshot, 'Bote Nescafé 170 g');
                assert.equal(kardexCompra.cantidad_presentaciones, 1);

                const receta = (await catalogo.crearProductoConInsumos({
                    nombre: 'Taza de café soluble', precio: 8, tipoComposicion: 'receta',
                    insumosReceta: [{ insumoId: cafe, cantidad: 2, unidadReceta: 'gramos' }]
                })).id;
                const estacion = await cajas.crearCajaFisica('Caja café por bote', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                await ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId: receta, cantidad: 1 }], metodoPago: 'qr' });
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [cafe])).stock_actual, 168);
                await cajas.cerrarCaja(caja, 0, admin, 0, 'Conciliación de prueba');

                const presentacionId = (await getQuery('SELECT id FROM presentaciones_stock WHERE insumo_id = $1', [cafe])).id;
                await inventario.registrarCompraInsumo(cafe, null, 45, 'Reposición', null, {}, null, { presentacionId, cantidadPresentaciones: 1 });
                const merma = await inventario.registrarMermaInsumo(cafe, null, 'Bote derramado', admin, { presentacionId, cantidadPresentaciones: 1 });
                assert.equal(merma.stockRestante, 168);
                assert.equal((await getQuery("SELECT cantidad_presentaciones, factor_base_snapshot FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'merma' ORDER BY id DESC LIMIT 1", [cafe])).factor_base_snapshot, 170);

                await inventario.registrarCompraInsumo(cafe, null, 45, 'Contenido real', null, {}, null, { presentacionId, cantidadPresentaciones: 1, cantidadBaseReal: 160 });
                assert.deepEqual(await getQuery("SELECT cantidad, factor_base_snapshot FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'compra' ORDER BY id DESC LIMIT 1", [cafe]), { cantidad: 160, factor_base_snapshot: 160 });
                const otro = await inventario.crearInsumo('Otro café', 'gramos', 0, 0);
                await assert.rejects(inventario.registrarCompraInsumo(otro, null, 45, 'Compra', null, {}, null, { presentacionId, cantidadPresentaciones: 1 }), /no pertenece al insumo/);
                await assert.rejects(inventario.registrarCompraInsumo(cafe, null, 45, 'Compra', null, {}, null, { presentacionId, cantidadPresentaciones: 0.5 }), /número entero/);
                assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
            });

            await t.test('conteo físico registra envases cerrados y sueltos sin cambiar CPP', async () => {
                const cafe = await inventario.crearInsumo('Café para conteo', 'gramos', 500, 0.25);
                await inventario.registrarCompraInsumo(cafe, null, 45, 'Compra', null, {}, null, {
                    cantidadPresentaciones: 1, nuevaPresentacion: { nombre: 'Bote 170 g', cantidadBase: 170 }
                });
                const presentacionId = (await getQuery('SELECT id FROM presentaciones_stock WHERE insumo_id = $1', [cafe])).id;
                const cpp = (await getQuery('SELECT costo_por_unidad FROM insumos WHERE id = $1', [cafe])).costo_por_unidad;

                const baja = await inventario.ajustarStockPorConteo(cafe, {
                    presentacionId, envasesCerrados: 2, sueltosBase: 35, motivo: 'Conteo físico de cierre'
                }, admin);
                assert.deepEqual([baja.stockAnterior, baja.conteoBase, baja.diferencia], [670, 375, -295]);
                const movimiento = await getQuery(
                    `SELECT tipo, cantidad, stock_resultante, usuario_id, presentacion_id,
                            conteo_envases_cerrados, conteo_sueltos_base, conteo_factor_base_snapshot,
                            nombre_presentacion_snapshot
                     FROM movimientos_insumos WHERE insumo_id = $1 ORDER BY id DESC LIMIT 1`, [cafe]
                );
                assert.deepEqual(movimiento, {
                    tipo: 'ajuste', cantidad: -295, stock_resultante: 375, usuario_id: admin,
                    presentacion_id: presentacionId, conteo_envases_cerrados: 2,
                    conteo_sueltos_base: 35, conteo_factor_base_snapshot: 170,
                    nombre_presentacion_snapshot: 'Bote 170 g'
                });
                assert.equal((await getQuery('SELECT costo_por_unidad FROM insumos WHERE id = $1', [cafe])).costo_por_unidad, cpp);
                const sinCambio = await inventario.ajustarStockPorConteo(cafe, {
                    presentacionId, envasesCerrados: 2, sueltosBase: 35, motivo: 'Segundo conteo igual'
                }, admin);
                assert.equal(sinCambio.sinCambio, true);
                assert.equal(Number((await getQuery("SELECT COUNT(*) AS n FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'ajuste'", [cafe])).n), 1);
                const alta = await inventario.ajustarStockPorConteo(cafe, { sueltosBase: 400, motivo: 'Reconteo corregido' }, admin);
                assert.equal(alta.diferencia, 25);
                const cero = await inventario.ajustarStockPorConteo(cafe, { sueltosBase: 0, motivo: 'Almacén vacío' }, admin);
                assert.equal(cero.diferencia, -400);
                const otro = await inventario.crearInsumo('Otro insumo de conteo', 'gramos');
                await assert.rejects(inventario.ajustarStockPorConteo(otro, {
                    presentacionId, envasesCerrados: 1, sueltosBase: 0, motivo: 'Conteo ajeno'
                }, admin), /no pertenece al insumo/);
                await assert.rejects(inventario.ajustarStockPorConteo(cafe, {
                    presentacionId, envasesCerrados: 0.5, sueltosBase: 0, motivo: 'Medio bote'
                }, admin), /número entero/);
                await assert.rejects(inventario.ajustarStockPorConteo(cafe, {
                    sueltosBase: 0, motivo: ''
                }, admin), /motivo/);
                assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
            });

            await t.test('corrige compras mal digitadas reconstruyendo el CPP y conservando ventas anteriores', async () => {
                const cafe = await inventario.crearInsumo('CPP corregible', 'gramos', 100, 0.25);
                await inventario.registrarCompraInsumo(cafe, 170, 4500, 'Digitación errónea');
                const original = (await getQuery("SELECT id FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'compra' ORDER BY id DESC LIMIT 1", [cafe])).id;
                const primera = await inventario.corregirCompraInsumo({ insumoId: cafe, compraId: original, cantidadNueva: 170, costoNuevo: 45, motivo: 'Precio digitado con cero extra', usuarioId: admin });
                assert.equal(primera.cppFinal, 0.259259);
                const reemplazoId = primera.compraReemplazoId;
                const cajaFisica = await cajas.crearCajaFisica('Caja corrección CPP', admin);
                const caja = await cajas.abrirCaja(admin, 0, cajaFisica);
                const producto = (await catalogo.crearProductoConInsumos({ nombre: 'Uso de café', precio: 2, tipoComposicion: 'receta', insumosReceta: [{ insumoId: cafe, cantidad: 20, unidadReceta: 'gramos' }] })).id;
                await ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId: producto, cantidad: 1 }], metodoPago: 'qr' });
                await cajas.cerrarCaja(caja, 0, admin, 0, 'Conciliación de prueba');
                const costoVenta = Number((await getQuery('SELECT costo_unitario FROM detalle_movimientos WHERE producto_id = $1', [producto])).costo_unitario);
                assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [cafe])).stock_actual, 250);
                const segunda = await inventario.corregirCompraInsumo({ insumoId: cafe, compraId: reemplazoId, cantidadNueva: 170, costoNuevo: 50, motivo: 'Ajuste al precio real', usuarioId: admin });
                assert.equal(segunda.cppFinal, 0.277778);
                assert.equal(segunda.stockFinal, 250);
                assert.equal((await getQuery('SELECT costo_unitario FROM detalle_movimientos WHERE producto_id = $1', [producto])).costo_unitario, costoVenta);
                assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
                const filas = await allQuery("SELECT tipo, cantidad, stock_resultante, costo_promedio_resultante, movimiento_origen_id FROM movimientos_insumos WHERE insumo_id = $1 AND tipo IN ('compra', 'reverso_compra') ORDER BY id", [cafe]);
                assert.equal(filas.filter((fila) => fila.tipo === 'reverso_compra').length, 2);
                assert.equal(filas.at(-1).costo_promedio_resultante, 0.277778);
                await assert.rejects(inventario.corregirCompraInsumo({ insumoId: cafe, compraId: original, cantidadNueva: 170, costoNuevo: 55, motivo: 'Otra corrección' }), /ya fue corregida/);
            });

            await t.test('fecha inválida se rechaza al crear o editar y no bloquea una compra posterior', async () => {
                await assert.rejects(
                    inventario.crearInsumo('Fecha inválida nueva', 'unidades', 1, 1, 0, 1, '2090-13-01'),
                    /Fecha inválida/
                );
                const id = await inventario.crearInsumo('Fecha histórica inválida', 'unidades', 2, 1);
                await assert.rejects(inventario.actualizarInsumo(id, { fechaVencimiento: '2090-02-30' }), /Fecha inválida/);
                await runQuery('UPDATE insumos SET fecha_vencimiento = $1 WHERE id = $2', ['fecha rota', id]);
                await inventario.registrarCompraInsumo(id, 1, 2, 'Compra', null, {}, '2090-05-01');
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [id])).fecha_vencimiento, '2090-05-01');
                await runQuery('UPDATE insumos SET fecha_vencimiento = $1 WHERE id = $2', ['otra fecha rota', id]);
                await inventario.registrarCompraInsumo(id, 1, 2);
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [id])).fecha_vencimiento, null);
                await inventario.actualizarInsumo(id, { fechaVencimiento: '   ' });
                assert.equal((await getQuery('SELECT fecha_vencimiento FROM insumos WHERE id = $1', [id])).fecha_vencimiento, null);
                await assert.rejects(inventario.registrarCompraInsumo(id, 1, 2, 'Compra', null, {}, 'ayer'), /Formato de fecha inválido/);
            });

            await t.test('un combo de componentes libres se vende y anula sin consumos', async () => {
                const libre = (await catalogo.crearProductoConInsumos({ nombre: 'Servicio libre para combo', precio: 4, tipoComposicion: 'libre' })).id;
                const combo = await catalogo.crearProductoConInsumos({
                    nombre: 'Combo libre', precio: 7, tipoComposicion: 'combo',
                    componentesCombo: [{ productoId: libre, cantidad: 2 }],
                    limiteMaximoActivo: true, limiteUnidadesTotal: 2
                });
                assert.equal((await catalogo.obtenerProductos()).find((p) => p.id === combo.id).unidades_disponibles, 2);
                const comboSinLimite = await catalogo.crearProductoConInsumos({
                    nombre: 'Combo libre sin límite', precio: 7, tipoComposicion: 'combo',
                    componentesCombo: [{ productoId: libre, cantidad: 1 }]
                });
                assert.equal((await catalogo.obtenerProductos()).find((p) => p.id === comboSinLimite.id).unidades_disponibles, Infinity);
                await assert.rejects(catalogo.asignarIngredienteReceta(combo.id, 1, 1), /Solo se pueden asignar ingredientes/);
                const estacion = await cajas.crearCajaFisica('Caja combo libre', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                const venta = await ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId: combo.id, cantidad: 1 }], metodoPago: 'qr' });
                assert.equal(Number((await getQuery("SELECT COUNT(*) AS total FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'consumo_venta'", [venta.movimientoId])).total), 0);
                await ventas.anularMovimientoConPermiso(admin, venta.movimientoId, 'Devolución combo libre');
                assert.equal((await getQuery('SELECT estado FROM movimientos WHERE id = $1', [venta.movimientoId])).estado, 'anulado');
                assert.equal((await getQuery('SELECT limite_unidades_restante FROM productos WHERE id = $1', [combo.id])).limite_unidades_restante, 2);
                await cajas.cerrarCaja(caja, 0, admin, 0, 'Conciliación de prueba');
            });

            await t.test('el esquema rechaza productos directos y conserva anulaciones libres', async () => {
                const libre = (await catalogo.crearProductoConInsumos({ nombre: 'Servicio sin stock', precio: 5, tipoComposicion: 'libre' })).id;
                await assert.rejects(
                    runQuery("UPDATE productos SET tipo_inventario = 'directo' WHERE id = $1", [libre]),
                    /productos_tipo_inventario_ck|check constraint/i
                );
                const estacion = await cajas.crearCajaFisica('Caja modelo único', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                const venta = await ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId: libre, cantidad: 1 }], metodoPago: 'qr' });
                await ventas.anularMovimientoConPermiso(admin, venta.movimientoId, 'Servicio cancelado');
                assert.equal((await getQuery('SELECT estado FROM movimientos WHERE id = $1', [venta.movimientoId])).estado, 'anulado');
                await cajas.cerrarCaja(caja, 0, admin, 0, 'Conciliación de prueba');
            });

            await t.test('venta y anulación de reventa y combo restituyen solo insumos', async () => {
                const reventa = await catalogo.crearProductoConInsumos({
                    nombre: 'Agua para venta', precio: 8, tipoComposicion: 'unitario',
                    insumoNuevo: { nombre: 'Agua embotellada', unidadMedida: 'unidades', stockInicial: 4, costoPorUnidad: 2 }
                });
                const insumo = (await getQuery('SELECT insumo_id FROM recetas WHERE producto_id = $1', [reventa.id])).insumo_id;
                const combo = await catalogo.crearProductoConInsumos({
                    nombre: 'Dúo de agua', precio: 15, tipoComposicion: 'combo',
                    componentesCombo: [{ productoId: reventa.id, cantidad: 2 }],
                    limiteMaximoActivo: true, limiteUnidadesTotal: 2
                });
                const estacion = await cajas.crearCajaFisica('Caja reventa', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                const vender = (productoId) => ventas.registrarVentaCompleta({
                    cajaId: caja, usuarioId: admin, items: [{ productoId, cantidad: 1 }], metodoPago: 'qr'
                });
                for (const [productoId, cantidad] of [[reventa.id, 1], [combo.id, 2]]) {
                    const venta = await vender(productoId);
                    assert.deepEqual((await allQuery(
                        "SELECT insumo_id, cantidad FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'consumo_venta'", [venta.movimientoId]
                    )).map(({ insumo_id, cantidad: consumida }) => [insumo_id, consumida]), [[insumo, cantidad]]);
                    await ventas.anularMovimientoConPermiso(admin, venta.movimientoId, 'Devolución controlada');
                    assert.equal((await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [insumo])).stock_actual, 4);
                }
                assert.equal((await getQuery('SELECT limite_unidades_restante FROM productos WHERE id = $1', [combo.id])).limite_unidades_restante, 2);
                await cajas.cerrarCaja(caja, 0, admin, 0, 'Conciliación de prueba');
            });

            await t.test('CPP por gramo, merma, venta y corrección conservan la base real y el Kardex', async () => {
                const id = await inventario.crearInsumo('Harina por gramo', 'gramos');
                const primera = await inventario.registrarCompraInsumo(id, 1000, '7.50');
                assert.equal(primera.nuevoCostoUnitario, 0.007500);
                const segunda = await inventario.registrarCompraInsumo(id, null, '8.50', 'Segundo lote', null, {}, null, {
                    cantidadPresentaciones: 3, cantidadBaseReal: '1000.0000',
                    nuevaPresentacion: { nombre: 'Bolsa', cantidadBase: '333.3333' }
                });
                assert.deepEqual([segunda.nuevoStock, segunda.nuevoCostoUnitario], [2000, 0.008000]);

                const compras = () => allQuery(
                    `SELECT id, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante,
                            monto_total_compra, stock_antes, cpp_antes, presentacion_id, cantidad_presentaciones,
                            factor_base_snapshot, nombre_presentacion_snapshot, movimiento_origen_id
                     FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'compra' ORDER BY id`, [id]
                );
                const previas = await compras();
                const [lote, compra] = previas;
                assert.deepEqual(previas.map(m => [
                    m.cantidad, m.stock_resultante, m.costo_unitario, m.costo_promedio_resultante,
                    m.monto_total_compra, m.stock_antes, m.cpp_antes
                ]), [
                    [1000, 1000, 0.007500, 0.007500, 7.50, 0, 0],
                    [1000, 2000, 0.008500, 0.008000, 8.50, 1000, 0.007500]
                ]);
                assert.deepEqual([compra.cantidad_presentaciones, compra.factor_base_snapshot,
                    compra.nombre_presentacion_snapshot], [3, 333.3333, 'Bolsa']);
                const presentacionId = compra.presentacion_id;
                const merma = await inventario.registrarMermaInsumo(id, null, 'Derrame', admin, {
                    presentacionId, cantidadPresentaciones: 3, cantidadBaseReal: '0.6250'
                });
                assert.deepEqual([merma.cantidadBase, merma.stockRestante, merma.costoPerdida], [0.625, 1999.375, 0.01]);

                const producto = await catalogo.crearProductoConInsumos({
                    nombre: 'Porción de harina', precio: 4, tipoComposicion: 'receta',
                    insumosReceta: [{ insumoId: id, cantidad: 100, unidadReceta: 'gramos' }]
                });
                const estacion = await cajas.crearCajaFisica('Caja harina', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                await ventas.registrarVentaCompleta({
                    cajaId: caja, usuarioId: admin, items: [{ productoId: producto.id, cantidad: 1 }], metodoPago: 'qr'
                });
                await cajas.cerrarCaja(caja, 0, admin, 0, 'Conciliación de prueba');
                const detalle = () => getQuery('SELECT cantidad, costo_unitario FROM detalle_movimientos WHERE producto_id = $1', [producto.id]);
                assert.deepEqual(await detalle(), { cantidad: 1, costo_unitario: 0.80 });

                const correccion = {
                    insumoId: id, compraId: compra.id, cantidadNueva: '1000.0001', costoNuevo: '9.50',
                    motivo: 'Peso y precio reales', usuarioId: admin
                };
                await assert.rejects(inventario.corregirCompraInsumo({ ...correccion, compraId: lote.id }), /posterior/);
                const resultado = await inventario.corregirCompraInsumo(correccion);
                // El CPP usa 17 / 2000,0001. El saldo físico sí descuenta la merma y la venta.
                assert.deepEqual([resultado.stockFinal, resultado.cppFinal], [1899.3751, 0.008500]);
                assert.deepEqual(await detalle(), { cantidad: 1, costo_unitario: 0.80 });
                assert.deepEqual(await getQuery('SELECT stock_actual, costo_por_unidad FROM insumos WHERE id = $1', [id]),
                    { stock_actual: 1899.3751, costo_por_unidad: 0.008500 });
                const posteriores = await compras();
                assert.deepEqual(posteriores.slice(0, 2), previas);
                assert.deepEqual(posteriores[2], {
                    id: resultado.compraReemplazoId, cantidad: 1000.0001, stock_resultante: 2899.3751,
                    costo_unitario: 0.009500, costo_promedio_resultante: 0.008000, monto_total_compra: 9.50,
                    stock_antes: 1000, cpp_antes: 0.007500, presentacion_id: presentacionId,
                    cantidad_presentaciones: 3, factor_base_snapshot: 333.3334,
                    nombre_presentacion_snapshot: 'Bolsa', movimiento_origen_id: compra.id
                });

                const conteo = await inventario.ajustarStockPorConteo(id, {
                    presentacionId, envasesCerrados: 5, sueltosBase: '0.0001', motivo: 'Conteo final'
                }, admin);
                assert.deepEqual([conteo.conteoBase, conteo.diferencia], [1666.6666, -232.7085]);
                const { kardexInsumos } = await inventario.obtenerKardexDetallado({ insumoId: id });
                const [ajuste, reverso, reemplazo, venta, perdida] = kardexInsumos;
                assert.deepEqual([ajuste.tipo, ajuste.cantidad, ajuste.stock_resultante, ajuste.monto_total,
                    ajuste.conteo_envases_cerrados, ajuste.conteo_sueltos_base, ajuste.conteo_factor_base_snapshot],
                    ['ajuste', -232.7085, 1666.6666, -1.98, 5, 0.0001, 333.3333]);
                assert.deepEqual([reverso.tipo, reverso.movimiento_origen_id, reverso.cantidad, reverso.stock_resultante,
                    reverso.costo_unitario, reverso.costo_promedio_resultante, reverso.monto_total],
                    ['reverso_compra', resultado.compraReemplazoId, -1000, 1899.3751, 0.0095, 0.0085, -9.50]);
                assert.equal(reemplazo.id, resultado.compraReemplazoId);
                assert.deepEqual([venta.tipo, venta.cantidad, venta.stock_resultante], ['consumo_venta', 100, 1899.375]);
                assert.deepEqual([perdida.tipo, perdida.cantidad, perdida.stock_resultante, perdida.costo_unitario,
                    perdida.monto_total, perdida.cantidad_presentaciones, perdida.factor_base_snapshot],
                    ['merma', 0.625, 1999.375, 0.008, 0.01, 3, 0.2083]);
                const integridad = await inventario.verificarIntegridadKardexInsumos();
                const fila = integridad.detalles.find(d => d.insumoId === id);
                assert.deepEqual([fila.stockInsumo, fila.saldoCalculadoKardex, fila.ultimoStockResultante,
                    fila.diferencia, fila.cuadra], [1666.6666, 1666.6666, 1666.6666, 0, true]);
            });

            await t.test('saldo previo negativo se conserva en la compra y el reverso respeta el medio centavo', async () => {
                const id = await inventario.crearInsumo('Déficit de prueba', 'gramos');
                // Un desfase de una diezmilésima ya debe detectarse en la base temporal.
                await runQuery('UPDATE insumos SET stock_actual = -2.0001 WHERE id = $1', [id]);
                await runQuery(
                    `INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, stock_resultante, costo_unitario,
                        costo_promedio_resultante, monto_total_compra, motivo)
                     VALUES ($1, 'ajuste', -2, -2, 0, 0, 0, 'Déficit previo de prueba')`, [id]
                );
                const revision = await inventario.verificarIntegridadKardexInsumos();
                const descuadre = revision.descuadres.find(d => d.insumoId === id);
                assert.equal(descuadre.diferencia, -0.0001);
                await runQuery('UPDATE insumos SET stock_actual = -2 WHERE id = $1', [id]);
                const ingreso = await inventario.registrarCompraInsumo(id, 2, 6);
                assert.deepEqual([ingreso.nuevoStock, ingreso.nuevoCostoUnitario], [0, 3]);
                const compra = await getQuery("SELECT id, stock_antes, cpp_antes FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'compra'", [id]);
                assert.deepEqual([compra.stock_antes, compra.cpp_antes], [-2, 0]);
                const datos = { insumoId: id, compraId: compra.id, cantidadNueva: 4, costoNuevo: '0.01', motivo: 'Precio real' };
                await assert.rejects(inventario.corregirCompraInsumo({ ...datos, cantidadNueva: 1 }), /Stock insuficiente/);
                const corregida = await inventario.corregirCompraInsumo(datos);
                assert.deepEqual([corregida.stockFinal, corregida.cppFinal], [2, 0.0025]);
                const [reverso] = (await inventario.obtenerKardexDetallado({ insumoId: id })).kardexInsumos;
                assert.deepEqual([reverso.cantidad, reverso.monto_total, reverso.stock_resultante], [-2, -0.01, 2]);
                assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
            });

            await t.test('rechaza excesos de escala y conserva el CPP provisional cero del reemplazo', async () => {
                const id = await inventario.crearInsumo('Lote sin costo', 'gramos');
                await assert.rejects(inventario.registrarCompraInsumo(id, '1.00001', 1), /decimales/);
                await assert.rejects(inventario.registrarCompraInsumo(id, 1, '0.004'), /centavo/);
                await assert.rejects(inventario.registrarCompraInsumo(id, null, 1, 'Prueba', null, {}, null, {
                    cantidadPresentaciones: 2, cantidadBaseReal: '1.00000001',
                    nuevaPresentacion: { nombre: 'No guardar', cantidadBase: '0.5000' }
                }), /decimales/);
                assert.equal(await getQuery('SELECT id FROM presentaciones_stock WHERE insumo_id = $1', [id]), undefined);
                await inventario.registrarCompraInsumo(id, 20000, 0);
                const { id: compraId } = await getQuery("SELECT id FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'compra'", [id]);
                const datos = { insumoId: id, compraId, cantidadNueva: 20000, costoNuevo: 0.01, motivo: 'Costo confirmado' };
                await assert.rejects(inventario.corregirCompraInsumo({ ...datos, cantidadNueva: '1.00001' }), /decimales/);
                await assert.rejects(inventario.corregirCompraInsumo({ ...datos, costoNuevo: '1.001' }), /centavo/);
                await assert.rejects(inventario.registrarMermaInsumo(id, '20000.0001', 'Exceso'), /Stock insuficiente/);
                await assert.rejects(inventario.registrarMermaInsumo(id, '0.00001', 'Escala'), /decimales/);
                await assert.rejects(inventario.ajustarStockPorConteo(id, { sueltosBase: '1.00001', motivo: 'Escala' }), /decimales/);
                await inventario.corregirCompraInsumo(datos);
                const [reverso, reemplazo, original] = (await inventario.obtenerKardexDetallado({ insumoId: id })).kardexInsumos;
                assert.deepEqual([original.monto_total, reemplazo.costo_unitario, reemplazo.costo_promedio_resultante,
                    reverso.monto_total, reverso.costo_promedio_resultante], [0, 0.000001, 0, -0.01, 0.000001]);
                await inventario.actualizarInsumo(id, { stockActual: '0.6250', costoPorUnidad: '0.008000' }, admin);
                const [ajuste] = (await inventario.obtenerKardexDetallado({ insumoId: id })).kardexInsumos;
                // La calibración valora el saldo de 0,625 g, a diferencia del delta de un conteo.
                assert.deepEqual([ajuste.cantidad, ajuste.stock_resultante, ajuste.monto_total], [-19999.375, 0.625, 0.01]);
                assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
            });

            await t.test('Kardex filtra compras antes de paginar, distingue correcciones y respeta el día boliviano', async () => {
                const insumoId = await inventario.crearInsumo('Pulpa congelada', 'gramos');
                const { compraId } = await inventario.registrarCompraInsumo(insumoId, 200, 20, 'Pulpa', null,
                    { conFactura: true, fechaFactura: '2026-01-29', usuarioId: admin });
                await runQuery("UPDATE movimientos_insumos SET fecha_hora = '2026-02-01 03:59:59+00' WHERE id = $1", [compraId]);
                const { compraReemplazoId } = await inventario.corregirCompraInsumo({
                    insumoId, compraId, cantidadNueva: 200, costoNuevo: 22, motivo: 'Precio corregido', usuarioId: admin
                });
                await runQuery(`INSERT INTO movimientos_insumos
                    (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante, fecha_hora)
                    SELECT $1, 'merma', 1, 200 - n, 0.11, 0.11, '2026-02-01 04:00:00+00'
                    FROM generate_series(1, 150) AS n ORDER BY n`, [insumoId]);
                await runQuery('UPDATE insumos SET stock_actual = 50 WHERE id = $1', [insumoId]);

                const consultar = filtros => inventario.obtenerKardexDetallado({ insumoId, limite: 150, ...filtros });
                const primera = await consultar({});
                assert.equal(primera.hayMas, true);
                assert.equal(primera.kardexInsumos.length, 150);
                assert.ok(primera.kardexInsumos.every(m => m.tipo === 'merma'));
                const segunda = await consultar({ antesDeId: primera.kardexInsumos.at(-1).id });
                assert.equal(segunda.hayMas, false);
                assert.ok(segunda.kardexInsumos.every(m => m.tipo !== 'merma'));
                assert.ok(segunda.kardexInsumos.some(m => m.id === compraId));

                const originales = await consultar({ tipo: 'compra' });
                assert.deepEqual(originales.kardexInsumos.map(m => m.id), [compraId]);
                assert.equal(originales.kardexInsumos[0].fecha_factura, '2026-01-29');
                assert.equal(originales.kardexInsumos[0].fecha_hora, '2026-01-31 23:59:59');
                assert.deepEqual(await consultar({ tipo: 'compra', desde: '2026-01-31', hasta: '2026-01-31' }), originales);
                assert.equal((await consultar({ tipo: 'compra', desde: '2026-02-01' })).kardexInsumos.length, 0);
                assert.equal((await consultar({ tipo: 'merma', hasta: '2026-01-31' })).kardexInsumos.length, 0);
                assert.deepEqual((await consultar({ tipo: 'reemplazo_compra' })).kardexInsumos.map(m => m.id), [compraReemplazoId]);
                await assert.rejects(consultar({ tipo: 'otro' }), /Tipo de movimiento inválido/);
                await assert.rejects(consultar({ desde: '2026-02-01', hasta: '2026-01-31' }), /intervalo de fechas/);
            });

            await t.test('ticket libre se anula; receta sin consumo se rechaza; directo no es un tipo válido', async () => {
                const estacion = await cajas.crearCajaFisica('Caja controles', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                const libre = (await catalogo.crearProductoConInsumos({ nombre: 'Servicio', precio: 5, tipoComposicion: 'libre' })).id;
                const vender = (productoId) => ventas.registrarVentaCompleta({
                    cajaId: caja, usuarioId: admin, items: [{ productoId, cantidad: 1 }], metodoPago: 'qr'
                });
                const libreVenta = await vender(libre);
                await ventas.anularMovimientoConPermiso(admin, libreVenta.movimientoId, 'Servicio cancelado');
                const insumo = await inventario.crearInsumo('Base control', 'unidades', 2, 1);
                const receta = (await catalogo.crearProductoConInsumos({
                    nombre: 'Receta control', precio: 5, tipoComposicion: 'unitario', insumoUnitarioId: insumo
                })).id;
                const recetaVenta = await vender(receta);
                await runQuery("DELETE FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'consumo_venta'", [recetaVenta.movimientoId]);
                await assert.rejects(ventas.anularMovimientoConPermiso(admin, recetaVenta.movimientoId, 'Faltan consumos'), /faltan movimientos de consumo/);
                await assert.rejects(
                    runQuery("INSERT INTO productos (nombre, precio, costo, tipo_inventario) VALUES ('Directo legado', 5, 1, 'directo') RETURNING id"),
                    /productos_tipo_inventario_ck|check constraint/i
                );
            });
        });
    })
);
