const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { VERSION_VIGENTE, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const ventas = require('../../server/repositories/ventas.repo');
const inventario = require('../../server/repositories/inventario.repo');
const reportes = require('../../server/repositories/reportes.repo');

test('la confirmación fiscal es única, auditada y posterior a la solicitud en cada negocio', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async () => {
    await conBasesPostgres(['a', 'b'], async (pools) => {
        for (const [slug, pool] of Object.entries(pools)) {
            assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
            await verificarHistorial(pool);
            const tenantId = randomUUID();
            await pool.query(`INSERT INTO configuracion_negocio (id, regimen_tributario, emite_factura)
                VALUES (1, 'regimen_general', 1)`);
            const { rows: [usuario] } = await pool.query(`INSERT INTO usuarios
                (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
                VALUES ($1, 'Fiscal', 'fiscal', 'hash', 'admin') RETURNING id`, [tenantId]);
            const { rows: [estacion] } = await pool.query(`INSERT INTO cajas_fisicas (nombre)
                VALUES ('Principal') RETURNING id`);
            const { rows: [caja] } = await pool.query(`INSERT INTO cajas
                (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, $2, 0) RETURNING id`, [usuario.id, estacion.id]);
            const { rows: [producto] } = await pool.query(`INSERT INTO productos
                (nombre, precio, costo, tipo_inventario) VALUES ('Servicio', 10, 0, 'libre') RETURNING id`);

            await ejecutarConContextoTenant(contextoOperativo(pool, slug, tenantId), async () => {
                const vender = (opcionesExtra) => ventas.registrarVentaCompleta({
                    cajaId: caja.id, usuarioId: usuario.id, items: [{ productoId: producto.id, cantidad: 1 }],
                    metodoPago: 'efectivo', montoRecibido: 10, opcionesExtra: {
                        tipoComprobante: 'factura', clienteTipoDocumento: 'CI', clienteNitCi: '1234567',
                        ...opcionesExtra
                    }
                });
                const primera = await vender({ nroFactura: 'número provisional' });
                const pendiente = (await pool.query(`SELECT fiscal_ambito, nro_factura, cuf_autorizacion
                    FROM movimientos WHERE id = $1`, [primera.movimientoId])).rows[0];
                assert.equal(pendiente.fiscal_ambito, null);
                assert.equal(pendiente.nro_factura, null);
                assert.equal(pendiente.cuf_autorizacion, '');
                const { rows: [solicitud] } = await pool.query(
                    'SELECT estado FROM solicitudes_fiscales WHERE movimiento_id = $1', [primera.movimientoId]
                );
                assert.equal(solicitud.estado, 'pendiente');
                const antes = await reportes.obtenerEstadisticasCaja(caja.id);
                assert.equal(antes.ventasFacturadas, 0);
                assert.equal(antes.ventasFacturaPendiente, 10);
                assert.equal((await ventas.confirmarFacturaEmitida(primera.movimientoId, {
                    fiscalAmbito: 'emisor/sucursal/punto', nroFactura: '100', cufAutorizacion: 'CUF-100'
                }, usuario.id)).nro_factura, '100');
                const despues = await reportes.obtenerEstadisticasCaja(caja.id);
                assert.equal(despues.ventasFacturadas, 10);
                assert.equal(despues.ventasFacturaPendiente, 0);
                await assert.rejects(ventas.confirmarFacturaEmitida(primera.movimientoId, {
                    fiscalAmbito: 'emisor/sucursal/punto', nroFactura: '101', cufAutorizacion: 'CUF-101'
                }, usuario.id), /no está pendiente/);
                await assert.rejects(pool.query('UPDATE movimientos SET monto = 11 WHERE id = $1', [primera.movimientoId]),
                    /anulación auditada o confirmación fiscal/);

                const segunda = await vender({});
                await assert.rejects(ventas.confirmarFacturaEmitida(segunda.movimientoId, {
                    fiscalAmbito: 'otro/emisor', nroFactura: '200', cufAutorizacion: 'CUF-100'
                }, usuario.id), { code: '23505' });
                await ventas.anularMovimientoConPermiso(usuario.id, primera.movimientoId, 'Corrección de prueba');
                await assert.rejects(ventas.confirmarFacturaEmitida(segunda.movimientoId, {
                    fiscalAmbito: 'emisor/sucursal/punto', nroFactura: '100', cufAutorizacion: 'CUF-200'
                }, usuario.id), { code: '23505' });

                const excepcion = await vender({
                    clienteTipoDocumento: 'EXCEPCION', clienteNitCi: 'CODIGO-INDIVIDUAL',
                    clienteExcepcionIdentificacion: 'Comprador sin documento'
                });
                const { rows: [comprador] } = await pool.query(`SELECT cliente_tipo_documento,
                    cliente_nit_ci, cliente_excepcion_identificacion FROM movimientos WHERE id = $1`,
                [excepcion.movimientoId]);
                assert.deepEqual(comprador, {
                    cliente_tipo_documento: 'EXCEPCION', cliente_nit_ci: 'CODIGO-INDIVIDUAL',
                    cliente_excepcion_identificacion: 'Comprador sin documento'
                });
                await assert.rejects(vender({
                    clienteTipoDocumento: 'EXCEPCION', clienteNitCi: '0', clienteExcepcionIdentificacion: ''
                }), /código individualizador y motivo/);

                const insumo = await inventario.crearInsumo('Material', 'unidades', 0, 0);
                await inventario.registrarCompraInsumo(insumo, 2, 20, 'Compra', 'Proveedor real', {
                    conFactura: true, proveedorNombre: 'Proveedor real', proveedorNit: '987654',
                    nroFacturaCompra: 'F-7', fechaFactura: '2026-12-01', nroAutorizacionCuf: 'CUF-F-7'
                });
                const { rows: [compra] } = await pool.query(`SELECT proveedor_id, proveedor_nombre,
                    proveedor_nit, fecha_factura, datos_fiscales_pendientes FROM movimientos_insumos
                    WHERE insumo_id = $1 AND tipo = 'compra'`, [insumo]);
                assert.ok(compra.proveedor_id);
                assert.equal(compra.proveedor_nombre, 'Proveedor real');
                assert.equal(compra.proveedor_nit, '987654');
                assert.equal(compra.fecha_factura.toISOString().slice(0, 10), '2026-12-01');
                assert.equal(compra.datos_fiscales_pendientes, false);
            });

            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                await client.query("SELECT set_config('app.actor_id', $1, true)", [String(usuario.id)]);
                await client.query("UPDATE configuracion_negocio SET nombre_negocio = 'Nuevo nombre' WHERE id = 1");
                await client.query('COMMIT');
            } catch (error) {
                await client.query('ROLLBACK');
                throw error;
            } finally {
                client.release();
            }
            const { rows: eventos } = await pool.query(`SELECT evento, antes, despues, actor_id
                FROM eventos_auditoria WHERE evento IN ('confirmacion_fiscal', 'cambio_configuracion') ORDER BY id`);
            assert.deepEqual(eventos.map(({ evento }) => evento), ['confirmacion_fiscal', 'cambio_configuracion']);
            assert.equal(eventos[0].antes.fiscal_ambito, null);
            assert.equal(eventos[0].despues.cuf_autorizacion, 'CUF-100');
            assert.equal(eventos[0].actor_id, usuario.id);
            assert.equal(eventos[1].antes.nombre_negocio, 'Mi Negocio');
            assert.equal(eventos[1].despues.nombre_negocio, 'Nuevo nombre');
            assert.equal(eventos[1].actor_id, usuario.id);
        }
    });
});
