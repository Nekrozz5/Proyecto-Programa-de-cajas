const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { VERSION_VIGENTE, prepararVersion, verificarHistorial, actualizar } = require('../fixtures/migrations');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant, enTransaccion } = require('../../server/repositories/db');
const {
    emitirAviso, resolverAviso, contarAvisos, listarAvisos, detalleAviso, marcarAvisosLeidos
} = require('../../server/repositories/avisos.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL temporal' };
const clave = { origen: 'stock', incidencia: 'insumo:1:episodio:1' };
const hecho = { ...clave, prioridad: 'alta', objetoId: '1' };

async function preparar(pool, tenantId = randomUUID()) {
    assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Ana', 'ana', '', 'admin'), ($1, 'Bruno', 'bruno', '', 'admin'),
               ($1, 'Caja', 'caja', '', 'user'), ($1, 'Dueña', 'prop', '', 'propietario'),
               ($1, 'Técnico', 'dev', '', 'developer')`, [tenantId]);
    await pool.query(`
        INSERT INTO insumos (nombre, unidad_medida) VALUES ('Dato privado', 'kg'), ('Otro', 'kg');
        INSERT INTO cajas_fisicas (nombre) VALUES ('Caja');
        INSERT INTO cajas (usuario_id, monto_inicial) VALUES (3, 0);
        INSERT INTO movimientos (caja_id, usuario_id, tipo, monto, metodo_pago, descripcion)
        VALUES (1, 3, 'ingreso', 12, 'efectivo', 'Datos de cliente')`);
    return { tenantId, id: 1, rol: 'admin' };
}

function prueba(nombre, ejecutar) {
    test(nombre, opciones, () => conBasesPostgres(['local'], async ({ local }) => {
        const admin = await preparar(local);
        return ejecutarConContextoTenant(contextoOperativo(local, 'local', admin.tenantId),
            () => ejecutar(local, admin));
    }));
}

test('v25 → v26 revierte un fallo y conserva el historial y el inventario al reintentar', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const historial = await prepararVersion(local, 25);
        await local.query("INSERT INTO insumos (nombre, unidad_medida, stock_actual) VALUES ('Café', 'kg', 8)");
        await assert.rejects(ejecutarMigracionesEnPool(local, async client => {
            await client.query('SELECT 1 FROM avisos_lecturas');
            throw new Error('Fallo tras v26');
        }), /Fallo tras v26/);
        assert.deepEqual(await verificarHistorial(local, 25), historial);
        assert.deepEqual((await local.query("SELECT to_regclass('avisos') AS a, to_regclass('avisos_lecturas') AS l")).rows,
            [{ a: null, l: null }]);
        await actualizar(local, historial);
        const completo = await verificarHistorial(local);
        assert.equal(completo[25].version, 26);
        await actualizar(local, completo);
        assert.deepEqual((await local.query('SELECT nombre, stock_actual::int AS stock FROM insumos')).rows,
            [{ nombre: 'Café', stock: 8 }]);
        assert.equal((await local.query('SELECT id FROM avisos')).rowCount, 0);
    }));

prueba('dos emisiones, lecturas independientes y resolución concurrente conservan el episodio', async (pool, ana) => {
    const bruno = { ...ana, id: 2 };
    const emisiones = await Promise.all([emitirAviso(hecho), emitirAviso(hecho)]);
    const id = emisiones[0].id;
    assert.equal(emisiones[1].id, id);
    assert.deepEqual(emisiones.map(e => e.creado).sort(), [false, true]);
    assert.equal((await pool.query('SELECT id FROM avisos')).rowCount, 1);
    const vista = (await contarAvisos(ana)).vista;
    const otra = (await contarAvisos(bruno)).vista;
    assert.deepEqual(await contarAvisos(ana), { vista, activos: 1, pendientes: 1 });
    const { aviso } = await detalleAviso(ana, { vista, id });
    assert.deepEqual(aviso, {
        id, origen: 'stock', prioridad: 'alta', titulo: 'Reposición de inventario',
        abiertoEn: (await pool.query('SELECT abierto_en FROM avisos')).rows[0].abierto_en.toISOString(),
        leidoEn: null, resueltoEn: null, pendiente: true, objeto: { tipo: 'insumo', id: '1' }
    });
    assert.equal((await contarAvisos(ana)).pendientes, 1);
    const leer = () => marcarAvisosLeidos(ana, { vista, ids: [id] });
    const lecturas = await Promise.all([leer(), leer()]);
    assert.deepEqual(lecturas.map(l => l.nuevasLecturas).sort(), [0, 1]);
    const fecha = (await detalleAviso(ana, { vista, id })).aviso.leidoEn;
    assert.ok(fecha);
    assert.deepEqual(await leer(), { vista, nuevasLecturas: 0 });
    assert.deepEqual(await contarAvisos(ana), { vista, activos: 1, pendientes: 0 });
    assert.deepEqual(await contarAvisos(bruno), { vista: otra, activos: 1, pendientes: 1 });
    assert.equal((await listarAvisos(bruno, { vista: otra, estado: 'pendientes' })).avisos[0].leidoEn, null);
    const [primera, segunda] = await Promise.all([resolverAviso(clave), resolverAviso(clave)]);
    assert.deepEqual(segunda, primera);
    assert.ok(primera.resueltoEn >= aviso.abiertoEn);
    assert.deepEqual(await resolverAviso(clave), primera);
    assert.deepEqual(await emitirAviso(hecho), { id, creado: false });
    assert.deepEqual(await contarAvisos(bruno), { vista: otra, activos: 0, pendientes: 0 });
    assert.deepEqual((await listarAvisos(ana, { vista })).avisos, []);
    const cerrados = await listarAvisos(ana, { vista, estado: 'resueltos' });
    assert.equal(cerrados.avisos[0].leidoEn, fecha);
    assert.equal(cerrados.avisos[0].resueltoEn, primera.resueltoEn);
    assert.equal((await detalleAviso(bruno, { vista: otra, id })).aviso.pendiente, false);
    assert.equal((await pool.query('SELECT usuario_id FROM avisos_lecturas')).rowCount, 1);
    assert.equal((await emitirAviso({ ...hecho, incidencia: 'insumo:1:episodio:2' })).creado, true);
    assert.deepEqual(await contarAvisos(ana), { vista, activos: 1, pendientes: 1 });
});

prueba('rechazos sin efectos, lote completo, filtros, objeto vigente y repetición', async (pool, admin) => {
    const { vista } = await contarAvisos(admin);
    await assert.rejects(emitirAviso({ ...hecho, origen: 'externo' }), { status: 400 });
    await assert.rejects(emitirAviso({ ...hecho, prioridad: 'urgente' }), { status: 400 });
    await assert.rejects(emitirAviso({ ...hecho, objetoId: '90' }), { status: 404 });
    await pool.query(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, monto, metodo_pago, categoria_contable)
        VALUES (1, 3, 'egreso', 5, 'efectivo', 'otro')`);
    await assert.rejects(emitirAviso({ ...hecho, origen: 'anulacion', objetoId: 2 }), { status: 404 });
    await assert.rejects(resolverAviso(clave), { status: 404 });
    await assert.rejects(enTransaccion(async () => {
        await emitirAviso(hecho);
        throw new Error('Fallo del productor');
    }), /Fallo del productor/);
    assert.equal((await pool.query('SELECT id FROM avisos')).rowCount, 0);
    const { id: uno } = await emitirAviso(hecho);
    const { id: dos } = await emitirAviso({ ...hecho, origen: 'vencimiento', prioridad: 'media', objetoId: 2 });
    const { id: tres } = await emitirAviso({ ...hecho, origen: 'descuento' });
    await assert.rejects(emitirAviso({ ...hecho, objetoId: 2 }), { status: 409 });
    await assert.rejects(emitirAviso({ ...hecho, prioridad: 'baja' }), { status: 409 });
    assert.deepEqual((await detalleAviso(admin, { vista, id: tres })).aviso.objeto, { tipo: 'venta', id: '1' });
    const pagina = await listarAvisos(admin, { vista, prioridad: 'alta', limite: 1 });
    assert.equal(pagina.siguiente, tres);
    const resto = await listarAvisos(admin, { vista, prioridad: 'alta', antesDe: tres });
    assert.deepEqual(resto.avisos.map(a => a.id), [uno]);
    assert.equal(resto.siguiente, null);
    assert.deepEqual((await listarAvisos(admin, { vista, origen: 'vencimiento' })).avisos.map(a => a.id), [dos]);
    for (const filtro of [{ estado: 'x' }, { limite: 51 }, { antesDe: '-1' }, { usuarioId: 2 }]) {
        await assert.rejects(listarAvisos(admin, { vista, ...filtro }), { status: 400 });
    }
    for (const ids of [[], [uno, null], ['1e2'], Array(51).fill(uno)]) {
        await assert.rejects(marcarAvisosLeidos(admin, { vista, ids }), { status: 400 });
    }
    await pool.query('UPDATE insumos SET activo = 0 WHERE id = 2');
    assert.deepEqual(await contarAvisos(admin), { vista, activos: 2, pendientes: 2 });
    await assert.rejects(detalleAviso(admin, { vista, id: dos }), { status: 404 });
    for (const id of [dos, '9999']) {
        await assert.rejects(marcarAvisosLeidos(admin, { vista, ids: [uno, id] }), { status: 404 });
    }
    await assert.rejects(enTransaccion(async () => {
        await marcarAvisosLeidos(admin, { vista, ids: [uno, tres] });
        await resolverAviso(clave);
        throw new Error('Fallo tras la lectura y el cierre');
    }), /Fallo tras la lectura y el cierre/);
    assert.deepEqual(await contarAvisos(admin), { vista, activos: 2, pendientes: 2 });
    assert.equal((await pool.query('SELECT aviso_id FROM avisos_lecturas')).rowCount, 0);
    const lotes = await Promise.all([[uno, tres, tres], [tres, uno]].map(ids => marcarAvisosLeidos(admin, { vista, ids })));
    assert.deepEqual(lotes.map(l => l.nuevasLecturas).sort(), [0, 2]);
    assert.deepEqual(await contarAvisos(admin), { vista, activos: 2, pendientes: 0 });
    assert.deepEqual((await pool.query('SELECT aviso_id FROM avisos_lecturas ORDER BY aviso_id')).rows,
        [{ aviso_id: uno }, { aviso_id: tres }]);
    await pool.query('UPDATE usuarios SET activo = 0 WHERE id = 1');
    await assert.rejects(contarAvisos(admin), { status: 403 });
});

