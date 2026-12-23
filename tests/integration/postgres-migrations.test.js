const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { obtenerPool } = require('../../database/postgres');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { instalarSucursalesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesEnPool, crearEsquemaDePrueba, instalarInvitacionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery } = require('../../server/repositories/db');
const { conBasesPostgres, contextoOperativo, urlPruebas } = require('../postgres-fixture');
const {
    VERSION_VIGENTE, verificarHistorial, prepararVersion, actualizar, insertarCompra, abrirCaja, insertarSolicitud, negocioDeSedes
} = require('../fixtures/migrations');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB' };
const columnasPresentacion = [
    'presentacion_id', 'cantidad_presentaciones', 'factor_base_snapshot',
    'nombre_presentacion_snapshot', 'movimiento_origen_id', 'stock_antes',
    'cpp_antes', 'conteo_envases_cerrados', 'conteo_sueltos_base', 'conteo_factor_base_snapshot'
];
const columnasStock = ['stock', 'stock_minimo', 'fecha_vencimiento'];

async function corte(pool) {
    const tablas = ['usuarios', 'dispositivos_pos', 'cajas_fisicas', 'cajas', 'movimientos', 'movimientos_pagos',
        'detalle_movimientos', 'insumos', 'movimientos_insumos', 'eventos_auditoria', 'productos', 'recetas'];
    const datos = {};
    for (const tabla of tablas) datos[tabla] = (await pool.query(`SELECT * FROM ${tabla} ORDER BY id`)).rows;
    return datos;
}

test('18.06 · instalación limpia, reversión de la ampliación y actualización concurrente de v1', opciones, () =>
    conBasesPostgres(['control', 'limpia', 'centro'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const { limpia, centro } = pools;
        const inicial = await negocioDeSedes(pools, plan, 'limpia', { historico: false });
        const acta = await negocioDeSedes(pools, plan, 'centro');
        const instalar = () => instalarSucursalesEnPool(centro, acta, { operacion: true });
        await centro.query("INSERT INTO mesas (zona, numero) VALUES ('Patio', 1)");
        await centro.query('INSERT INTO conteos (id, tenant_id, iniciado_por) VALUES (gen_random_uuid(),$1,1)', [acta.tenantId]);
        const mesa = (await centro.query('SELECT * FROM mesas')).rows[0];
        const conteo = (await centro.query('SELECT * FROM conteos')).rows[0];
        assert.equal(await instalarSucursalesEnPool(limpia, inicial, { operacion: true }), 2);
        assert.equal((await limpia.query('SELECT FROM operacion.saldos')).rowCount, 0);
        assert.equal(await instalarSucursalesEnPool(centro, acta), 1);
        const antes = await corte(centro);
        await centro.query('UPDATE insumos SET costo_por_unidad=1.0000001 WHERE id=1');
        await assert.rejects(instalar(), { code: '23514' });
        assert.equal((await centro.query("SELECT to_regclass('sucursal_operacion') AS tabla")).rows[0].tabla, null);
        await centro.query('UPDATE insumos SET costo_por_unidad=2 WHERE id=1');
        assert.deepEqual(await corte(centro), antes);
        assert.deepEqual(await Promise.all([instalar(), instalar()]), [2, 2]);
        assert.equal(await ejecutarMigracionesEnPool(centro), VERSION_VIGENTE);
        await verificarHistorial(centro);
        for (const tabla of ['movimientos', 'detalle_movimientos', 'movimientos_pagos', 'movimientos_insumos', 'insumos', 'productos']) {
            assert.deepEqual((await centro.query(`SELECT * FROM operacion.${tabla} ORDER BY id`)).rows, antes[tabla]);
            assert.equal((await centro.query(`SELECT FROM ${tabla}`)).rowCount, 0);
        }
        assert.deepEqual((await centro.query('SELECT stock_actual, costo_por_unidad FROM operacion.saldos')).rows,
            [{ stock_actual: '8', costo_por_unidad: '2' }]);
        assert.equal((await centro.query('SELECT FROM sucursal_operacion')).rowCount, 1);
        for (const [tabla, original] of [['mesas', mesa], ['conteos', conteo]]) {
            assert.deepEqual((await centro.query(`SELECT * FROM operacion.${tabla}`)).rows, [{ ...original, sede_id: '1' }]);
            await assert.rejects(centro.query(`UPDATE operacion.${tabla} SET sede_id=2 WHERE id=$1`, [original.id]),
                { code: 'P0001' });
        }
        const indices = await centro.query(`SELECT indexname FROM pg_indexes WHERE schemaname='operacion'
            AND indexname IN ('conteos_abierto_por_sede','mesas_numero_por_sede','conteos_abierto_idx','mesas_zona_numero_uq')
            ORDER BY indexname`);
        assert.deepEqual(indices.rows.map(i => i.indexname), ['conteos_abierto_por_sede','mesas_numero_por_sede']);
    }));

