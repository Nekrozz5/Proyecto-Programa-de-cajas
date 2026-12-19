const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const {
    reconciliarAvisosVencimientos, contarAvisos, listarAvisos, detalleAviso, marcarAvisosLeidos, emitirAviso
} = require('../../server/repositories/avisos.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL temporal' };
const antesDeMedianoche = () => new Date('2026-12-20T03:59:59Z');
const despuesDeMedianoche = () => new Date('2026-12-20T04:00:00Z');

async function preparar(pool, tenantId = randomUUID()) {
    await ejecutarMigracionesEnPool(pool);
    await pool.query(`
        INSERT INTO configuracion_negocio (id, usa_vencimiento) VALUES (1, 1)
        ON CONFLICT (id) DO UPDATE SET usa_vencimiento = EXCLUDED.usa_vencimiento`);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Ana', 'ana', '', 'admin'), ($1, 'Caja', 'caja', '', 'user')`, [tenantId]);
    return { tenantId, id: 1, rol: 'admin' };
}

function prueba(nombre, ejecutar) {
    test(nombre, opciones, () => conBasesPostgres(['local'], async ({ local }) => {
        const admin = await preparar(local);
        return ejecutarConContextoTenant(contextoOperativo(local, 'local', admin.tenantId),
            () => ejecutar(local, admin, { vista: `${admin.tenantId}:${admin.id}` }));
    }));
}

const inventario = async pool => ({
    insumos: (await pool.query('SELECT * FROM insumos ORDER BY id')).rows,
    kardex: (await pool.query('SELECT * FROM movimientos_insumos ORDER BY id')).rows
});

