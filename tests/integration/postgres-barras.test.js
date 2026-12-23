const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: esperar } = require('node:timers/promises');
const { conBasesPostgres, contextoOperativo, simularPeticionAccion } = require('../postgres-fixture');
const { prepararVersion, actualizar } = require('../fixtures/migrations');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { resolverCodigoBarras } = require('../../server/repositories/barras.repo');
const {
    crearProductoConInsumos, actualizarProducto, eliminarProducto, obtenerProductos
} = require('../../server/repositories/catalogo.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere PostgreSQL de prueba' };
const libre = (nombre, codigoBarras) => crearProductoConInsumos({
    tipoComposicion: 'libre', nombre, precio: 10, codigoBarras
});

test('dos altas sin código, omisión, reintento, retirada y distinción de mayúsculas', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        await ejecutarConContextoTenant(contextoOperativo(local), async () => {
            const a = await libre('A', '');
            const b = await libre('B');
            const codigos = async () => (await obtenerProductos()).map(p => p.codigo_barras);
            assert.deepEqual(await codigos(), [null, null]);
            await actualizarProducto(a.id, { codigoBarras: 'Ab' });
            await actualizarProducto(a.id, { codigoBarras: 'Ab' });
            await actualizarProducto(a.id, { precio: 12 });
            await actualizarProducto(b.id, { codigoBarras: 'ab' });
            assert.deepEqual(await codigos(), ['Ab', 'ab']);
            await assert.rejects(actualizarProducto(a.id, { codigoBarras: 123 }), { status: 400 });
            await assert.rejects(libre('Espacio', ' '), { status: 400 });
            await actualizarProducto(a.id, { codigoBarras: '' });
            await actualizarProducto(b.id, { codigoBarras: null });
            assert.deepEqual(await codigos(), [null, null]);
            const id = '9007199254740993';
            await local.query("INSERT INTO productos (id, nombre, precio) VALUES ($1, 'Grande', 2)", [id]);
            await actualizarProducto(id, { codigoBarras: '000000000000000000001' });
            assert.equal((await resolverCodigoBarras('000000000000000000001')).productoId, id);
        });
    }));

test('dos ediciones concurrentes dejan un ganador, el perdedor conserva precio, categoría y código', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        await ejecutarConContextoTenant(contextoOperativo(local), async () => {
            const productos = [await libre('A', 'A'), await libre('B', 'B')];
            // Retener ambas escrituras hasta observar dos conexiones esperando en la base.
            const bloqueo = await local.connect();
            let pendientes;
            let esperando = 0;
            try {
                await bloqueo.query('BEGIN');
                await bloqueo.query('LOCK TABLE productos IN SHARE MODE');
                pendientes = Promise.allSettled(productos.map(p =>
                    actualizarProducto(p.id, { precio: 20, categoria: 'Nueva ' + p.nombre, codigoBarras: '000123' })
                ));
                const limite = Date.now() + 5000;
                do {
                    const { rows } = await bloqueo.query(`
                        SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND relation = 'productos'::regclass
                          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                    `);
                    esperando = rows.length;
                    if (esperando === 2) break;
                    await esperar(10);
                } while (Date.now() < limite);
            } finally {
                await bloqueo.query('ROLLBACK');
                bloqueo.release();
            }
            const resultados = await pendientes;
            assert.equal(esperando, 2);
            assert.equal(resultados.filter(r => r.status === 'fulfilled').length, 1);
            const perdedor = resultados.findIndex(r => r.status === 'rejected');
            assert.equal(resultados[perdedor].reason.status, 409);
            assert.match(resultados[perdedor].reason.message, /código de barras/i);
            const ganador = productos[1 - perdedor];
            const filas = await obtenerProductos();
            const antes = filas.find(p => p.id === productos[perdedor].id);
            assert.deepEqual([antes.precio, antes.categoria, antes.codigo_barras], [10, '', antes.nombre]);
            const despues = filas.find(p => p.id === ganador.id);
            assert.deepEqual([despues.precio, despues.categoria, despues.codigo_barras],
                [20, 'Nueva ' + ganador.nombre, '000123']);
            assert.deepEqual((await local.query('SELECT nombre FROM categorias')).rows, [{ nombre: 'Nueva ' + ganador.nombre }]);
        });
    }));

