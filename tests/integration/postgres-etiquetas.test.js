const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: esperar } = require('node:timers/promises');
const { conBasesPostgres, contextoOperativo, simularPeticionAccion } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { prepararEtiquetas, asignarCodigos } = require('../../server/repositories/etiquetas.repo');
const { resolverCodigoBarras } = require('../../server/repositories/barras.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere PostgreSQL de prueba' };
const item = (productoId, copias = 1) => ({ productoId, copias, generarCodigo: true });
const mixto = { productos: [{ productoId: '1', copias: 2 }, item('2')], incluirPrecio: true };
const dosNuevos = { productos: [item('2'), item('3')] };
const confirmar = plan => ({ revision: plan.revision, pendientes: plan.asignacionesPendientes.map(p => p.productoId) });
const filas = async pool => (await pool.query('SELECT * FROM productos ORDER BY id')).rows;

async function iniciar(pool) {
    await ejecutarMigracionesEnPool(pool);
    await pool.query(`INSERT INTO productos (nombre, precio, codigo_barras, activo) VALUES
        ('Café', 12.50, '000123', 1), ('Té', 0, NULL, 1), ('Jugo', 7, NULL, 1),
        ('Anterior', 4, 'POS-2', 0), ('Comercial', 5, '95010938', 1)`);
}

function conCatalogo(fn) {
    return conBasesPostgres(['local'], async ({ local }) => {
        await iniciar(local);
        const contexto = contextoOperativo(local);
        return ejecutarConContextoTenant(contexto, () => fn(local, contexto.tenantId));
    });
}

test('vista previa de solo lectura, baja reservada, reintento y lectura de cada copia', opciones, () =>
    conCatalogo(async (pool, tenant) => {
        const antes = await filas(pool);
        const plan = await prepararEtiquetas(mixto, tenant);
        assert.equal(plan.estado, 'requiere_asignacion');
        assert.deepEqual(plan.etiquetas, []);
        assert.deepEqual(plan.asignacionesPendientes, [{ productoId: '2', codigoBarras: 'POS-2-1' }]);
        assert.deepEqual(await filas(pool), antes);
        const listo = await asignarCodigos(mixto, confirmar(plan), tenant);
        assert.equal(listo.estado, 'listas');
        assert.equal(listo.totalCopias, 3);
        assert.deepEqual(listo.etiquetas, [
            { productoId: '1', nombre: 'Café', precioCentavos: 1250, codigoBarras: '000123', copias: 2, simbologia: 'CODE128' },
            { productoId: '2', nombre: 'Té', precioCentavos: 0, codigoBarras: 'POS-2-1', copias: 1, simbologia: 'CODE128' }
        ]);
        const version = async () => (await pool.query('SELECT xmin::text FROM productos WHERE id = 2')).rows;
        const persistida = await version();
        assert.deepEqual(await asignarCodigos(mixto, confirmar(plan), tenant), listo);
        assert.deepEqual(await prepararEtiquetas(mixto, tenant), listo);
        assert.deepEqual(await version(), persistida);
        for (const p of listo.etiquetas) {
            for (let i = 0; i < p.copias; i++) {
                assert.deepEqual(await resolverCodigoBarras(p.codigoBarras), {
                    estado: 'agregar', cantidad: 1, productoId: p.productoId, codigoBarras: p.codigoBarras
                });
            }
        }
        antes[1].codigo_barras = 'POS-2-1';
        assert.deepEqual(await filas(pool), antes);
        for (const tabla of ['movimientos', 'movimientos_insumos']) {
            assert.equal((await pool.query(`SELECT FROM ${tabla}`)).rowCount, 0);
        }
    }));

test('rechaza el lote completo ante formato, baja, exceso, cambios de precio, código o reserva', opciones, () =>
    conCatalogo(async (pool, tenant) => {
        const plan = await prepararEtiquetas(dosNuevos, tenant);
        const antes = await filas(pool);
        for (const [segundo, status] of [
            [{ ...item('5'), simbologia: 'EAN8' }, 400], [item('4'), 409], [item('99'), 404], [item('3', 1000), 400],
            [item('3', 2), 409]
        ]) {
            await assert.rejects(asignarCodigos({ productos: [item('2'), segundo] }, confirmar(plan), tenant), { status });
        }
        assert.deepEqual(await filas(pool), antes);
        assert.equal((await prepararEtiquetas({ productos: [item('5')] }, tenant)).etiquetas[0].simbologia, 'CODE128');
        await pool.query('UPDATE productos SET precio = 1 WHERE id = 2');
        await assert.rejects(asignarCodigos(dosNuevos, confirmar(plan), tenant), { status: 409 });
        const nuevo = await prepararEtiquetas(dosNuevos, tenant);
        await pool.query("UPDATE productos SET codigo_barras = 'POS-3' WHERE id = 5");
        await assert.rejects(asignarCodigos(dosNuevos, confirmar(nuevo), tenant), { status: 409 });
        const revisado = await prepararEtiquetas(dosNuevos, tenant);
        assert.equal(revisado.asignacionesPendientes[1].codigoBarras, 'POS-3-1');
        await pool.query("UPDATE productos SET codigo_barras = 'POS-2-1' WHERE id = 2");
        await assert.rejects(asignarCodigos(dosNuevos, confirmar(revisado), tenant), { status: 409 });
        assert.deepEqual((await filas(pool)).map(p => p.codigo_barras), ['000123', 'POS-2-1', null, 'POS-2', 'POS-3']);
    }));