prueba('reconcilia la ventana y el cambio de día sin duplicar ni mover existencias', async (pool, admin, entrada) => {
    await pool.query(`
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, fecha_vencimiento, activo) VALUES
            ('Borde', 'kg', 3.125, '2026-12-21', 1), ('Fuera', 'kg', 2, '2026-12-22', 1),
            ('Hoy', 'kg', 1, '2026-12-19', 1), ('Ayer', 'kg', 4, '2026-12-18', 1),
            ('Sin fecha', 'kg', 3, NULL, 1), ('Agotado', 'kg', 0, '2026-12-19', 1),
            ('Fecha imposible', 'kg', 1, '2026-02-30', 1), ('Inactivo', 'kg', 2, '2026-12-19', 0)`);
    const inicial = await inventario(pool);
    const revision = (reloj = antesDeMedianoche) => reconciliarAvisosVencimientos(admin, entrada, { ventanaDias: 2, reloj });
    const listar = async estado => (await listarAvisos(admin, { ...entrada, origen: 'vencimiento', estado })).avisos;
    await pool.query('UPDATE configuracion_negocio SET usa_vencimiento = 0 WHERE id = 1');
    assert.deepEqual(await revision(), {
        ...entrada, habilitado: false, diaLocal: '2026-12-19', ventanaDias: 2,
        revisados: 0, abiertos: 0, resueltos: 0, siguiente: null
    });
    await pool.query('UPDATE configuracion_negocio SET usa_vencimiento = 1 WHERE id = 1');

    const [primera, segunda] = await Promise.all([revision(), revision()]);
    assert.deepEqual([primera.abiertos, segunda.abiertos].sort(), [0, 3]);
    for (const resultado of [primera, segunda]) {
        assert.deepEqual({ ...resultado, abiertos: 3 }, {
            ...entrada, habilitado: true, diaLocal: '2026-12-19', ventanaDias: 2,
            revisados: 5, abiertos: 3, resueltos: 0, siguiente: null
        });
    }
    assert.equal((await revision()).abiertos, 0);
    const activos = await listar('activos');
    assert.deepEqual(activos.map(({ vencimiento, prioridad }) => [vencimiento.fecha, vencimiento.estado, prioridad]), [
        ['2026-12-18', 'vencido', 'alta'], ['2026-12-19', 'hoy', 'alta'], ['2026-12-21', 'proximo', 'media']
    ]);
    const [ayer, hoy, borde] = activos;
    const { aviso } = await detalleAviso(admin, { ...entrada, id: borde.id });
    assert.deepEqual(aviso.objeto, { tipo: 'insumo', id: '1' });
    assert.deepEqual(aviso.vencimiento, {
        fecha: '2026-12-21', estado: 'proximo', nombre: 'Borde', existencia: 3.125, unidad: 'kg'
    });
    await marcarAvisosLeidos(admin, { ...entrada, ids: [hoy.id] });
    const diaSiguiente = await revision(despuesDeMedianoche);
    assert.deepEqual([diaSiguiente.diaLocal, diaSiguiente.abiertos, diaSiguiente.resueltos], ['2026-12-20', 2, 1]);
    const nuevos = await listar('activos');
    assert.deepEqual(nuevos.map(({ vencimiento, pendiente }) => [vencimiento.fecha, vencimiento.estado, pendiente]), [
        ['2026-12-19', 'vencido', true], ['2026-12-22', 'proximo', true],
        ['2026-12-18', 'vencido', true], ['2026-12-21', 'proximo', true]
    ]);
    const resueltos = await listar('resueltos');
    assert.deepEqual(resueltos.map(({ id, leidoEn }) => [id, Boolean(leidoEn)]), [[hoy.id, true]]);
    assert.deepEqual(await inventario(pool), inicial);

    await pool.query("UPDATE insumos SET fecha_vencimiento = '2026-12-20' WHERE id = 1");
    await pool.query('UPDATE insumos SET stock_actual = 0 WHERE id = 4');
    const editado = await inventario(pool);
    const cambio = await revision(despuesDeMedianoche);
    assert.deepEqual([cambio.abiertos, cambio.resueltos], [1, 2]);
    assert.deepEqual((await listar('resueltos')).map(({ id }) => id), [ayer.id, hoy.id, borde.id]);
    const antesDeApagar = await listar('activos');
    await pool.query('UPDATE configuracion_negocio SET usa_vencimiento = 0 WHERE id = 1');
    const apagado = await revision(despuesDeMedianoche);
    assert.deepEqual([apagado.habilitado, apagado.abiertos, apagado.resueltos], [false, 0, 3]);
    assert.deepEqual(await listar('activos'), []);
    assert.equal((await revision(despuesDeMedianoche)).revisados, 0);
    await pool.query('UPDATE configuracion_negocio SET usa_vencimiento = 1 WHERE id = 1');
    assert.equal((await revision(despuesDeMedianoche)).abiertos, 3);
    const reactivados = await listar('activos');
    assert.equal(reactivados.length, 3);
    assert.ok(reactivados.every(({ id, pendiente }) => pendiente && antesDeApagar.every(previo => previo.id !== id)));
    assert.deepEqual(await inventario(pool), editado);
});

prueba('revierte una apertura y una resolución si otra incidencia de la página falla', async (pool, admin, entrada) => {
    await pool.query(`
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, fecha_vencimiento) VALUES
            ('Primero', 'kg', 3, '2026-12-19'), ('Segundo', 'kg', 1, '2026-12-19'), ('Tercero', 'kg', 4, NULL)`);
    await emitirAviso({
        origen: 'vencimiento', objetoId: '1', prioridad: 'media', incidencia: 'vencimiento:auto:1:2026-12-19:proximo:0'
    });
    await emitirAviso({
        origen: 'vencimiento', objetoId: '3', prioridad: 'alta', incidencia: 'vencimiento:auto:2:2026-12-19:hoy:0'
    });
    const avisos = async () => (await pool.query('SELECT * FROM avisos ORDER BY id')).rows;
    const antes = await avisos();
    const stock = await inventario(pool);
    await assert.rejects(reconciliarAvisosVencimientos(admin, entrada, { reloj: antesDeMedianoche }), { status: 409 });
    assert.deepEqual(await avisos(), antes);
    assert.deepEqual(await inventario(pool), stock);
});