test('18.05 · arranque limpio, corte vigente, rollback, reintento concurrente y conciliación', opciones, () =>
    conBasesPostgres(['control', 'limpia', 'centro'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const { limpia, centro } = pools;
        const inicial = await negocioDeSedes(pools, plan, 'limpia', { historico: false });
        const acta = await negocioDeSedes(pools, plan, 'centro');
        await assert.rejects(instalarSucursalesEnPool(limpia, acta), /incompatible/);
        await instalarSucursalesEnPool(limpia, inicial);
        const vacia = await corte(limpia);
        assert.equal(vacia.cajas_fisicas.length, 1);
        for (const [tabla, filas] of Object.entries(vacia)) if (tabla !== 'cajas_fisicas') assert.deepEqual(filas, []);
        assert.equal((await limpia.query('SELECT FROM sucursal_origenes')).rowCount, 0);
        const antes = await corte(centro);
        const historial = await verificarHistorial(centro);
        // Una asignación repetida provoca un conflicto después del DDL.
        await assert.rejects(instalarSucursalesEnPool(centro, { ...acta, usuarios: [1,2,2] }), { code: '23505' });
        assert.deepEqual(await columnas(centro, 'sucursal_corte'), []);
        assert.deepEqual(await corte(centro), antes);
        assert.deepEqual(await verificarHistorial(centro), historial);
        assert.deepEqual(await Promise.all([1, 2].map(() => instalarSucursalesEnPool(centro, acta))), [1, 1]);
        await actualizar(centro, historial);
        await assert.rejects(instalarSucursalesEnPool(centro, { ...acta, evidencia: 'otro corte' }), /diferente/);
        assert.deepEqual(await corte(centro), antes);
        assert.deepEqual(await verificarHistorial(centro), historial);
        const { rows } = await centro.query(`
            SELECT t.sede_id, c.id, m.clave_venta, m.monto, c.monto_inicial + p.efectivo AS efectivo, p.qr,
                d.subtotal, d.cmv, i.stock_actual, i.stock_actual * i.costo_por_unidad AS valor,
                k.saldo, k.compras, k.consumos
            FROM sucursal_turnos t JOIN cajas c ON c.id = t.turno_id JOIN movimientos m ON m.caja_id = c.id
            JOIN (SELECT movimiento_id, sum(monto) FILTER (WHERE metodo_pago='efectivo') efectivo,
                    sum(monto) FILTER (WHERE metodo_pago='qr') qr FROM movimientos_pagos GROUP BY movimiento_id) p
                ON p.movimiento_id = m.id
            JOIN (SELECT movimiento_id, sum(subtotal) subtotal, sum(cantidad * costo_unitario) cmv
                FROM detalle_movimientos GROUP BY movimiento_id) d ON d.movimiento_id = m.id
            JOIN sucursal_origenes o ON o.sede_id = t.sede_id AND o.entidad = 'insumos'
            JOIN insumos i ON i.id::text = o.clave
            JOIN (SELECT x.sede_id, mi.insumo_id, sum(CASE WHEN mi.tipo='compra' THEN cantidad ELSE -cantidad END) saldo,
                sum(monto_total_compra) compras, sum(cantidad) FILTER (WHERE mi.tipo='consumo_venta') consumos
                FROM movimientos_insumos mi JOIN sucursal_origenes x ON x.entidad='movimientos_insumos' AND x.clave=mi.id::text
                GROUP BY x.sede_id, mi.insumo_id) k ON k.insumo_id = i.id AND k.sede_id = o.sede_id
        `);
        assert.deepEqual(rows, [{ sede_id: '1', id: '1', clave_venta: antes.movimientos[0].clave_venta,
            monto: '30', efectivo: '110', qr: '20', subtotal: '30', cmv: 4, stock_actual: 8,
            valor: 16, saldo: 8, compras: '20', consumos: 2 }]);
        await assert.rejects(centro.query('UPDATE sucursal_turnos SET sede_id = 2 WHERE turno_id = 1'), /inmutable/);
        await assert.rejects(centro.query('UPDATE movimientos SET monto = 31 WHERE id = 1'), /anulación auditada/);
    }));

