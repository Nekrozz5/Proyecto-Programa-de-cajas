const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('./postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery, allQuery, runQuery } = require('../server/repositories/db');
const inventario = require('../server/repositories/inventario.repo');
const catalogo = require('../server/repositories/catalogo.repo');
const cajas = require('../server/repositories/cajas.repo');
const ventas = require('../server/repositories/ventas.repo');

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
                }), /producto directo obsoleto/i);
                const reventa = await catalogo.crearProductoConInsumos({
                    nombre: 'Agua', precio: 8, tipoComposicion: 'unitario',
                    insumoNuevo: { nombre: 'Agua física', unidadMedida: 'unidades', stockInicial: 3, costoPorUnidad: 2, stockSeguridad: 1, usuarioId: admin }
                });
                const receta = await getQuery('SELECT insumo_id, cantidad_requerida FROM recetas WHERE producto_id = $1', [reventa.id]);
                assert.equal(receta.cantidad_requerida, 1);
                assert.deepEqual(await getQuery('SELECT stock_antes, cpp_antes FROM movimientos_insumos WHERE insumo_id = $1', [receta.insumo_id]), { stock_antes: 0, cpp_antes: 0 });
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
                await cajas.cerrarCaja(caja, 0, admin, 0);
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
                await assert.rejects(catalogo.asignarIngredienteReceta(combo.id, 1, 1), /Solo se pueden asignar ingredientes/);
                const estacion = await cajas.crearCajaFisica('Caja combo libre', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                const venta = await ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId: combo.id, cantidad: 1 }], metodoPago: 'qr' });
                assert.equal(Number((await getQuery("SELECT COUNT(*) AS total FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'consumo_venta'", [venta.movimientoId])).total), 0);
                await ventas.anularMovimientoConPermiso(admin, venta.movimientoId, 'Devolución combo libre');
                assert.equal((await getQuery('SELECT estado FROM movimientos WHERE id = $1', [venta.movimientoId])).estado, 'anulado');
                assert.equal((await getQuery('SELECT limite_unidades_restante FROM productos WHERE id = $1', [combo.id])).limite_unidades_restante, 2);
                await cajas.cerrarCaja(caja, 0, admin, 0);
            });

            await t.test('ticket legado directo se rechaza sin escribir anulación', async () => {
                const libre = (await catalogo.crearProductoConInsumos({ nombre: 'Libre luego directo', precio: 5, tipoComposicion: 'libre' })).id;
                const estacion = await cajas.crearCajaFisica('Caja directo legado', admin);
                const caja = await cajas.abrirCaja(admin, 0, estacion);
                const venta = await ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId: libre, cantidad: 1 }], metodoPago: 'qr' });
                await runQuery("UPDATE productos SET tipo_inventario = 'directo' WHERE id = $1", [libre]);
                await assert.rejects(
                    ventas.anularMovimientoConPermiso(admin, venta.movimientoId, 'Anulación legada'),
                    /No se puede anular automáticamente: el ticket incluye un producto directo obsoleto\./
                );
                assert.equal((await getQuery('SELECT estado FROM movimientos WHERE id = $1', [venta.movimientoId])).estado, 'completado');
                const componente = (await catalogo.crearProductoConInsumos({ nombre: 'Componente libre luego directo', precio: 3, tipoComposicion: 'libre' })).id;
                const combo = (await catalogo.crearProductoConInsumos({
                    nombre: 'Combo luego directo', precio: 5, tipoComposicion: 'combo',
                    componentesCombo: [{ productoId: componente, cantidad: 1 }]
                })).id;
                const ventaCombo = await ventas.registrarVentaCompleta({ cajaId: caja, usuarioId: admin, items: [{ productoId: combo, cantidad: 1 }], metodoPago: 'qr' });
                await runQuery("UPDATE productos SET tipo_inventario = 'directo' WHERE id = $1", [componente]);
                await assert.rejects(catalogo.asignarIngredienteReceta(componente, 1, 1), /Solo se pueden asignar ingredientes/);
                await assert.rejects(
                    ventas.anularMovimientoConPermiso(admin, ventaCombo.movimientoId, 'Anulación combo legado'),
                    /No se puede anular automáticamente: el ticket incluye un producto directo obsoleto\./
                );
                assert.equal((await getQuery('SELECT estado FROM movimientos WHERE id = $1', [ventaCombo.movimientoId])).estado, 'completado');
                await cajas.cerrarCaja(caja, 0, admin, 10);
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
                await cajas.cerrarCaja(caja, 0, admin, 0);
            });

            await t.test('ticket libre se anula; receta sin consumo se rechaza; directo legado se rechaza', async () => {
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
                const directo = (await runQuery(
                    "INSERT INTO productos (nombre, precio, costo, tipo_inventario, stock) VALUES ('Directo legado', 5, 1, 'directo', 2) RETURNING id"
                )).lastID;
                await assert.rejects(vender(directo), /producto directo obsoleto: debe recrearse como reventa/);
            });
        });
    })
);