prueba('pagina 50 insumos y rechaza continuar con el día anterior', async (pool, admin, entrada) => {
    await pool.query(`
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, fecha_vencimiento)
        SELECT 'Insumo ' || n, 'kg', 1, '2026-12-19' FROM generate_series(1, 51) n`);
    const primera = await reconciliarAvisosVencimientos(admin, entrada, { reloj: antesDeMedianoche });
    assert.deepEqual([primera.revisados, primera.abiertos, primera.siguiente], [50, 50, '50']);
    const cursor = { ...entrada, despuesDe: primera.siguiente, diaLocal: primera.diaLocal };
    await assert.rejects(reconciliarAvisosVencimientos(admin, cursor, { reloj: despuesDeMedianoche }), { status: 409 });
    await assert.rejects(reconciliarAvisosVencimientos(admin, { ...cursor, diaLocal: undefined }), { status: 400 });
    assert.deepEqual(await contarAvisos(admin), { ...entrada, activos: 50, pendientes: 50 });
    const ultima = await reconciliarAvisosVencimientos(admin, cursor, { reloj: antesDeMedianoche });
    assert.deepEqual([ultima.revisados, ultima.abiertos, ultima.siguiente], [1, 1, null]);
    assert.deepEqual(await contarAvisos(admin), { ...entrada, activos: 51, pendientes: 51 });
});

test('la acción exige sesión, rol y vista del negocio aunque los IDs coincidan', opciones, async t => {
    const { reconciliarAvisosVencimientosAction: reconciliar } = await import('../../server/actions/vencimientos.actions.js');
    const previas = ['SESSION_SECRET', 'TENANCY_MODE'].map(clave => [clave, process.env[clave]]);
    t.after(() => {
        for (const [clave, valor] of previas) {
            if (valor === undefined) delete process.env[clave];
            else process.env[clave] = valor;
        }
    });
    process.env.SESSION_SECRET = randomUUID();
    process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
    let token;
    t.mock.method(require('next/headers'), 'cookies', async () => ({
        get: nombre => nombre === 'pos_session' && token ? { value: token } : undefined
    }));

    await conBasesPostgres(['control', 'norte', 'sur'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ norte: plan.norte.url, sur: plan.sur.url });
        await ejecutarMigracionesControl();
        const usuarios = {};
        for (const slug of ['norte', 'sur']) {
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: plan[slug].base });
            usuarios[slug] = await preparar(pools[slug], tenant.tenant_id);
            await pools[slug].query(`
                INSERT INTO insumos (nombre, unidad_medida, stock_actual, fecha_vencimiento)
                VALUES ($1, 'kg', 1, '2000-01-01')`, [slug]);
        }
        const entradaNorte = { vista: `${usuarios.norte.tenantId}:1` };
        const entradaSur = { vista: `${usuarios.sur.tenantId}:1` };
        const rechaza = async (datos, status) => {
            const resultado = await reconciliar(datos);
            assert.deepEqual([resultado.ok, resultado.data, resultado.status], [false, null, status]);
        };
        await rechaza(entradaNorte, 401);
        await pools.norte.query(`
            INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
            VALUES ($1, 'Caja', 'prueba', 'activo', 1)`, [usuarios.norte.tenantId]);
        token = await crearTokenSesion({ ...usuarios.norte, id: 2, rol: 'user', deviceId: 1 });
        await rechaza(entradaNorte, 403);
        token = await crearTokenSesion(usuarios.norte);
        await rechaza({ ...entradaNorte, tenantId: usuarios.sur.tenantId }, 400);
        await rechaza({ ...entradaNorte, ventanaDias: 0 }, 400);
        await rechaza(entradaSur, 409);
        assert.equal((await pools.norte.query('SELECT id FROM avisos')).rowCount, 0);
        assert.equal((await pools.sur.query('SELECT id FROM avisos')).rowCount, 0);
        assert.equal((await reconciliar(entradaNorte)).data.abiertos, 1);
        token = await crearTokenSesion(usuarios.sur);
        await rechaza(entradaNorte, 409);
        assert.equal((await pools.sur.query('SELECT id FROM avisos')).rowCount, 0);
        assert.equal((await reconciliar(entradaSur)).data.abiertos, 1);
        for (const slug of ['norte', 'sur']) {
            assert.deepEqual((await pools[slug].query('SELECT tenant_id, id, insumo_id FROM avisos')).rows,
                [{ tenant_id: usuarios[slug].tenantId, id: '1', insumo_id: '1' }]);
        }
    });
});
