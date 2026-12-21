const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const ExcelJS = require('exceljs');
const { conBasesPostgres, simularPeticionAccion, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { prepararVersion, actualizar, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { previsualizarDevolucion: ver, registrarDevolucion: registrar } = require('../../server/repositories/devoluciones.repo');
const { registrarVentaCompleta, anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');
const { obtenerResumenCaja, cerrarCaja } = require('../../server/repositories/cajas.repo');
const reportes = require('../../server/repositories/reportes.repo');
const { guardarServicio, obtenerProyeccionServicios } = require('../../server/repositories/servicios.repo');
const { verificarIntegridadKardexInsumos } = require('../../server/repositories/inventario.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere PostgreSQL temporal' };
const linea = (cantidad = 1, reponer = true, detalleId = 1) => ({ detalleId, cantidad, reponer });
const fila = async (pool, sql) => (await pool.query(sql)).rows[0];

async function preparar(pool, slug) {
    const contexto = contextoOperativo(pool, slug);
    await ejecutarMigracionesEnPool(pool);
    await verificarHistorial(pool);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        SELECT $1, rol, rol, '', rol FROM unnest(ARRAY['admin','propietario','user','developer']) AS rol
    `, [contexto.tenantId]);
    await pool.query(`
        INSERT INTO configuracion_negocio (id, nombre_negocio) VALUES (1, 'Prueba');
        INSERT INTO cajas_fisicas (nombre) VALUES ('Estación');
        INSERT INTO cajas (usuario_id, monto_inicial) VALUES (3, 50);
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ('Masa', 'g', 10, 0.75);
        INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, stock_resultante, costo_unitario)
            VALUES (1, 'inventario_inicial', 10, 10, 0.75);
        INSERT INTO productos (nombre, precio, tipo_inventario) VALUES ('Pan', 4, 'receta'), ('Otro', 5, 'receta');
        INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (1, 1, 1), (2, 1, 2);
    `);
    return {
        contexto, admin: { tenantId: contexto.tenantId, id: 1, rol: 'admin' },
        ejecutar: fn => ejecutarConContextoTenant(contexto, fn)
    };
}

const vender = () => registrarVentaCompleta({
    cajaId: 1, usuarioId: 1, items: [{ productoId: 1, cantidad: 3 }], metodoPago: 'mixto',
    montoRecibido: 5, montoEfectivo: 4, montoQr: 6, descuentoTotal: 2, motivoDescuento: 'Promoción'
});

async function solicitud(actor, lineas = [linea()]) {
    const { revision } = await ver(actor, { ventaId: 1, lineas });
    return { ventaId: 1, lineas, revision, motivo: 'Producto devuelto', clave: randomUUID() };
}

async function estado(pool) {
    return fila(pool, `
        SELECT (SELECT COUNT(*)::int FROM movimientos) AS movimientos,
               (SELECT COUNT(*)::int FROM movimientos_pagos) AS pagos,
               (SELECT COUNT(*)::int FROM movimientos_insumos) AS kardex,
               (SELECT COUNT(*)::int FROM devoluciones) AS devoluciones,
               (SELECT COUNT(*)::int FROM devoluciones_detalle) AS detalles,
               (SELECT COUNT(*)::int FROM eventos_auditoria WHERE evento = 'devolucion') AS eventos,
               (SELECT stock_actual FROM insumos WHERE id = 1) AS stock
    `);
}

test('el prorrateo de servicios usa las unidades que quedan después de devolver', opciones, () =>
    conBasesPostgres(['negocio'], async ({ negocio: pool }) => {
        const { admin, ejecutar } = await preparar(pool, 'negocio');
        await ejecutar(async () => {
            await vender();
            const { mes } = await fila(pool, "SELECT to_char(fecha_hora AT TIME ZONE 'America/La_Paz', 'YYYY-MM') AS mes FROM movimientos WHERE id = 1");
            await guardarServicio({ mes, nombre: 'Luz', tipo: 'variable', importe: 12, version: 0 }, admin);
            assert.equal((await obtenerProyeccionServicios({ mes })).unidades, 3);
            await registrar(admin, await solicitud(admin));
            assert.equal((await obtenerProyeccionServicios({ mes })).unidades, 2);
            const libro = new ExcelJS.Workbook();
            await libro.xlsx.load(await reportes.generarPaqueteMensualExcel({ mes }));
            const costos = libro.getWorksheet('Costos por producto');
            assert.equal(costos.getCell('C2').value, 2);
            assert.equal(costos.getCell('G2').value, 6);
            await registrar(admin, await solicitud(admin, [linea(2, false)]));
            assert.equal((await obtenerProyeccionServicios({ mes })).unidades, 0);
        });
    }));

test('mixto de Bs 10, reintentos, última unidad concurrente, arqueo y costo sin reposición', opciones, () =>
    conBasesPostgres(['negocio'], async ({ negocio: pool }) => {
        const { admin, ejecutar } = await preparar(pool, 'negocio');
        await ejecutar(async () => {
            await vender();
            const original = () => fila(pool, `
                SELECT to_jsonb(m) AS venta, (SELECT jsonb_agg(d) FROM detalle_movimientos d WHERE movimiento_id = m.id) AS detalles,
                       (SELECT jsonb_agg(p ORDER BY id) FROM movimientos_pagos p WHERE movimiento_id = m.id) AS pagos
                FROM movimientos m WHERE id = 1
            `);
            const antes = await original();
            await pool.query('UPDATE insumos SET costo_por_unidad = 5 WHERE id = 1');
            await pool.query('UPDATE recetas SET cantidad_requerida = 7 WHERE producto_id = 1');
            const primera = await solicitud(admin);
            const [a, b] = await Promise.all([registrar(admin, primera), registrar(admin, primera)]);
            assert.equal(a.movimientoId, b.movimientoId);
            assert.notEqual(a.repetida, b.repetida);
            assert.equal(a.monto, 3.33);
            assert.deepEqual(a.destinos.map(p => [p.metodo, p.monto, p.confirmacionExterna]),
                [['efectivo', 1.33, 'no_aplica'], ['qr', 2, 'sin_confirmar']]);
            await assert.rejects(registrar(admin, { ...primera, motivo: 'Distinto' }), /clave/);
            await assert.rejects(registrar(admin, { ...primera, clave: randomUUID() }), /previsualización/);
            await assert.rejects(anularMovimientoConPermiso(1, 1, 'Reverso total'), /devoluci/);
            await assert.rejects(anularMovimientoConPermiso(1, a.movimientoId, 'Anular salida'), /devoluci/);
            assert.deepEqual(await estado(pool), { movimientos: 2, pagos: 4, kardex: 3, devoluciones: 1, detalles: 1, eventos: 1, stock: 8 });

            const segunda = await registrar(admin, await solicitud(admin, [linea(1, false)]));
            assert.equal(segunda.monto, 3.34);
            assert.equal((await estado(pool)).stock, 8);
            const ultima = await solicitud(admin);
            const competencia = await Promise.allSettled([registrar(admin, ultima), registrar(admin, { ...ultima, clave: randomUUID() })]);
            assert.deepEqual(competencia.filter(r => r.status === 'fulfilled').map(r => r.value.monto), [3.33]);
            assert.match(competencia.find(r => r.status === 'rejected').reason.message, /saldo/);
            await assert.rejects(registrar(admin, { ...ultima, clave: randomUUID() }), /saldo/);
            assert.equal((await ver(admin, { ventaId: 1 })).saldo, 0);
            assert.deepEqual(await original(), antes);
            assert.deepEqual(await estado(pool), { movimientos: 4, pagos: 8, kardex: 4, devoluciones: 3, detalles: 3, eventos: 3, stock: 9 });
            assert.deepEqual((await pool.query(`
                SELECT cantidad, costo_unitario::float8 AS costo, costo_promedio_resultante::float8 AS cpp,
                       movimiento_origen_id::int AS origen FROM movimientos_insumos WHERE tipo = 'reingreso_devolucion'
            `)).rows, Array(2).fill({ cantidad: 1, costo: 0.75, cpp: 5, origen: 2 }));
            const caja = await obtenerResumenCaja(1);
            assert.deepEqual([caja.egresos_efectivo, caja.egresos_qr, caja.efectivo_esperado, caja.qr_esperado], [4, 6, 50, 0]);
            const medios = await reportes.obtenerDesgloseMetodosPago(1);
            assert.deepEqual(medios.map(p => [p.metodoPago, p.montoTotal, p.montoDevuelto, p.montoNeto]),
                [['efectivo', 4, 4, 0], ['qr', 6, 6, 0]]);
            const kpi = await reportes.obtenerEstadisticasCaja(1);
            assert.deepEqual([kpi.ventasTotales, kpi.totalDevoluciones, kpi.ventasNetas, kpi.costoTotalVentas,
                kpi.gananciaBruta, kpi.flujoNeto, kpi.flujoNetoCaja, kpi.resultadoOperativoEstimado],
            [10, 10, 0, 0.75, -0.75, -0.75, 0, -0.75]);
            const datos = await reportes.obtenerDatosReporteExcel(1);
            const [producto] = datos.rentabilidadPorProducto;
            assert.deepEqual([producto.unidades_vendidas, producto.ingreso_neto, producto.costo_cmv, producto.ganancia_bruta],
                [0, 0, 0.75, -0.75]);
            const libro = new ExcelJS.Workbook();
            await libro.xlsx.load(await reportes.generarReporteExcelDesdeDatos(datos));
            const resumen = libro.getWorksheet('Resumen Contable').getSheetValues().filter(Boolean);
            const valor = concepto => resumen.find(r => String(r[1]).includes(concepto))[2];
            assert.deepEqual([valor('Devoluciones ya'), valor('Devuelto en efectivo'), valor('Devuelto por QR'),
                valor('Flujo Neto de Caja'), valor('Flujo neto ('), valor('UTILIDAD / GANANCIA')], [10, 4, 6, 0, -0.75, -0.75]);
            assert.equal((await verificarIntegridadKardexInsumos()).integridadOk, true);
            const filas = (await reportes.generarReporteCSV(1)).split('\r\n').map(r => r.split(';'));
            assert.deepEqual(filas.filter(r => r[6] === 'devolucion').map(r => r.slice(20, 22)),
                [['-0.75', '-2.58'], ['0.00', '-3.34'], ['-0.75', '-2.58']]);
            const { mes } = await fila(pool, "SELECT to_char(fecha_hora AT TIME ZONE 'America/La_Paz', 'YYYY-MM') AS mes FROM movimientos WHERE id = 1");
            const mensual = new ExcelJS.Workbook();
            await mensual.xlsx.load(await reportes.generarPaqueteMensualExcel({ mes }));
            const totales = Object.fromEntries(mensual.getWorksheet('Resumen Mensual').getSheetValues()
                .filter(Boolean).map(r => [r[1], r[2]]));
            assert.deepEqual([totales['Devoluciones'], totales['Ventas netas'], totales['CMV'],
                totales['Resultado operativo estimado']], [10, 0, 0.75, -0.75]);
            await cerrarCaja(1, 50, 3, 0);
            assert.equal((await registrar(admin, primera)).repetida, true);
            await assert.rejects(registrar(admin, { ...ultima, clave: randomUUID() }), /cerrado/);
            assert.deepEqual(await fila(pool, 'SELECT efectivo_esperado::int, qr_esperado::int FROM cajas'), { efectivo_esperado: 50, qr_esperado: 0 });
        });
    }));

test('actor activo, IDs iguales en negocios aislados, fallo tardío y rechazo fiscal sin salidas', opciones, () =>
    conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const uno = await preparar(a, 'a');
        const dos = await preparar(b, 'b');
        await uno.ejecutar(vender);
        await dos.ejecutar(vender);
        const { admin } = uno;
        const pedido = await uno.ejecutar(() => solicitud(admin));
        const inicial = await estado(a);
        await uno.ejecutar(async () => {
            for (const [id, rol] of [[3, 'user'], [4, 'developer'], [3, 'admin']]) {
                const usuario = { ...admin, id, rol };
                await assert.rejects(ver(usuario, pedido), { status: 403 });
                await assert.rejects(registrar(usuario, pedido), { status: 403 });
            }
            await a.query('UPDATE usuarios SET activo = 0 WHERE id = 1');
            await assert.rejects(registrar(admin, pedido), { status: 403 });
            await a.query('UPDATE usuarios SET activo = 1 WHERE id = 1');
            await assert.rejects(registrar(admin, { ...pedido, lineas: [linea(), linea(1, false, 999)] }), /pertenece/);
            await a.query(`
                CREATE FUNCTION impedir_auditoria() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'fallo al auditar'; END $$;
                CREATE TRIGGER fallo BEFORE INSERT ON eventos_auditoria FOR EACH ROW
                    WHEN (NEW.evento = 'devolucion') EXECUTE FUNCTION impedir_auditoria()
            `);
            await assert.rejects(registrar(admin, pedido), /fallo al auditar/);
            assert.deepEqual(await estado(a), inicial);
            await a.query('ALTER TABLE eventos_auditoria DISABLE TRIGGER fallo');
            await registrar(admin, pedido);
        });
        await dos.ejecutar(async () => {
            await assert.rejects(registrar(admin, pedido), { status: 403 });
            await assert.rejects(registrar(dos.admin, pedido), /previsualización/);
            assert.deepEqual(await estado(b), inicial);
            const propietario = { ...dos.admin, id: 2, rol: 'propietario' };
            const local = await solicitud(propietario);
            await b.query(`INSERT INTO solicitudes_fiscales (movimiento_id, proveedor, idempotencia)
                           VALUES (1, 'pendiente_configuracion', $1)`, [randomUUID()]);
            await assert.rejects(ver(propietario, local), /fiscal/);
            await assert.rejects(registrar(propietario, local), /fiscal/);
            await assert.rejects(registrar(propietario, local), /fiscal/);
            assert.deepEqual(await estado(b), inicial);
            assert.equal((await fila(b, 'SELECT count(*)::int AS n FROM ajustes_fiscales')).n, 0);
            await b.query(`UPDATE configuracion_negocio SET regimen_tributario = 'regimen_general', emite_factura = 1 WHERE id = 1`);
            const factura = await registrarVentaCompleta({
                cajaId: 1, usuarioId: 1, items: [{ productoId: 1, cantidad: 1 }], metodoPago: 'qr',
                tipoComprobante: 'factura', clienteTipoDocumento: 'CI', clienteNitCi: '1234567'
            });
            const trasFactura = await estado(b);
            await assert.rejects(registrar(propietario, { ...local, ventaId: factura.movimientoId }), /fiscal/);
            assert.deepEqual(await estado(b), trasFactura);
        });
    }));

test('el propietario devuelve por detalle un insumo compartido y solo repone el cupo recuperable', opciones, () =>
    conBasesPostgres(['tienda'], async ({ tienda: pool }) => {
        const { ejecutar, admin } = await preparar(pool, 'tienda');
        const actor = { ...admin, id: 2, rol: 'propietario' };
        await pool.query(`
            INSERT INTO productos (nombre, precio, tipo_inventario, limite_maximo_activo, limite_unidades_total, limite_unidades_restante)
                VALUES ('Combo', 6, 'combo', 1, 5, 5);
            INSERT INTO combo_componentes (combo_producto_id, componente_producto_id, cantidad) VALUES (3, 1, 2);
        `);
        await ejecutar(async () => {
            await registrarVentaCompleta(1, [{ productoId: 1, cantidad: 1 }, { productoId: 3, cantidad: 2 }],
                'efectivo', 20, 'Compartido', 3);
            const saldos = () => fila(pool, `SELECT stock_actual, limite_unidades_restante
                FROM insumos i CROSS JOIN productos p WHERE i.id = 1 AND p.id = 3`);
            assert.deepEqual(await saldos(), { stock_actual: 5, limite_unidades_restante: 3 });
            const parcial = await solicitud(actor, [linea(1, false, 2), linea()]);
            assert.equal((await registrar(actor, parcial)).monto, 10);
            assert.deepEqual(await saldos(), { stock_actual: 6, limite_unidades_restante: 3 });
            const siguiente = await solicitud(actor, [linea(1, true, 2)]);
            await pool.query('UPDATE productos SET limite_unidades_total = 8 WHERE id = 3');
            const previo = await estado(pool);
            await assert.rejects(registrar(actor, siguiente), /cupo/);
            assert.deepEqual(await estado(pool), previo);
            await pool.query('UPDATE productos SET limite_unidades_total = 5 WHERE id = 3');
            await registrar(actor, siguiente);
            assert.deepEqual(await saldos(), { stock_actual: 8, limite_unidades_restante: 4 });
            assert.equal((await verificarIntegridadKardexInsumos()).integridadOk, true);
            assert.deepEqual(await fila(pool, `SELECT rol_autorizante, m.usuario_id::int FROM devoluciones d
                JOIN movimientos m ON m.id = d.movimiento_id LIMIT 1`), { rol_autorizante: 'propietario', usuario_id: 2 });
            await assert.rejects(pool.query(`UPDATE movimientos SET estado = 'anulado', anulado_por = 1,
                fecha_anulacion = now(), motivo_anulacion = 'Total' WHERE id = 1`), /inmutables/);
            await assert.rejects(pool.query('UPDATE devoluciones_detalle SET cantidad = 2 WHERE detalle_id = 1'), /inmutables/);
        });
    }));

test('acciones con cookie simulada y sesión de base real, rol restringido y revocación', opciones, t =>
    conBasesPostgres(['control', 'tienda'], async ({ control, tienda }, plan) => {
        const { admin, ejecutar } = await preparar(tienda, 'tienda');
        const { previsualizarDevolucionAction, registrarDevolucionAction } =
            await import('../../server/actions/devoluciones.actions.js');
        const entorno = { ...process.env };
        try {
            Object.assign(process.env, {
                SESSION_SECRET: randomUUID(), TENANCY_MODE: 'AWS_MULTI_TENANT',
                TENANT_DATABASE_URLS_JSON: JSON.stringify({ tienda: plan.tienda.url }),
                CONTROL_DATABASE_URL: plan.control.url
            });
            await ejecutarMigracionesControl();
            await control.query(`INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
                VALUES ($1, 'Tienda', 'tienda', $2)`, [admin.tenantId, plan.tienda.base]);
            const solicitar = simularPeticionAccion(t, 'tienda');
            await ejecutar(vender);
            const datos = { ventaId: 1, lineas: [linea()], usuarioId: 2, rol: 'propietario', monto: 99 };
            assert.equal((await previsualizarDevolucionAction(datos)).status, 401);
            solicitar('tienda', await crearTokenSesion({ ...admin, id: 4, rol: 'developer' }));
            assert.equal((await registrarDevolucionAction(datos)).status, 403);
            solicitar('tienda', await crearTokenSesion(admin));
            const vista = await previsualizarDevolucionAction(datos);
            assert.equal(vista.ok, true, vista.error);
            assert.equal(vista.data.monto, 3.33);
            const pedido = { ...datos, clave: randomUUID(), revision: vista.data.revision, motivo: 'Rotura' };
            const salida = await registrarDevolucionAction(pedido);
            assert.equal(salida.ok, true, salida.error);
            assert.deepEqual(await fila(tienda, "SELECT usuario_id::int, monto::float8 FROM movimientos WHERE tipo = 'egreso'"),
                { usuario_id: 1, monto: 3.33 });
            await tienda.query('UPDATE sesiones_admin SET revocada_en = now() WHERE usuario_id = 1');
            assert.equal((await registrarDevolucionAction(pedido)).status, 401);
        } finally {
            for (const clave of ['SESSION_SECRET', 'TENANCY_MODE']) {
                if (entorno[clave] === undefined) delete process.env[clave];
                else process.env[clave] = entorno[clave];
            }
        }
    }));

test('v15 a v16 conserva el ticket y bloquea reposición ambigua en detalles históricos', opciones, () =>
    conBasesPostgres(['historico'], async ({ historico: pool }) => {
        const contexto = contextoOperativo(pool);
        const historial = await prepararVersion(pool, 15);
        await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, 'Admin', 'admin', '', 'admin')`, [contexto.tenantId]);
        await pool.query(`
            INSERT INTO cajas_fisicas (nombre) VALUES ('Estación');
            INSERT INTO cajas (usuario_id, monto_inicial) VALUES (1, 0);
            INSERT INTO productos (nombre, precio) VALUES ('A', 5), ('B', 5);
            INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, monto, metodo_pago, monto_qr)
                VALUES (1, 1, 'ingreso', 10, 10, 'qr', 10);
            INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES (1, 'qr', 10);
            INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
                VALUES (1, 1, 1, 5, 0.004, 5), (1, 2, 1, 5, 0.004, 5)
        `);
        const venta = await fila(pool, 'SELECT * FROM movimientos');
        await actualizar(pool, historial);
        await actualizar(pool, historial);
        assert.deepEqual(await fila(pool, 'SELECT * FROM movimientos'), venta);
        await ejecutarConContextoTenant(contexto, async () => {
            const actor = { tenantId: contexto.tenantId, id: 1, rol: 'admin' };
            await assert.rejects(solicitud(actor), /histórico/);
            const resultado = await registrar(actor, await solicitud(actor, [linea(1, false)]));
            assert.equal(resultado.monto, 5);
            assert.equal((await fila(pool, 'SELECT costo::float8 FROM devoluciones_detalle')).costo, 0.01);
        });
    }));