test('un fallo de receta o una colisión con una baja revierte el alta completa', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        await ejecutarConContextoTenant(contextoOperativo(local), async () => {
            const baja = await libre('Anterior', '000123');
            await eliminarProducto(baja.id);
            await local.query("INSERT INTO insumos (nombre, unidad_medida) VALUES ('Base', 'unidades')");
            const receta = { nombre: 'Nueva', precio: 5, categoria: 'Temporal', tipoComposicion: 'receta',
                insumosReceta: [{ insumoId: 1, cantidad: 1 }, { insumoId: 99, cantidad: 1 }] };
            await assert.rejects(crearProductoConInsumos({ ...receta, codigoBarras: '123' }), /99 no existe/);
            await assert.rejects(crearProductoConInsumos({ ...receta, codigoBarras: '000123',
                insumosReceta: [receta.insumosReceta[0]] }), { status: 409 });
            assert.deepEqual((await local.query('SELECT nombre, codigo_barras, activo FROM productos')).rows,
                [{ nombre: 'Anterior', codigo_barras: '000123', activo: 0 }]);
            assert.equal((await local.query('SELECT FROM recetas')).rowCount, 0);
            assert.equal((await local.query('SELECT FROM categorias')).rowCount, 0);
            const alta = await crearProductoConInsumos({ ...receta, codigoBarras: '123',
                insumosReceta: [receta.insumosReceta[0]] });
            await assert.rejects(actualizarProducto(alta.id, { codigoBarras: 'nuevo', precio: 11,
                insumosReceta: [{ insumoId: 1, cantidad: 2 }, { insumoId: 99, cantidad: 1 }] }), /99 no existe/);
            const [intacto] = await obtenerProductos();
            assert.deepEqual([intacto.codigo_barras, intacto.precio, intacto.receta.length, intacto.receta[0].cantidad_requerida],
                ['123', 5, 1, 1]);
        });
    }));

test('lectura de combo valida fecha, cupo y consumo conjunto del mismo insumo', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        await ejecutarConContextoTenant(contextoOperativo(local), async () => {
            await local.query("INSERT INTO insumos (nombre, unidad_medida, stock_actual) VALUES ('Base', 'unidades', 3)");
            const a = await crearProductoConInsumos({ nombre: 'A', precio: 3, tipoComposicion: 'unitario', insumoUnitarioId: '1' });
            const b = await crearProductoConInsumos({ nombre: 'B', precio: 5, tipoComposicion: 'receta',
                insumosReceta: [{ insumoId: '1', cantidad: 2 }], codigoBarras: 'REC' });
            assert.equal((await resolverCodigoBarras('REC')).productoId, b.id);
            const combo = await crearProductoConInsumos({ nombre: 'Par', precio: 7, tipoComposicion: 'combo',
                codigoBarras: 'PAR', limiteMaximoActivo: true, limiteUnidadesTotal: 1,
                componentesCombo: [a, b].map(p => ({ productoId: p.id, cantidad: 1 })) });
            const leer = () => resolverCodigoBarras('PAR');
            assert.deepEqual(await leer(), { estado: 'agregar', cantidad: 1, productoId: combo.id, codigoBarras: 'PAR' });
            await local.query('UPDATE insumos SET stock_actual = 2 WHERE id = 1');
            assert.deepEqual(await leer(), { estado: 'no_disponible' });
            await local.query('UPDATE insumos SET stock_actual = 3 WHERE id = 1');
            await local.query('UPDATE productos SET limite_unidades_restante = 0 WHERE id = $1', [combo.id]);
            assert.deepEqual(await leer(), { estado: 'no_disponible' });
            await actualizarProducto(combo.id, { fechaFinVigencia: '2000-01-01T00:00:00Z' });
            assert.deepEqual(await leer(), { estado: 'fuera_de_vigencia' });
        });
    }));

