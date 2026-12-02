const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { obtenerPool, cerrarPoolsPostgres } = require('../database/postgres');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery } = require('../server/repositories/db');

const urlPruebas = process.env.POSTGRES_TEST_URL;

test('la base PostgreSQL vacía migra de forma atómica, concurrente e idempotente', {
    skip: !urlPruebas && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async () => {
    const admin = new Pool({ connectionString: urlPruebas });
    const base = `migraciones_${randomBytes(8).toString('hex')}`;
    const conexion = new URL(urlPruebas);
    conexion.pathname = `/${base}`;
    let creada = false;
    let pg;
    try {
        await admin.query(`CREATE DATABASE ${base} TEMPLATE template0`);
        creada = true;
        const pool = obtenerPool(conexion.toString());
        pg = new Pool({ connectionString: conexion.toString() });

        await assert.rejects(ejecutarMigracionesEnPool(pool, () => {
            throw new Error('Falla de inicialización simulada.');
        }), /Falla de inicialización simulada/);
        const tablasPublicas = () => pool.query(`
            SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
        `);
        assert.deepEqual((await tablasPublicas()).rows, []);

        assert.deepEqual(await Promise.all([
            ejecutarMigracionesEnPool(pool), ejecutarMigracionesEnPool(pool)
        ]), [8, 8]);
        const historial = () => pool.query('SELECT version, applied_at FROM schema_migrations ORDER BY version');
        const { rows: aplicadas } = await historial();
        assert.deepEqual(aplicadas.map(({ version }) => version), [1, 2, 3, 4, 5, 6, 7, 8]);
        assert.ok(aplicadas.every(({ applied_at }) => applied_at instanceof Date));
        assert.deepEqual((await tablasPublicas()).rows.map(({ tablename }) => tablename), [
            'cajas', 'cajas_fisicas', 'categorias', 'combo_componentes', 'configuracion_negocio',
            'configuracion_smtp', 'correos_cierre', 'detalle_movimientos', 'detalle_movimientos_combos',
            'detalle_movimientos_modificadores', 'dispositivo_pruebas_usadas', 'dispositivos_pos',
            'dispositivos_pos_desafios', 'grupos_modificadores',
            'insumos', 'login_intentos', 'modificadores_opciones', 'movimientos', 'movimientos_insumos',
            'movimientos_pagos', 'movimientos_productos_directos', 'notificacion_destinatarios',
            'presentaciones_stock',
            'producto_grupos_modificadores', 'producto_lotes', 'productos', 'recetas',
            'schema_migrations', 'sesiones_admin', 'usuarios'
        ]);
        assert.equal((await pool.query('SELECT COUNT(*)::int AS total FROM configuracion_negocio')).rows[0].total, 0);

        await pg.query(`
            INSERT INTO productos (nombre, precio, costo, fecha_inicio_vigencia)
            VALUES ('Artículo', 0.1 + 0.2, 1.23456789, '2026-01-01 08:00:00-04')
        `);
        const resultado = 'SELECT precio, costo, fecha_inicio_vigencia FROM productos';
        assert.equal((await pg.query(resultado)).rows[0].precio, '0.3');
        process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
        const tenantId = randomUUID();
        const leido = await ejecutarConContextoTenant({
            tenantId, tenant: { tenant_id: tenantId, slug: 'nuevo-negocio' }, pool: pg
        }, () => getQuery(resultado));
        assert.deepEqual(leido, {
            precio: 0.3, costo: 1.23456789, fecha_inicio_vigencia: new Date('2026-01-01T12:00:00Z')
        });
        assert.equal(await ejecutarMigracionesEnPool(pool), 8);
        assert.deepEqual((await historial()).rows, aplicadas);

        const columnasNuevas = [
            'presentacion_id', 'cantidad_presentaciones', 'factor_base_snapshot',
            'nombre_presentacion_snapshot', 'movimiento_origen_id', 'stock_antes',
            'cpp_antes', 'conteo_envases_cerrados', 'conteo_sueltos_base',
            'conteo_factor_base_snapshot'
        ];
        const columnas = (await pool.query(
            "SELECT column_name FROM information_schema.columns WHERE table_name = 'movimientos_insumos'"
        )).rows.map((fila) => fila.column_name);
        assert.ok(columnasNuevas.every((nombre) => columnas.includes(nombre)));
        await pool.query(`
            ALTER TABLE movimientos_insumos DROP CONSTRAINT movimientos_insumos_tipo_ck;
            ALTER TABLE movimientos_insumos
                ADD CONSTRAINT movimientos_insumos_tipo_ck CHECK (tipo IN (
                    'inventario_inicial', 'compra', 'consumo_venta', 'merma',
                    'reingreso_anulacion', 'ajuste'
                ));
            ALTER TABLE movimientos_insumos
                DROP COLUMN presentacion_id, DROP COLUMN cantidad_presentaciones,
                DROP COLUMN factor_base_snapshot, DROP COLUMN nombre_presentacion_snapshot,
                DROP COLUMN movimiento_origen_id, DROP COLUMN stock_antes, DROP COLUMN cpp_antes,
                DROP COLUMN conteo_envases_cerrados, DROP COLUMN conteo_sueltos_base,
                DROP COLUMN conteo_factor_base_snapshot;
            DROP TABLE presentaciones_stock;
            DELETE FROM schema_migrations WHERE version = 8;
        `);
        assert.equal(await ejecutarMigracionesEnPool(pool), 8);
        assert.ok((await pool.query("SELECT to_regclass('presentaciones_stock') AS tabla")).rows[0].tabla);
        assert.ok((await pool.query(
            "SELECT column_name FROM information_schema.columns WHERE table_name = 'movimientos_insumos'"
        )).rows.some((fila) => fila.column_name === 'cpp_antes'));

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
        await pool.query('DELETE FROM cajas WHERE usuario_id = $1', [usuario.id]);
        await pool.query('DELETE FROM usuarios WHERE id = $1', [usuario.id]);
        assert.equal((await pool.query('SELECT creado_por FROM notificacion_destinatarios')).rows[0].creado_por, null);
    } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
        const codigo = /^[A-Z0-9]{5}$/.test(error.code) ? ` (${error.code})` : '';
        throw new Error(`Falló la verificación de migraciones PostgreSQL${codigo}.`);
    } finally {
        try {
            if (pg) await pg.end();
            await cerrarPoolsPostgres();
            if (creada) await admin.query(`DROP DATABASE ${base}`);
        } finally {
            await admin.end();
        }
    }
});
