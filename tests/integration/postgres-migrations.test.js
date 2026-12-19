const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { obtenerPool } = require('../../database/postgres');
const { ejecutarMigracionesEnPool, crearEsquemaDePrueba } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery } = require('../../server/repositories/db');
const { conBasesPostgres, contextoOperativo, urlPruebas } = require('../postgres-fixture');
const {
    VERSION_VIGENTE, verificarHistorial, prepararVersion, actualizar, insertarCompra, abrirCaja, insertarSolicitud
} = require('../fixtures/migrations');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB' };
const columnasPresentacion = [
    'presentacion_id', 'cantidad_presentaciones', 'factor_base_snapshot',
    'nombre_presentacion_snapshot', 'movimiento_origen_id', 'stock_antes',
    'cpp_antes', 'conteo_envases_cerrados', 'conteo_sueltos_base', 'conteo_factor_base_snapshot'
];
const columnasStock = ['stock', 'stock_minimo', 'fecha_vencimiento'];

function prueba(nombre, ejecutar) {
    test(nombre, opciones, () => conBasesPostgres(['operativa'], ({ operativa }) => ejecutar(operativa)));
}

async function columnas(pool, tabla) {
    const { rows } = await pool.query(`
        SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1
    `, [tabla]);
    return rows.map(({ column_name }) => column_name);
}

async function inventario(pool) {
    const { rows: [tablas] } = await pool.query(`
        SELECT to_regclass('presentaciones_stock') IS NOT NULL AS presentaciones,
               to_regclass('movimientos_productos_directos') IS NOT NULL AS directos,
               to_regclass('producto_lotes') IS NOT NULL AS lotes
    `);
    const productos = await columnas(pool, 'productos');
    const insumos = await columnas(pool, 'movimientos_insumos');
    return {
        ...tablas,
        stock: columnasStock.filter((nombre) => productos.includes(nombre)),
        usaStock: (await columnas(pool, 'configuracion_negocio')).includes('usa_stock_directo'),
        campos: columnasPresentacion.filter((nombre) => insumos.includes(nombre)),
        observacion: insumos.includes('observacion')
    };
}

const inventarioVigente = {
    presentaciones: true, directos: false, lotes: false, stock: [],
    usaStock: false, campos: columnasPresentacion, observacion: true
};

test('la URL de mantenimiento rechaza bases del POS y redirecciones antes de conectar', () => {
    for (const destino of [
        'control_plane', 'negocio_001', 'otra_tienda', 'postgres?database=otra', 'postgres?dbname=otra',
        'postgres?options=-csearch_path%3Dotro', 'postgres?host=otro', ''
    ]) {
        assert.throws(() => urlPruebas(`postgresql://localhost/${destino}`), /POSTGRES_TEST_URL/);
    }
    assert.throws(() => urlPruebas('https://localhost/postgres'), /POSTGRES_TEST_URL/);
    assert.throws(() => urlPruebas('postgresql:///postgres'), /POSTGRES_TEST_URL/);
});

test('un fallo de aserción libera las bases y los pools de prueba y de aplicación', opciones, async () => {
    let bases;
    let pools;
    await assert.rejects(conBasesPostgres(['control', 'negocio'], async ({ control, negocio }, plan) => {
        const aplicacion = obtenerPool(plan.negocio.url);
        bases = [plan.control.base, plan.negocio.base];
        pools = [control, negocio, aplicacion];
        await aplicacion.query('SELECT 1');
        assert.fail('Fallo de aserción intencionado');
    }), { code: 'ERR_ASSERTION', message: 'Fallo de aserción intencionado' });
    for (const pool of pools) assert.equal(pool.totalCount, 0);
    await conBasesPostgres(['verificacion'], async ({ verificacion }) => {
        const { rows } = await verificacion.query('SELECT datname FROM pg_database WHERE datname = ANY($1)', [bases]);
        assert.deepEqual(rows, []);
    });
});

test('si también falla el cierre se comunican ambos errores', opciones, async () => {
    await assert.rejects(conBasesPostgres(['operativa'], async ({ operativa }) => {
        const cerrar = operativa.end.bind(operativa);
        operativa.end = async () => {
            await cerrar();
            throw new Error('Fallo simulado tras liberar el pool');
        };
        assert.fail('Fallo de prueba');
    }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.equal(error.errors[0].message, 'Fallo de prueba');
        assert.match(error.errors[1].message, /cerrar el pool temporal operativa/);
        return true;
    });
});