test('sesión y catálogo por negocio con los mismos IDs, lectura mínima, opciones y bajas', opciones, t =>
    conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        // Solo se sustituye la invalidación de vistas de Next fuera del servidor.
        t.mock.method(require('next/cache'), 'revalidatePath', () => {});
        const {
            crearProductoAction, actualizarProductoAction, eliminarProductoAction, resolverCodigoBarrasAction: leer
        } = await import('../../server/actions/catalogo.actions.js');
        const secreto = process.env.SESSION_SECRET;
        process.env.SESSION_SECRET = randomBytes(32).toString('hex');
        t.after(() => {
            if (secreto === undefined) delete process.env.SESSION_SECRET;
            else process.env.SESSION_SECRET = secreto;
        });
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url });
        await ejecutarMigracionesControl();
        const solicitar = simularPeticionAccion(t, 'uno');
        const tenants = { uno: randomUUID(), dos: randomUUID() };
        const token = (slug, rol) => crearTokenSesion({
            tenantId: tenants[slug], id: rol === 'user' ? 2 : 1, nombre: rol, rol, deviceId: 1
        });
        for (const [slug, id] of Object.entries(tenants)) {
            await pools.control.query(`INSERT INTO control_tenants (tenant_id, slug, nombre, database_name)
                VALUES ($1, $2, $2, $3)`, [id, slug, plan[slug].base]);
            const pool = pools[slug];
            const historial = slug === 'uno' ? await prepararVersion(pool, 29) : null;
            if (!historial) await ejecutarMigracionesEnPool(pool);
            await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
                VALUES ($1, 'Admin', 'admin', 'admin', ''), ($1, 'Caja', 'caja', 'user', '')`, [id]);
            await pool.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
                VALUES ($1, 'Caja', 'sintética', 'activo', 1)`, [id]);
            await pool.query("INSERT INTO insumos (nombre, unidad_medida, stock_actual) VALUES ('Base', 'unidades', 3)");
            solicitar(slug, await token(slug, 'admin'));
            if (historial) {
                const fallo = await leer('000123');
                assert.equal(fallo.status, 503);
                assert.equal(fallo.data, null);
                assert.doesNotMatch(fallo.error, /codigo_barras|column|productos/);
                await actualizar(pool, historial);
                assert.deepEqual((await leer('000123')).data, { estado: 'desconocido' });
            }
            const alta = await crearProductoAction({ nombre: slug, precio: 15, tipoComposicion: 'unitario',
                insumoUnitarioId: '1', codigoBarras: '000123' });
            assert.equal(alta.data?.id, '1');
        }
        await pools.dos.query(`
            INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño', 1);
            INSERT INTO modificadores_opciones (grupo_id, nombre) VALUES (1, 'Mediano');
            INSERT INTO producto_grupos_modificadores VALUES (1, 1);
        `);
        const simple = { estado: 'agregar', codigoBarras: '000123', productoId: '1', cantidad: 1 };
        solicitar('uno');
        assert.equal((await leer('000123')).status, 401);
        const cajero = await token('uno', 'user');
        solicitar('dos', cajero);
        assert.equal((await leer('000123')).status, 401);
        solicitar('uno', cajero);
        assert.equal((await leer({ codigoBarras: '000123', tenantId: tenants.dos })).status, 400);
        assert.equal((await leer(123)).status, 400);
        assert.equal((await actualizarProductoAction({ productoId: '1', codigoBarras: '123' })).status, 403);
        assert.deepEqual((await leer('000123')).data, simple);
        assert.deepEqual((await leer('123')).data, { estado: 'desconocido' });
        solicitar('uno', await token('uno', 'admin'));
        const producto = { tipoComposicion: 'libre', nombre: 'Otro', precio: 7, codigoBarras: '123' };
        assert.equal((await crearProductoAction(producto)).data.id, '2');
        assert.deepEqual((await leer('123')).data, { ...simple, productoId: '2', codigoBarras: '123' });
        assert.equal((await eliminarProductoAction({ productoId: '1' })).ok, true);
        assert.deepEqual((await leer('000123')).data, { estado: 'inactivo' });
        const conflicto = await actualizarProductoAction({ productoId: '2', codigoBarras: '000123' });
        assert.equal(conflicto.status, 409);
        assert.equal(conflicto.data, null);
        assert.doesNotMatch(conflicto.error, /uno|dos|000123|productos_codigo_barras_uq/);
        const reventa = await crearProductoAction({ nombre: 'Reventa', precio: 9, codigoBarras: '000123',
            tipoComposicion: 'unitario', insumoNuevo: { nombre: 'Temporal', unidadMedida: 'unidades',
                stockInicial: 2, costoPorUnidad: 3, stockSeguridad: 1 } });
        assert.equal(reventa.status, 409);
        assert.deepEqual((await pools.uno.query('SELECT nombre FROM insumos')).rows, [{ nombre: 'Base' }]);
        assert.equal((await pools.uno.query('SELECT FROM movimientos_insumos')).rowCount, 0);
        assert.equal((await leer('123')).data.productoId, '2');
        solicitar('dos', await token('dos', 'user'));
        assert.deepEqual((await leer('000123')).data, { ...simple, estado: 'seleccionar_opciones' });
        await pools.dos.query('UPDATE modificadores_opciones SET activo = 0 WHERE id = 1');
        assert.deepEqual((await leer('000123')).data, { estado: 'no_disponible' });
        await pools.dos.query('UPDATE grupos_modificadores SET activo = 0 WHERE id = 1');
        assert.deepEqual((await leer('000123')).data, simple);
        await pools.dos.query('UPDATE insumos SET stock_actual = NULL WHERE id = 1');
        assert.deepEqual((await leer('000123')).data, { estado: 'no_disponible' });
        await pools.dos.query('UPDATE insumos SET stock_actual = 0 WHERE id = 1');
        assert.deepEqual((await leer('000123')).data, { estado: 'no_disponible' });
        await pools.dos.query("UPDATE dispositivos_pos SET estado = 'revocado', revocado_en = now() WHERE id = 1");
        assert.equal((await leer('000123')).status, 401);
    }));
