const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, simularPeticionAccion, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant, getQuery, runQuery } = require('../../server/repositories/db');
const cajas = require('../../server/repositories/cajas.repo');
const ventas = require('../../server/repositories/ventas.repo');
const catalogo = require('../../server/repositories/catalogo.repo');
const inventario = require('../../server/repositories/inventario.repo');
const { obtenerTicketVentaAction } = require('../../server/actions/tickets.actions.js');

async function prepararNegocio(pool, slug, base, precio) {
    const { tenant_id: tenantId } = await crearTenant({ nombre: slug, slug, databaseName: base });
    await ejecutarMigracionesEnPool(pool);
    const ejecutar = fn => ejecutarConContextoTenant(contextoOperativo(pool, slug, tenantId), fn);
    return ejecutar(async () => {
        const usuarios = {};
        for (const rol of ['admin', 'propietario', 'developer', 'user', 'otro']) {
            const { lastID } = await runQuery(`
                INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
                VALUES ($1, $2, $2, $3, $4) RETURNING id
            `, [tenantId, rol, randomUUID(), rol === 'otro' ? 'user' : rol]);
            usuarios[rol] = lastID;
        }
        const { lastID: deviceId } = await runQuery(`
            INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
            VALUES ($1, 'Terminal', $2, 'activo', $3) RETURNING id
        `, [tenantId, randomUUID(), usuarios.admin]);
        const tokens = {};
        for (const [nombre, id] of Object.entries(usuarios)) {
            tokens[nombre] = await crearTokenSesion({
                id, tenantId, nombre, deviceId, rol: nombre === 'otro' ? 'user' : nombre
            });
        }
        await runQuery(`INSERT INTO configuracion_negocio (id, regimen_tributario, emite_factura)
                        VALUES (1, 'regimen_general', 1)`);
        const estacion = await cajas.crearCajaFisica('Principal', usuarios.admin);
        const cajaId = await cajas.abrirCaja(usuarios.user, 0, estacion);
        const insumoId = await inventario.crearInsumo('Base', 'unidades', 20, 3);
        const { id: productoId } = await catalogo.crearProductoConInsumos({
            nombre: 'Nombre inicial', precio, tipoComposicion: 'receta', insumosReceta: [{ insumoId, cantidad: 1 }]
        });
        const grupos = [];
        const modificadores = [];
        for (const [nombre, precioAdicional] of [['Extra', 0.04], ['Sin azúcar', 0]]) {
            const grupo = await catalogo.crearGrupoModificadores({
                nombre, opciones: [{ nombre, precioAdicional }]
            }, usuarios.admin);
            grupos.push(grupo);
            modificadores.push((await getQuery('SELECT id FROM modificadores_opciones WHERE grupo_id = $1', [grupo])).id);
        }
        await catalogo.asignarModificadoresAProducto(productoId, grupos, usuarios.admin);
        const cobrar = (opciones = {}) => ventas.registrarVentaCompleta({
            cajaId, usuarioId: usuarios.user, metodoPago: 'efectivo', items: [{ productoId, cantidad: 1 }],
            ...opciones
        });
        const { movimientoId } = await cobrar({
            items: [{ productoId, cantidad: 0.5 }, { productoId, cantidad: 0.5, modificadores }],
            metodoPago: 'mixto', descuentoTotal: 2.50, montoEfectivo: 13.40, montoQr: slug === 'uno' ? 20 : 30,
            montoRecibido: 20, tipoComprobante: 'factura', clienteTipoDocumento: 'CI', clienteNitCi: '1234567',
            referenciaQr: 'Privada', claveVenta: randomUUID(), motivoDescuento: 'Interno',
            canalVenta: 'mototaxi', datosEntrega: { cliente: 'Cliente', telefono: 'Privado' },
            referenciaExterna: 'Externa'
        });
        return { pool, ejecutar, usuarios, tokens, deviceId, estacion, cajaId, productoId, cobrar, movimientoId };
    });
}

// Comparar filas ordenadas conserva también recuentos y saldos por movimiento e insumo.
async function estado({ pool }) {
    const consultas = [
        'SELECT id, estado, monto, monto_efectivo, monto_qr FROM movimientos ORDER BY id',
        'SELECT id, movimiento_id, subtotal FROM detalle_movimientos ORDER BY id',
        'SELECT id, movimiento_id, metodo_pago, monto FROM movimientos_pagos ORDER BY id',
        'SELECT id, stock_actual FROM insumos ORDER BY id',
        'SELECT id, movimiento_id, cantidad, stock_resultante FROM movimientos_insumos ORDER BY id',
        'SELECT id, movimiento_id, estado, monto_proveedor, ultimo_intento FROM solicitudes_fiscales ORDER BY id',
        'SELECT id FROM intentos_fiscales ORDER BY id'
    ];
    return Promise.all(consultas.map(async sql => (await pool.query(sql)).rows));
}

async function sinCambios(negocios, consultar) {
    const antes = await Promise.all(negocios.map(estado));
    await consultar();
    assert.deepEqual(await Promise.all(negocios.map(estado)), antes);
}