test('18.05 · recuperar la copia vigente en otra base temporal y repetir el corte', opciones, t => {
    const url = urlPruebas();
    const socket = url.searchParams.get('host');
    if (!socket?.startsWith('/')) return t.skip('La restauración local requiere un socket de pruebas.');
    const env = { PATH: process.env.PATH, PGHOST: socket, PGPORT: url.searchParams.get('port') || '5432',
        PGUSER: url.searchParams.get('user') || url.username || process.env.USER };
    return conBasesPostgres(['control', 'origen', 'recuperada'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const acta = await negocioDeSedes(pools, plan, 'origen');
        const antes = await corte(pools.origen);
        const historial = await verificarHistorial(pools.origen);
        // Solo los dos nombres generados por el fixture. La copia nunca se escribe en el repositorio.
        const copia = execFileSync('pg_dump', ['--no-owner', '--no-privileges', plan.origen.base], { env });
        await instalarSucursalesEnPool(pools.origen, acta);
        execFileSync('psql', ['-Xq', '-v', 'ON_ERROR_STOP=1', '-1', plan.recuperada.base], { env, input: copia });
        assert.deepEqual(await verificarHistorial(pools.recuperada), historial);
        assert.deepEqual(await corte(pools.recuperada), antes);
        await pools.control.query('UPDATE control_tenants SET database_name = $2 WHERE tenant_id = $1 AND database_name = $3',
            [acta.tenantId, plan.recuperada.base, plan.origen.base]);
        await instalarSucursalesEnPool(pools.recuperada, acta);
        assert.deepEqual(await corte(pools.recuperada), antes);
        for (const tabla of ['sucursal_estaciones', 'sucursal_turnos', 'sucursal_terminales', 'sucursal_origenes']) {
            const sql = `SELECT * FROM ${tabla} t ORDER BY to_jsonb(t)`;
            assert.deepEqual((await pools.recuperada.query(sql)).rows, (await pools.origen.query(sql)).rows);
        }
    });
});

test('18.05 · mezcla, cola sin revisar, acceso ausente y estación ambigua impiden el corte', opciones, () =>
    conBasesPostgres(['control', 'mixta'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const acta = await negocioDeSedes(pools, plan, 'mixta');
        const { mixta } = pools;
        for (const cambio of [{ localUnico: false }, { colasVerificadas: false }, { usuarios: [1] }, { terminales: [] }]) {
            await assert.rejects(instalarSucursalesEnPool(mixta, { ...acta, ...cambio }), /pendiente/);
        }
        await mixta.query('UPDATE insumos SET stock_actual = 99 WHERE id = 1');
        await assert.rejects(instalarSucursalesEnPool(mixta, acta), error =>
            error.excepciones.some(e => e.origen === 'saldo' && e.referencia === '1'));
        await mixta.query('UPDATE insumos SET stock_actual = 8 WHERE id = 1');
        await mixta.query('INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (3,NULL,10)');
        const antes = await corte(mixta);
        await assert.rejects(instalarSucursalesEnPool(mixta, acta), error =>
            error.excepciones.some(e => e.origen === 'turno' && e.referencia === '2'));
        assert.deepEqual(await corte(mixta), antes);
        assert.deepEqual(await columnas(mixta, 'sucursales'), []);
    }));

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
        'correos_cierre', 'costos_servicios', 'cuentas_mesa', 'cupos_operaciones', 'detalle_movimientos', 'detalle_movimientos_combos',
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
    assert.ok((await columnas(pool, 'productos')).includes('codigo_barras'));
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