test('acciones con sesión vigente, permisos y cambio de negocio con IDs iguales', opciones, async t => {
    const acciones = await import('../../server/actions/avisos.actions.js');
    const previas = ['SESSION_SECRET', 'TENANCY_MODE'].map(k => [k, process.env[k]]);
    t.after(() => {
        for (const [k, v] of previas) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
    process.env.SESSION_SECRET = randomUUID();
    process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
    let token;
    t.mock.method(require('next/headers'), 'cookies', async () => ({
        get: nombre => nombre === 'pos_session' && token ? { value: token } : undefined
    }));
    const rechazo = async (peticion, status) => {
        const respuesta = await peticion;
        assert.equal(respuesta.status, status);
        assert.equal(respuesta.ok, false);
        assert.equal(respuesta.data, null);
    };
    await conBasesPostgres(['control', 'norte', 'sur'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ norte: plan.norte.url, sur: plan.sur.url });
        await ejecutarMigracionesControl();
        const usuarios = {};
        for (const slug of ['norte', 'sur']) {
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: plan[slug].base });
            const admin = await preparar(pools[slug], tenant.tenant_id);
            usuarios[slug] = admin;
            const contexto = contextoOperativo(pools[slug], slug, admin.tenantId);
            assert.deepEqual(await ejecutarConContextoTenant(contexto, () => emitirAviso({
                ...hecho, prioridad: slug === 'norte' ? 'alta' : 'media'
            })), { id: '1', creado: true });
        }
        const sesion = (id, rol, slug = 'norte') => crearTokenSesion({
            ...usuarios[slug], id, rol, nombre: 'Prueba', deviceId: 1
        });
        await rechazo(acciones.contarAvisosAction(), 401);
        await pools.norte.query(`
            INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
            VALUES ($1, 'Caja', 'prueba', 'activo', 1)`, [usuarios.norte.tenantId]);
        token = await sesion(3, 'user');
        await rechazo(acciones.contarAvisosAction(), 403);
        await rechazo(acciones.marcarAvisosLeidosAction({ ids: ['1'] }), 403);
        for (const [id, rol] of [[4, 'propietario'], [5, 'developer'], [1, 'admin']]) {
            token = await sesion(id, rol);
            assert.equal((await acciones.contarAvisosAction()).data.pendientes, 1);
        }
        const { vista } = (await acciones.contarAvisosAction()).data;
        const lote = { vista, ids: ['1'] };
        await rechazo(acciones.marcarAvisosLeidosAction({ ...lote, usuarioId: 2 }), 400);
        await rechazo(acciones.listarAvisosAction({ vista, tenantId: usuarios.sur.tenantId }), 400);
        assert.equal((await acciones.marcarAvisosLeidosAction(lote)).data.nuevasLecturas, 1);
        token = await sesion(2, 'admin');
        await rechazo(acciones.marcarAvisosLeidosAction(lote), 409);
        assert.equal((await acciones.contarAvisosAction()).data.pendientes, 1);
        token = await sesion(1, 'admin', 'sur');
        await rechazo(acciones.listarAvisosAction({ vista }), 409);
        await rechazo(acciones.detalleAvisoAction({ vista, id: '1' }), 409);
        await rechazo(acciones.marcarAvisosLeidosAction(lote), 409);
        const sur = (await acciones.contarAvisosAction()).data;
        assert.deepEqual(sur, { vista: sur.vista, activos: 1, pendientes: 1 });
        assert.notEqual(sur.vista, vista);
        const pagina = (await acciones.listarAvisosAction({ vista: sur.vista })).data;
        assert.deepEqual(pagina.avisos.map(a => a.prioridad), ['media']);
        assert.doesNotMatch(JSON.stringify(pagina), /privado|episodio|cliente|objeto/);
        const detalle = (await acciones.detalleAvisoAction({ vista: sur.vista, id: '1' })).data;
        assert.equal(detalle.aviso.prioridad, 'media');
        assert.doesNotMatch(JSON.stringify(detalle), /privado|episodio|cliente/);
        await revocarSesionesAdministrativas(usuarios.sur.tenantId, 1);
        await rechazo(acciones.marcarAvisosLeidosAction({ vista: sur.vista, ids: ['1'] }), 401);
        assert.equal((await pools.sur.query('SELECT usuario_id FROM avisos_lecturas')).rowCount, 0);
    });
});