test('Tickets internos · lectura autorizada en dos negocios', { timeout: 60_000 }, async t => {
    const solicitar = simularPeticionAccion(t, 'uno');
    function leer(sesion, id, ejemplar, slug = 'uno') {
        solicitar(slug, sesion);
        return obtenerTicketVentaAction(id, ejemplar);
    }
    async function denegado(sesion, id, status = 404, ejemplar, slug = 'uno') {
        assert.deepEqual(await leer(sesion, id, ejemplar, slug), {
            ok: false, success: false, data: null, error: 'Comprobante no disponible.', status
        });
    }
    const secretoAnterior = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = randomUUID();
    t.after(() => {
        if (secretoAnterior === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = secretoAnterior;
    });

    await conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url });
        await ejecutarMigracionesControl();
        const a = await prepararNegocio(pools.uno, 'uno', plan.uno.base, 35.87);
        const b = await prepararNegocio(pools.dos, 'dos', plan.dos.base, 45.87);
        const { tokens, movimientoId, usuarios, cajaId, productoId } = a;
        assert.equal(movimientoId, b.movimientoId);
        assert.equal(usuarios.user, b.usuarios.user);

        await t.test('VENTA-002 · dos líneas, dos opciones, dos pagos y una solicitud por venta', async () => {
            const { rows: [venta] } = await a.pool.query(`
                SELECT m.fecha_hora, m.nro_recibo_interno FROM movimientos m
                JOIN solicitudes_fiscales s ON s.movimiento_id = m.id WHERE m.id = $1
            `, [movimientoId]);
            const esperado = {
                movimientoId, ejemplar: 'original', nroReciboInterno: venta.nro_recibo_interno,
                cajaId, cajaFisicaId: a.estacion, operadorId: usuarios.user,
                fechaHora: venta.fecha_hora.toISOString(), origenOffline: false, sincronizadoEn: null,
                canalVenta: 'mototaxi', subtotalBruto: 35.90, descuentoTotal: 2.50, montoTotal: 33.40,
                metodoPago: 'mixto', montoEfectivo: 13.40, montoQr: 20, recibido: 20, cambio: 6.60,
                items: [
                    { detalleId: '1', productoId, cantidad: 0.5, precioUnitario: 35.87, subtotal: 17.94, modificadores: [] },
                    { detalleId: '2', productoId, cantidad: 0.5, precioUnitario: 35.91, subtotal: 17.96,
                        modificadores: [{ nombre: 'Extra', precioAdicional: 0.04 }, { nombre: 'Sin azúcar', precioAdicional: 0 }] }
                ]
            };
            await sinCambios([a, b], async () => {
                assert.deepEqual((await leer(tokens.user, movimientoId, 'original')).data, esperado);
                assert.equal((await leer(b.tokens.user, movimientoId, undefined, 'dos')).data.montoTotal, 43.40);
            });
            await a.pool.query("UPDATE productos SET nombre = 'Renombrado', precio = 99 WHERE id = $1", [productoId]);
            await a.pool.query("UPDATE modificadores_opciones SET nombre = 'Nueva opción' WHERE id = 1");
            await sinCambios([a, b], async () => {
                const copia = await leer(tokens.user, Number(movimientoId));
                assert.deepEqual(copia.data, { ...esperado, ejemplar: 'copia' });
                assert.deepEqual(await leer(tokens.user, movimientoId), copia);
                assert.deepEqual(await leer(tokens.admin, movimientoId), copia);
                assert.deepEqual(await leer(tokens.propietario, movimientoId), copia);
                await denegado(tokens.admin, movimientoId, 404, 'original');
            });
        });

        await t.test('AUTH-004 · identidad, titularidad, caja, tipo de movimiento e identificadores', async () => {
            const ids = await a.ejecutar(async () => {
                const otra = await cajas.abrirCaja(usuarios.otro, 0, await cajas.crearCajaFisica('Otra', usuarios.admin));
                return [
                    (await a.cobrar({ cajaId: otra, usuarioId: usuarios.otro })).movimientoId,
                    (await a.cobrar({ usuarioId: usuarios.admin })).movimientoId,
                    await ventas.registrarEgreso(cajaId, 1, 'Gasto', 'efectivo', usuarios.user),
                    await ventas.registrarIngresoEfectivo(cajaId, 1, 'Cambio', usuarios.user)
                ];
            });
            await sinCambios([a, b], async () => {
                await denegado(null, movimientoId, 401);
                await denegado(tokens.developer, movimientoId, 403);
                await denegado(tokens.otro, movimientoId);
                await denegado(b.tokens.admin, ids[0], 404, undefined, 'dos');
                assert.notEqual((await leer(tokens.otro, ids[0])).data.cajaId, cajaId);
                assert.equal((await leer(tokens.admin, ids[1], 'original')).data.operadorId, usuarios.admin);
                for (const id of [...ids, null, undefined, false, true, 0, -1, 1.1, 2 ** 53, '1.0', ' 1', '1e0',
                    'offline-12345678', [movimientoId], { movimientoId, rol: 'admin' }, 999999]) {
                    await denegado(tokens.user, id);
                }
                await denegado(tokens.user, movimientoId, 404, 'otro');
                for (const id of ids.slice(2)) await denegado(tokens.admin, id);
            });
        });

        await t.test('VENTA-001 · efectivo con cambio cero', async () => {
            const efectivo = await b.ejecutar(() => b.cobrar());
            await sinCambios([b], async () => {
                assert.partialDeepStrictEqual((await leer(b.tokens.user, efectivo.movimientoId, undefined, 'dos')).data, {
                    descuentoTotal: 0, montoEfectivo: 45.87, montoQr: 0, recibido: 45.87, cambio: 0
                });
            });
        });

        await t.test('Histórico · QR anterior al retiro del modo local, solo como copia', async () => {
            const fecha = '2026-01-01T16:00:00.000Z';
            const qr = await b.ejecutar(async () => {
                const { lastID } = await runQuery(`
                    INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, monto, metodo_pago,
                        monto_qr, origen_offline, fecha_hora, sincronizado_en, clave_venta)
                    VALUES ($1, $2, 'ingreso', 45.87, 45.87, 'qr', 45.87, true, $3, NOW(), $4) RETURNING id
                `, [b.cajaId, b.usuarios.user, fecha, randomUUID()]);
                await runQuery(`INSERT INTO detalle_movimientos
                    (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
                    VALUES ($1,$2,1,45.87,0,45.87)`, [lastID, b.productoId]);
                await runQuery("INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES ($1, 'qr', 45.87)", [lastID]);
                return { movimientoId: lastID };
            });
            await sinCambios([b], async () => {
                await denegado(b.tokens.user, qr.movimientoId, 404, 'original', 'dos');
                const copia = (await leer(b.tokens.user, qr.movimientoId, undefined, 'dos')).data;
                assert.partialDeepStrictEqual(copia, {
                    fechaHora: fecha, origenOffline: true, montoEfectivo: 0, montoQr: 45.87, recibido: null, cambio: null
                });
                assert.ok(Number.isFinite(Date.parse(copia.sincronizadoEn)));
            });
        });

        await t.test('Históricos · ausencia de billete y recibo, detalle y pagos inconciliables', async () => {
            // Insertar los casos de origen, sin alterar filas protegidas por los disparadores.
            async function historico({ recibido = null, cambio = 0, subtotal = 10, pagos = [10],
                metodo = 'efectivo', cantidad = 1, precio = 10, descuento = 0 } = {}) {
                const { lastID: id } = await runQuery(`
                    INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, descuento_total,
                        monto, metodo_pago, monto_efectivo, monto_recibido, cambio, nro_recibo_interno)
                    VALUES ($1, $2, 'ingreso', 10, $3, 10, 'efectivo', 10, $4, $5, NULL) RETURNING id
                `, [cajaId, usuarios.user, descuento, recibido, cambio]);
                if (subtotal !== null) await runQuery(`
                    INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
                    VALUES ($1, $2, $3, $4, 0, $5)
                `, [id, productoId, cantidad, precio, subtotal]);
                for (const pago of pagos) {
                    await runQuery('INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES ($1, $2, $3)',
                        [id, metodo, pago]);
                }
                return id;
            }
            const [valido, ...invalidos] = await a.ejecutar(() => Promise.all([
                historico(), historico({ subtotal: null }), historico({ subtotal: 9 }),
                historico({ descuento: 1 }), historico({ cantidad: 0.00001 }),
                historico({ precio: '10.00000000000000001' }), historico({ pagos: [] }),
                historico({ pagos: [5, 5] }), historico({ pagos: [9] }), historico({ metodo: 'qr' }),
                historico({ metodo: 'yango' }), historico({ recibido: 20, cambio: 9 }),
                historico({ recibido: 10, cambio: null })
            ]));
            await sinCambios([a], async () => {
                assert.partialDeepStrictEqual((await leer(tokens.user, valido)).data, {
                    nroReciboInterno: null, montoEfectivo: 10, recibido: null, cambio: null
                });
                for (const id of invalidos) await denegado(tokens.user, id);
            });
        });

        await t.test('VENTA-006 · anulación, cierre y revocación impiden volver a leer', async () => {
            await a.ejecutar(() => ventas.anularMovimientoConPermiso(usuarios.admin, movimientoId, 'Devolución'));
            await sinCambios([a], async () => {
                await denegado(tokens.user, movimientoId);
                await denegado(tokens.admin, movimientoId);
            });
            await b.ejecutar(() => cajas.cerrarCaja(b.cajaId, 59.27, b.usuarios.user));
            await sinCambios([b], async () => {
                await denegado(b.tokens.user, b.movimientoId, 404, undefined, 'dos');
                await denegado(b.tokens.propietario, b.movimientoId, 404, undefined, 'dos');
            });
            await a.pool.query("UPDATE dispositivos_pos SET estado = 'revocado', revocado_en = now() WHERE id = $1", [a.deviceId]);
            await denegado(tokens.user, movimientoId, 401);
        });
    });
});