prueba('v29 a v30 conserva productos y datos fiscales, revierte el DDL y admite reaplicación', async (pool) => {
    const historial = await prepararVersion(pool, 29);
    const { rows: antes } = await pool.query(`
        INSERT INTO productos (nombre, precio, activo, codigo_producto_fiscal, codigo_sin, unidad_medida_sin)
        VALUES ('Taza', 10, 1, '001', 12, 3), ('Anterior', 5, 0, '002', 13, 4) RETURNING *
    `);
    const productos = async () => (await pool.query('SELECT * FROM productos ORDER BY id')).rows;
    await assert.rejects(ejecutarMigracionesEnPool(pool, async client => {
        await client.query("UPDATE productos SET codigo_barras = 'fallo' WHERE activo = 1");
        throw new Error('Fallo antes de confirmar v30');
    }), /antes de confirmar v30/);
    assert.deepEqual(await verificarHistorial(pool, 29), historial);
    assert.deepEqual(await productos(), antes);

    await actualizar(pool, historial);
    assert.deepEqual(await productos(), antes.map(p => ({ ...p, codigo_barras: null })));
    const asignar = codigo => pool.query('UPDATE productos SET codigo_barras = $1 WHERE activo = 1', [codigo]);
    for (const codigo of ['', ' A', 'A B', 'a\n', 'á', 'x'.repeat(129)]) {
        await assert.rejects(asignar(codigo), { code: '23514', constraint: 'productos_codigo_barras_ck' });
    }
    await asignar('!'.repeat(128));
    await asignar('000123');
    await assert.rejects(pool.query("UPDATE productos SET codigo_barras = '000123' WHERE activo = 0"),
        { code: '23505', constraint: 'productos_codigo_barras_uq' });
    const completo = await verificarHistorial(pool);
    await actualizar(pool, completo);
    assert.deepEqual(await productos(), [
        { ...antes[0], codigo_barras: '000123' }, { ...antes[1], codigo_barras: null }
    ]);
});

prueba('v27 a v28 conserva plazas y desafíos anteriores sin inventar operaciones', async (pool) => {
    const historial = await prepararVersion(pool, 27);
    const tenant = randomUUID();
    const { rows: [admin] } = await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Local', 'local', '', 'admin') RETURNING id
    `, [tenant]);
    await pool.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, creado_por, estado)
        VALUES ($1, 'Anterior', 'sintética', $2, 'activo')`, [tenant, admin.id]);
    await pool.query(`INSERT INTO dispositivos_pos_desafios (tenant_id, hash_codigo, administrador_id, expira_en)
        VALUES ($1, 'sintético', $2, now() + interval '5 minutes')`, [tenant, admin.id]);
    await assert.rejects(ejecutarMigracionesEnPool(pool, () => { throw new Error('Fallo tras v28'); }), /tras v28/);
    assert.deepEqual(await verificarHistorial(pool, 27), historial);
    assert.deepEqual(await columnas(pool, 'cupos_operaciones'), []);
    await actualizar(pool, historial);
    assert.deepEqual((await pool.query('SELECT id, activo FROM usuarios')).rows, [{ id: admin.id, activo: 1 }]);
    assert.deepEqual((await pool.query('SELECT estado FROM dispositivos_pos')).rows, [{ estado: 'activo' }]);
    assert.deepEqual((await pool.query('SELECT usado_en, operacion_cupo FROM dispositivos_pos_desafios')).rows,
        [{ usado_en: null, operacion_cupo: null }]);
    assert.equal((await pool.query('SELECT * FROM cupos_operaciones')).rowCount, 0);
});

prueba('la extensión de invitaciones exige v28 y conserva el historial al instalar y repetir', async (pool) => {
    const historial = await prepararVersion(pool, 27);
    await assert.rejects(instalarInvitacionesEnPool(pool), /historial/);
    assert.deepEqual(await columnas(pool, 'invitaciones_primer_propietario'), []);
    await actualizar(pool, historial);
    const vigente = await verificarHistorial(pool);
    await Promise.all([instalarInvitacionesEnPool(pool), instalarInvitacionesEnPool(pool)]);
    assert.equal((await pool.query('SELECT FROM invitaciones_primer_propietario')).rowCount, 0);
    assert.deepEqual(await verificarHistorial(pool), vigente);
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