prueba(`base vacía a v${VERSION_VIGENTE} concurrente con rollback completo ante fallo de inicialización`, async (pool) => {
    await assert.rejects(ejecutarMigracionesEnPool(pool, () => {
        throw new Error('Falla de inicialización simulada.');
    }), /Falla de inicialización simulada/);
    const tablasPublicas = () => pool.query(`
        SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
    `);
    assert.deepEqual((await tablasPublicas()).rows, []);

    assert.deepEqual(await Promise.all([
        ejecutarMigracionesEnPool(pool), ejecutarMigracionesEnPool(pool)
    ]), [VERSION_VIGENTE, VERSION_VIGENTE]);
    await verificarHistorial(pool);
    assert.deepEqual((await tablasPublicas()).rows.map(({ tablename }) => tablename), [
        'adjuntos_compra',
        'ajustes_fiscales', 'autorizaciones_descuento', 'avisos', 'avisos_lecturas',
        'cajas', 'cajas_fisicas', 'categorias', 'cobros_division_mesa', 'combo_componentes', 'configuracion_negocio',
        'configuracion_smtp', 'conteos', 'conteos_lineas', 'conteos_operaciones',
        'correos_cierre', 'cuentas_mesa', 'detalle_movimientos', 'detalle_movimientos_combos',
        'detalle_movimientos_modificadores', 'devoluciones', 'devoluciones_detalle', 'dispositivo_pruebas_usadas', 'dispositivos_pos',
        'dispositivos_pos_desafios', 'divisiones_mesa', 'elaboraciones', 'envios_diarios', 'eventos_auditoria', 'formulas_intermedios', 'grupos_modificadores',
        'insumos', 'intentos_fiscales', 'login_intentos', 'mesas', 'metas_venta', 'modificadores_opciones', 'movimientos', 'movimientos_insumos',
        'movimientos_pagos', 'notificacion_destinatarios', 'operaciones_propina', 'operaciones_retiro',
        'ordenes_compra', 'ordenes_compra_lineas', 'ordenes_compra_recepciones', 'pedidos_retiro',
        'pines_supervisor', 'presentaciones_stock',
        'producto_grupos_modificadores', 'productos', 'programacion_diario', 'propinas', 'proveedores', 'recetas', 'reportes_diarios',
        'schema_migrations', 'sesiones_admin', 'solicitudes_fiscales', 'usuarios'
    ]);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS total FROM configuracion_negocio')).rows[0].total, 0);
    assert.deepEqual(await inventario(pool), inventarioVigente);
    const movimientos = await columnas(pool, 'movimientos');
    assert.ok(movimientos.includes('origen_offline') && movimientos.includes('sincronizado_en'));
    await pool.query("INSERT INTO categorias (nombre) VALUES ('Papelería')");
    await assert.rejects(pool.query("INSERT INTO categorias (nombre) VALUES ('papelería')"), { code: '23505' });
    await assert.rejects(pool.query('INSERT INTO configuracion_smtp (id) VALUES (2)'), { code: '23514' });

    const { rows: [usuario] } = await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Operador', 'operador', '', 'user') RETURNING id
    `, [randomUUID()]);
    await pool.query("INSERT INTO cajas_fisicas (nombre) VALUES ('Estación')");
    await pool.query('INSERT INTO cajas (usuario_id, monto_inicial) VALUES ($1, 0)', [usuario.id]);
    await assert.rejects(pool.query('INSERT INTO cajas (usuario_id, monto_inicial) VALUES ($1, 0)', [usuario.id]),
        { code: '23505' });
    await pool.query("INSERT INTO notificacion_destinatarios (email, creado_por) VALUES ('prueba@example.test', $1)", [usuario.id]);
    await assert.rejects(pool.query('DELETE FROM cajas WHERE usuario_id = $1', [usuario.id]), /registros históricos/);
    await assert.rejects(pool.query('UPDATE cajas SET monto_inicial = 10 WHERE usuario_id = $1', [usuario.id]), /datos originales/);
    assert.equal((await pool.query('SELECT creado_por FROM notificacion_destinatarios')).rows[0].creado_por, usuario.id);
});

prueba(`v${VERSION_VIGENTE} reaplicada conserva el historial, la precisión y las fechas`, async (pool) => {
    assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
    const aplicadas = await verificarHistorial(pool);
    await pool.query(`
        INSERT INTO productos (nombre, precio, costo, fecha_inicio_vigencia)
        VALUES ('Artículo', 0.1 + 0.2, 1.23456789, '2026-01-01 08:00:00-04')
    `);
    const resultado = 'SELECT precio, costo, fecha_inicio_vigencia FROM productos';
    assert.equal((await pool.query(resultado)).rows[0].precio, '0.3');
    await actualizar(pool, aplicadas);
    const leido = await ejecutarConContextoTenant(contextoOperativo(pool, 'nuevo-negocio'), () => getQuery(resultado));
    assert.deepEqual(leido, {
        precio: 0.3, costo: 1.23456789, fecha_inicio_vigencia: new Date('2026-01-01T12:00:00Z')
    });
});

prueba(`v7 a v${VERSION_VIGENTE} conserva el Kardex y archiva el stock directo y los combos afectados`, async (pool) => {
    const historial = await prepararVersion(pool, 7);
    assert.deepEqual(await inventario(pool), {
        presentaciones: false, directos: true, lotes: true, stock: columnasStock,
        usaStock: true, campos: [], observacion: false
    });
    const compra = await insertarCompra(pool);
    const { rows: [directo, combo] } = await pool.query(`
        INSERT INTO productos (nombre, precio, tipo_inventario, stock, stock_minimo, fecha_vencimiento)
        VALUES ('Directo de prueba legado', 3, 'directo', 8, 2, '2027-01-01'),
               ('Paquete', 6, 'combo', NULL, 0, NULL)
        RETURNING id
    `);
    await pool.query(`
        INSERT INTO combo_componentes (combo_producto_id, componente_producto_id, cantidad)
        VALUES ($1, $2, 2)
    `, [combo.id, directo.id]);
    await pool.query(`
        INSERT INTO producto_lotes (producto_id, fecha_vencimiento, stock, costo_unitario)
        VALUES ($1, '2027-01-01', 8, 2.50)
    `, [directo.id]);
    await pool.query(`
        INSERT INTO movimientos_productos_directos (producto_id, tipo, cantidad, stock_resultante, costo_unitario)
        VALUES ($1, 'compra', 8, 8, 2.50)
    `, [directo.id]);

    await actualizar(pool, historial);
    assert.deepEqual(await inventario(pool), inventarioVigente);
    assert.deepEqual((await pool.query('SELECT id, nombre, tipo_inventario, activo FROM productos ORDER BY id')).rows, [
        { id: directo.id, nombre: 'Directo de prueba legado', tipo_inventario: 'libre', activo: 0 },
        { id: combo.id, nombre: 'Paquete', tipo_inventario: 'combo', activo: 0 }
    ]);
    assert.deepEqual((await pool.query(`
        SELECT id, insumo_id, cantidad, costo_unitario, nro_factura_compra, datos_fiscales_pendientes
        FROM movimientos_insumos
    `)).rows, [{
        id: compra.id, insumo_id: compra.insumo_id, cantidad: 8, costo_unitario: '2.50',
        nro_factura_compra: 'C-13', datos_fiscales_pendientes: true
    }]);
    await assert.rejects(
        pool.query("INSERT INTO productos (nombre, precio, tipo_inventario) VALUES ('No admitido', 1, 'directo')"),
        { code: '23514' }
    );
});

test(`v11 a v${VERSION_VIGENTE} genera solicitudes históricas solo en el negocio que factura`, opciones, () =>
    conBasesPostgres(['factura', 'interno'], async ({ factura, interno }) => {
        for (const pool of [factura, interno]) {
            const historial = await prepararVersion(pool, 11);
            assert.deepEqual(await columnas(pool, 'solicitudes_fiscales'), []);
            const caja = await abrirCaja(pool, pool === factura);
            const { rows: ventas } = await pool.query(`
                INSERT INTO movimientos (caja_id, usuario_id, tipo, monto, metodo_pago, tipo_comprobante,
                    fiscal_ambito, nro_factura, cuf_autorizacion)
                VALUES ($1, $2, 'ingreso', 12, 'efectivo', 'factura', ' sucursal ', ' 100 ', ' CUF-100 '),
                       ($1, $2, 'ingreso', 15, 'efectivo', 'factura', NULL, '0', ''),
                       ($1, $2, 'ingreso', 10, 'efectivo', 'recibo', NULL, NULL, '')
                RETURNING id, monto, tipo_comprobante, fiscal_ambito, nro_factura, cuf_autorizacion
            `, [caja.id, caja.usuario_id]);

            await actualizar(pool, historial);
            assert.deepEqual((await pool.query(`
                SELECT id, monto, tipo_comprobante, fiscal_ambito, nro_factura, cuf_autorizacion
                FROM movimientos ORDER BY id
            `)).rows, ventas);
            const { rows } = await pool.query(`
                SELECT movimiento_id, proveedor, idempotencia, estado, cuf, numero_fiscal, fiscal_ambito
                FROM solicitudes_fiscales ORDER BY movimiento_id
            `);
            assert.deepEqual(rows, pool === factura ? [
                {
                    movimiento_id: ventas[0].id, proveedor: 'historico', idempotencia: `historico-${ventas[0].id}`,
                    estado: 'emitida', cuf: 'CUF-100', numero_fiscal: '100', fiscal_ambito: 'sucursal'
                },
                {
                    movimiento_id: ventas[1].id, proveedor: 'historico', idempotencia: `historico-${ventas[1].id}`,
                    estado: 'pendiente', cuf: null, numero_fiscal: null, fiscal_ambito: null
                }
            ] : []);
        }
    })
);

for (const version of [12, 13]) {
    prueba(`v${version} a v${VERSION_VIGENTE} conserva solicitud, intento, venta y Kardex`, async (pool) => {
        const historial = await prepararVersion(pool, version);
        const campos = await columnas(pool, 'movimientos');
        assert.equal(campos.includes('origen_offline'), version === 13);
        assert.equal(campos.includes('sincronizado_en'), version === 13);
        assert.deepEqual(await inventario(pool), { ...inventarioVigente, observacion: false });

        const { venta, solicitud, intento } = await insertarSolicitud(pool, version);
        const compra = await insertarCompra(pool);
        const registrar = (tipo) => pool.query(`
            INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, costo_unitario)
            VALUES ($1, $2, 1, 2.50)
        `, [compra.insumo_id, tipo]);
        const rechazo = { code: '23514', constraint: 'movimientos_insumos_tipo_ck' };
        await assert.rejects(registrar('ajuste_offline'), rechazo);

        await actualizar(pool, historial);
        assert.deepEqual((await pool.query('SELECT * FROM movimientos')).rows, [{
            ...venta, origen_offline: version === 13,
            sincronizado_en: version === 13 ? new Date('2026-01-02T15:00:00Z') : null
        }]);
        assert.deepEqual((await pool.query('SELECT * FROM solicitudes_fiscales')).rows, [solicitud]);
        assert.deepEqual((await pool.query('SELECT * FROM intentos_fiscales')).rows, [intento]);
        assert.deepEqual((await pool.query('SELECT * FROM movimientos_insumos')).rows, [{ ...compra, observacion: '' }]);
        const { rows: [restriccion] } = await pool.query(`
            SELECT pg_get_constraintdef(oid) AS definicion FROM pg_constraint
            WHERE conrelid = 'movimientos_insumos'::regclass AND conname = 'movimientos_insumos_tipo_ck'
        `);
        assert.match(restriccion.definicion, /ajuste_offline/);
        await registrar('ajuste_offline');
        await registrar('reverso_compra');
        await assert.rejects(registrar('tipo_desconocido'), rechazo);
    });
}

prueba('un fallo al actualizar v13 revierte los cambios y permite reintentar sin degradar', async (pool) => {
    const historial = await prepararVersion(pool, 13);
    const compra = await insertarCompra(pool);
    await assert.rejects(crearEsquemaDePrueba(pool, 7), /temporal vacía/);
    await assert.rejects(ejecutarMigracionesEnPool(pool, async (client) => {
        await client.query("UPDATE movimientos_insumos SET observacion = 'fallo' WHERE id = $1", [compra.id]);
        throw new Error('Fallo tras v14');
    }), /Fallo tras v14/);
    assert.deepEqual(await verificarHistorial(pool, 13), historial);
    assert.deepEqual((await pool.query('SELECT * FROM movimientos_insumos')).rows, [compra]);
    await actualizar(pool, historial);
});

prueba('el historial rechaza versiones duplicadas y el ejecutor se detiene ante un salto', async (pool) => {
    await prepararVersion(pool, 7);
    await assert.rejects(pool.query('INSERT INTO schema_migrations (version) VALUES (7)'), { code: '23505' });
    await pool.query('INSERT INTO schema_migrations (version) VALUES (9)');
    await assert.rejects(ejecutarMigracionesEnPool(pool), /historial de migraciones del tenant no coincide/);
    assert.deepEqual(await columnas(pool, 'presentaciones_stock'), []);
});