async function esperarBloqueo(cliente, cantidad) {
    const limite = Date.now() + 5000;
    do {
        const { rows } = await cliente.query(`SELECT DISTINCT pid FROM pg_locks
            WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND relation = 'productos'::regclass`);
        if (rows.length === cantidad) return true;
        await esperar(10);
    } while (Date.now() < limite);
    return false;
}

test('dos confirmaciones concurrentes del mismo lote recuperan exactamente el mismo resultado', opciones, () =>
    conCatalogo(async (pool, tenant) => {
        const previa = confirmar(await prepararEtiquetas(dosNuevos, tenant));
        const bloqueo = await pool.connect();
        let resultados, esperando;
        try {
            await bloqueo.query('BEGIN');
            await bloqueo.query('LOCK TABLE productos IN EXCLUSIVE MODE');
            resultados = Promise.all([1, 2].map(() => asignarCodigos(dosNuevos, previa, tenant)));
            esperando = await esperarBloqueo(bloqueo, 2);
        } finally {
            await bloqueo.query('ROLLBACK');
            bloqueo.release();
        }
        const [a, b] = await resultados;
        assert.equal(esperando, true);
        assert.equal(a.estado, 'listas');
        assert.deepEqual(a, b);
        assert.deepEqual(a.etiquetas.map(p => p.codigoBarras), ['POS-2-1', 'POS-3']);
    }));

test('un editor toma el segundo código entre la lectura y el UPDATE y se revierte todo el lote', opciones, () =>
    conCatalogo(async (pool, tenant) => {
        const previa = confirmar(await prepararEtiquetas(dosNuevos, tenant));
        const editor = await pool.connect();
        let resultado, esperando;
        try {
            await editor.query('BEGIN');
            // Permite el bloqueo de filas y la planificación pero detiene la escritura.
            await editor.query('LOCK TABLE productos IN SHARE MODE');
            resultado = assert.rejects(asignarCodigos(dosNuevos, previa, tenant), { status: 409 });
            esperando = await esperarBloqueo(editor, 1);
            await editor.query("UPDATE productos SET codigo_barras = 'POS-3' WHERE id = 5");
            await editor.query('COMMIT');
        } finally {
            editor.release(true);
        }
        await resultado;
        assert.equal(esperando, true);
        assert.deepEqual((await filas(pool)).map(p => p.codigo_barras), ['000123', null, null, 'POS-2', 'POS-3']);
    }));

test('acciones autenticadas, aislamiento con IDs iguales, sesión revocada y lectura de caja', opciones, t =>
    conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        t.mock.method(require('next/cache'), 'revalidatePath', () => {});
        const { prepararEtiquetasAction: preparar, asignarCodigosAction: asignar } =
            await import('../../server/actions/etiquetas.actions.js');
        const { resolverCodigoBarrasAction: leer } = await import('../../server/actions/catalogo.actions.js');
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
        const roles = ['admin', 'propietario', 'developer', 'user'];
        const token = (slug, rol) => crearTokenSesion({
            tenantId: tenants[slug], id: 1 + roles.indexOf(rol), nombre: rol, rol, deviceId: 1
        });
        for (const [slug, id] of Object.entries(tenants)) {
            await pools.control.query(`INSERT INTO control_tenants (tenant_id, slug, nombre, database_name)
                VALUES ($1, $2, $2, $3)`, [id, slug, plan[slug].base]);
            const pool = pools[slug];
            await iniciar(pool);
            for (const rol of roles) {
                await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
                    VALUES ($1, $2, $2, $2, '')`, [id, rol]);
            }
            await pool.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
                VALUES ($1, 'Caja', 'sintética', 'activo', 1)`, [id]);
        }
        await pools.dos.query("INSERT INTO productos (id, nombre, precio) VALUES (99, 'Solo B', 9)");
        assert.equal((await preparar(mixto)).status, 401);
        const admin = await token('uno', 'admin');
        solicitar('dos', admin);
        assert.equal((await preparar(mixto)).status, 401);
        solicitar('uno', admin);
        assert.equal((await preparar({ productos: [item('99')] })).status, 404);
        const entrada = { ...mixto, tenantId: tenants.dos, productos: [
            mixto.productos[0], { ...item('2'), precio: 999, nombre: 'Falso', codigoBarras: '999' }
        ] };
        const propuesta = await preparar(entrada);
        assert.equal(propuesta.ok, true);
        const previa = confirmar(propuesta.data);
        solicitar('dos', await token('dos', 'propietario'));
        assert.equal((await asignar(entrada, previa)).status, 409);
        assert.equal((await filas(pools.dos))[1].codigo_barras, null);
        solicitar('uno', await token('uno', 'user'));
        assert.equal((await preparar(mixto)).status, 403);
        assert.equal((await asignar(mixto, previa)).status, 403);
        solicitar('uno', admin);
        await pools.uno.query('UPDATE sesiones_admin SET revocada_en = now() WHERE usuario_id = 1');
        assert.equal((await asignar(mixto, previa)).status, 401);
        solicitar('uno', await token('uno', 'developer'));
        const listo = await asignar(entrada, previa);
        assert.equal(listo.data.estado, 'listas');
        assert.deepEqual(listo.data.etiquetas[1], { productoId: '2', nombre: 'Té', precioCentavos: 0,
            codigoBarras: 'POS-2-1', copias: 1, simbologia: 'CODE128' });
        solicitar('uno', await token('uno', 'user'));
        assert.equal((await leer('POS-2-1')).data.productoId, '2');
        solicitar('dos', await token('dos', 'user'));
        assert.deepEqual((await leer('POS-2-1')).data, { estado: 'desconocido' });
    }));
