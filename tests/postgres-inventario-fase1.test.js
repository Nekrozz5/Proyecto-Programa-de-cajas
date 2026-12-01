const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('./postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery, runQuery } = require('../server/repositories/db');
const inventario = require('../server/repositories/inventario.repo');
const catalogo = require('../server/repositories/catalogo.repo');
const cajas = require('../server/repositories/cajas.repo');
const ventas = require('../server/repositories/ventas.repo');

test('Inventario: cuatro regresiones de stock y recetas', { timeout: 60_000 }, (t) =>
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

            await t.test('compra directa rechaza otras modalidades sin convertirlas', async () => {
                const libre = (await catalogo.crearProductoConInsumos({ nombre: 'Servicio libre', precio: 5, tipoComposicion: 'libre' })).id;
                await assert.rejects(inventario.registrarCompraProductoDirecto(libre, 2, 10), /solo se puede registrar una compra de stock directo/i);
                assert.equal((await getQuery('SELECT tipo_inventario FROM productos WHERE id = $1', [libre])).tipo_inventario, 'libre');
                for (const tipo of ['receta', 'combo']) {
                    const id = (await runQuery('INSERT INTO productos (nombre, precio, costo, tipo_inventario) VALUES ($1, 5, 0, $2) RETURNING id', [`Producto ${tipo}`, tipo])).lastID;
                    await assert.rejects(inventario.registrarCompraProductoDirecto(id, 2, 10), /solo se puede registrar una compra de stock directo/i);
                    assert.equal((await getQuery('SELECT tipo_inventario FROM productos WHERE id = $1', [id])).tipo_inventario, tipo);
                }
            });

            await t.test('baja de producto directo con stock se rechaza', async () => {
                const id = await catalogo.crearProducto('Artículo con stock', 8, 2, '', 3);
                await assert.rejects(catalogo.eliminarProducto(id, admin), /aún tiene 3 unidades en stock\. Registra una merma o ajuste primero/);
                assert.equal((await getQuery('SELECT activo FROM productos WHERE id = $1', [id])).activo, 1);
            });

            await t.test('venta rechaza receta vacía directa y como componente de combo', async () => {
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
            });
        });
    })
);
