const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, enTransaccion, getQuery } = require('../../server/repositories/db');
const { consultarHistorial } = require('../../server/repositories/auditoria.repo');
const { crearUsuarioConPermiso, borrarUsuarioConPermiso, cambiarPasswordConPermiso,
    actualizarPermisoFiscalUsuario } = require('../../server/repositories/auth.repo');
const { reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');
const { registrarCompraInsumo, corregirCompraInsumo } = require('../../server/repositories/inventario.repo');
const { crearTokenSesion } = require('../../server/lib/sesion');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL aislado' };

async function preparar(pool, slug = 'uno') {
    const contexto = contextoOperativo(pool, slug);
    await ejecutarMigracionesEnPool(pool);
    await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        SELECT $1, rol, rol, 'dato-privado', rol
        FROM unnest(ARRAY['propietario','admin','user','developer']) rol`, [contexto.tenantId]);
    await pool.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
        VALUES ($1, 'Terminal', 'sintetica', 'activo', 1)`, [contexto.tenantId]);
    await pool.query(`INSERT INTO cajas_fisicas (nombre) VALUES ('Principal');
        INSERT INTO cajas (usuario_id, monto_inicial, estado, fecha_cierre, historial_reaperturas)
        VALUES (3, 100, 'cerrada', now(), 'nota privada heredada')`);
    return contexto;
}

test('sesión, roles y dos negocios con los mismos IDs locales en la acción de historial', opciones, async t => {
    const { consultarHistorialAction } = await import('../../server/actions/auditoria.actions.js');
    let token;
    t.mock.method(require('next/headers'), 'cookies', async () => ({
        get: nombre => nombre === 'pos_session' && token ? { value: token } : undefined
    }));
    const secreto = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = randomUUID();
    t.after(() => {
        if (secreto === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = secreto;
    });
    await conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url });
        await ejecutarMigracionesControl();
        async function ingresar(tenantId, rol, id) {
            token = await crearTokenSesion({ tenantId, id, rol, nombre: rol, deviceId: 1 });
        }
        async function denegado(status, filtros) {
            const respuesta = await consultarHistorialAction(filtros);
            assert.equal(respuesta.status, status);
            assert.equal(respuesta.ok, false);
            assert.equal(respuesta.data, null);
        }
        await denegado(401);
        for (const slug of ['uno', 'dos']) {
            const contexto = await preparar(pools[slug], slug);
            const { tenantId } = contexto;
            await pools.control.query(`INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
                VALUES ($1, $2, $2, $3)`, [tenantId, slug, plan[slug].base]);
            await ejecutarConContextoTenant(contexto, async () => {
                await assert.rejects(reabrirCajaConPermiso(3, 1, 'rechazada'), /Permiso/);
                const carrera = await Promise.allSettled([
                    reabrirCajaConPermiso(2, 1, slug), reabrirCajaConPermiso(2, 1, slug)
                ]);
                assert.equal(carrera.filter(r => r.status === 'fulfilled').length, 1);
                assert.match(carrera.find(r => r.status === 'rejected').reason.message, /abierto/);
                await assert.rejects(reabrirCajaConPermiso(2, 1, 'repetida'), /abierto/);
            });
            await ingresar(tenantId, 'user', 3);
            await denegado(403, { rol: 'admin' });
            for (const [rol, id] of [['propietario', 1], ['admin', 2], ['developer', 4]]) {
                await ingresar(tenantId, rol, id);
                const respuesta = await consultarHistorialAction();
                assert.equal(respuesta.ok, true, respuesta.error);
                const { eventos, cobertura } = respuesta.data;
                assert.equal(eventos.length, 1);
                assert.deepEqual(eventos[0], {
                    id: 'eventos_auditoria:1', origen: 'eventos_auditoria', idOrigen: '1',
                    instante: cobertura[0].primerEvento, tipo: 'reapertura', entidad: 'cajas', entidadId: '1',
                    actorId: '2', autorizadorId: null, motivo: slug, resultado: 'confirmado'
                });
                assert.deepEqual(await consultarHistorialAction(), respuesta);
            }
            for (const filtros of [{ tenantId }, { usuarioId: -1 }, { limite: 101 }, { tipo: 'todos' },
                { desde: '2026-02-29' }, { desde: '2026-05-02', hasta: '2026-05-01' }, { cursor: {} }]) {
                await denegado(400, filtros);
            }
            await pools[slug].query('UPDATE sesiones_admin SET revocada_en = now() WHERE usuario_id = 4');
            await denegado(401);
        }
    });
});

test('usuarios: rechazo, rollback, concurrencia, repetición y bitácora mínima', opciones, async () => {
    await conBasesPostgres(['uno'], async ({ uno }) => {
        const contexto = await preparar(uno);
        const sesion = { tenantId: contexto.tenantId, id: 1, rol: 'propietario' };
        await ejecutarConContextoTenant(contexto, async () => {
            const consultar = () => consultarHistorial(sesion);
            await assert.rejects(crearUsuarioConPermiso(3, 'Otro', '4632', 'user'), /Permiso/);
            await assert.rejects(enTransaccion(async () => {
                await crearUsuarioConPermiso(1, 'Revertido', '4632', 'user');
                assert.equal((await consultar()).eventos.length, 1);
                assert.equal((await uno.query('SELECT id FROM eventos_auditoria')).rowCount, 0);
                throw new Error('revertir');
            }), /revertir/);
            assert.equal(await getQuery("SELECT 1 FROM usuarios WHERE nombre = 'Revertido'"), undefined);
            await actualizarPermisoFiscalUsuario(2, 999, false);
            assert.deepEqual((await consultar()).eventos, []);
            const id = await crearUsuarioConPermiso(2, 'Otro', '4632', 'user');
            await assert.rejects(crearUsuarioConPermiso(2, 'Otro', '4632', 'user'), /Ya existe/);
            await assert.rejects(cambiarPasswordConPermiso(id, id, '7853', '1234'), /incorrecto/);
            await cambiarPasswordConPermiso(id, id, '7853', '4632');
            await cambiarPasswordConPermiso(2, id, '7853');
            await Promise.all([1, 2].map(actor => actualizarPermisoFiscalUsuario(actor, id, false)));
            await actualizarPermisoFiscalUsuario(2, id, false);
            await actualizarPermisoFiscalUsuario(1, id, true);
            const bajas = await Promise.allSettled([1, 2].map(actor => borrarUsuarioConPermiso(actor, id)));
            assert.equal(bajas.filter(r => r.status === 'fulfilled').length, 1);
            await assert.rejects(borrarUsuarioConPermiso(1, id), /inactivo/);
            const { eventos } = await consultar();
            assert.deepEqual(eventos.map(e => e.tipo).sort(), ['alta_usuario', 'baja_usuario',
                'cambio_credencial', 'permiso_fiscal_deshabilitado', 'permiso_fiscal_habilitado']);
            assert.equal(eventos.find(e => e.tipo === 'cambio_credencial').actorId, String(id));
            assert.equal(eventos.find(e => e.tipo === 'alta_usuario').actorId, '2');
            assert.ok(eventos.every(e => e.entidadId === String(id) && e.motivo === null));
            assert.doesNotMatch(JSON.stringify(eventos), /4632|7853|Otro|password|dato-privado/);
            assert.deepEqual(await getQuery(`SELECT count(*)::int AS filas FROM eventos_auditoria
                WHERE antes IS NULL AND despues IS NULL AND motivo IS NULL`), { filas: 5 });
            assert.deepEqual(await getQuery('SELECT activo FROM usuarios WHERE id = $1', [id]), { activo: 0 });
        });
    });
});

test('una anulación y una corrección conservan el actor y no duplican sus asientos', opciones, async () => {
    await conBasesPostgres(['uno'], async ({ uno }) => {
        const contexto = await preparar(uno);
        await ejecutarConContextoTenant(contexto, async () => {
            await reabrirCajaConPermiso(1, 1, 'Reconteo');
            await uno.query(`INSERT INTO movimientos (caja_id, usuario_id, tipo, monto, metodo_pago, cliente_nit_ci)
                VALUES (1, 3, 'ingreso', 8, 'efectivo', 'privado');
                INSERT INTO insumos (nombre, unidad_medida) VALUES ('Harina', 'g')`);
            await anularMovimientoConPermiso(2, 1, 'Doble registro');
            await assert.rejects(anularMovimientoConPermiso(2, 1, 'Repetida'), /ya fue anulado/);
            await registrarCompraInsumo(1, 10, 20, 'Compra', 'Proveedor privado', { usuarioId: 1 });
            const datos = { insumoId: 1, compraId: 1, cantidadNueva: 8, costoNuevo: 16,
                motivo: 'Error de cantidad', usuarioId: 2 };
            await corregirCompraInsumo(datos);
            await assert.rejects(corregirCompraInsumo(datos), /ya fue corregida/);
            const { eventos } = await consultarHistorial({ tenantId: contexto.tenantId, rol: 'admin', id: 2 },
                { usuarioId: 2 });
            assert.deepEqual(eventos.map(e => [e.id, e.tipo, e.entidadId, e.actorId, e.autorizadorId, e.motivo]), [
                ['movimientos_insumos:2', 'correccion_compra', '1', '2', null, 'Error de cantidad'],
                ['eventos_auditoria:2', 'anulacion', '1', '2', null, 'Doble registro']
            ]);
            assert.doesNotMatch(JSON.stringify(eventos), /privado|antes|despues/);
        });
    });
});

test('paginación entre fuentes y microsegundos, día boliviano, operador y aprobador', opciones, async () => {
    await conBasesPostgres(['uno'], async ({ uno }) => {
        const contexto = await preparar(uno);
        const usuario = { tenantId: contexto.tenantId, rol: 'admin', id: 2 };
        await uno.query(`INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, motivo, ocurrido_en)
            VALUES ('cajas', 1, 'reapertura', 2, 'Anterior', '2026-12-01 03:59:59.999999+00'),
                   ('cajas', 1, 'reapertura', 2, 'Primera', '2026-12-01 04:00:00+00'),
                   ('cajas', 1, 'reapertura', 2, 'Segunda', '2026-12-01 04:00:00+00'),
                   ('cajas', 1, 'reapertura', 2, 'PIN 9876', '2026-12-01 04:00:00.000001+00'),
                   ('cajas', 1, 'reapertura', 2, 'Siguiente', '2026-12-02 04:00:00+00'),
                   ('movimientos', 2, 'descuento_supervisado', 3, 'Promoción', '2026-12-01 04:00:00+00');
            INSERT INTO movimientos (caja_id, usuario_id, tipo, monto, metodo_pago, estado, fecha_anulacion)
            VALUES (1, 3, 'ingreso', 8, 'efectivo', 'anulado', '2026-12-01 04:00:00+00'),
                   (1, 3, 'ingreso', 8, 'efectivo', 'completado', NULL)`);
        await uno.query(`INSERT INTO autorizaciones_descuento (id, tenant_id, operador_id, aprobador_id,
                version_pin, caja_id, reapertura, dispositivo_id, clave_venta, huella_solicitud, huella_catalogo,
                bruto_centavos, descuento_centavos, motivo, expira_en, consumida_en, movimiento_id)
            SELECT gen_random_uuid(), $1, 3, 1, gen_random_uuid(), 1, 0, 1, gen_random_uuid(), 'privada',
                'privada', 1000, 200, 'Promoción', now(), instante, movimiento
            FROM (VALUES ('2026-12-01 04:00:00+00'::timestamptz, 2), (NULL, NULL)) v(instante, movimiento)`,
        [contexto.tenantId]);
        await ejecutarConContextoTenant(contexto, async () => {
            const dia = { desde: '2026-12-01', hasta: '2026-12-01' };
            const eventos = [];
            let cursor = null;
            do {
                const pagina = await consultarHistorial(usuario, { ...dia, limite: 1, cursor });
                if (!cursor) {
                    assert.deepEqual(pagina.cobertura.find(c => c.tipo === 'reapertura'), {
                        origen: 'eventos_auditoria', tipo: 'reapertura', primerEvento: '2026-12-01T03:59:59.999999Z'
                    });
                }
                eventos.push(...pagina.eventos);
                cursor = pagina.siguienteCursor;
                assert.ok(eventos.length <= 5);
            } while (cursor);
            assert.deepEqual(eventos.map(e => e.id), [
                'eventos_auditoria:4', 'movimientos:1', 'eventos_auditoria:3',
                'eventos_auditoria:2', 'autorizaciones_descuento:2'
            ]);
            assert.equal(eventos[0].instante, '2026-12-01T04:00:00.000001Z');
            assert.equal(eventos[0].motivo, null);
            assert.equal(eventos[1].actorId, null);
            assert.equal(eventos[4].actorId, '3');
            assert.equal(eventos[4].autorizadorId, '1');
            assert.equal(eventos[4].motivo, 'Promoción');
            for (const usuarioId of ['1', 3]) {
                const pagina = await consultarHistorial(usuario, { tipo: 'descuento_autorizado', usuarioId });
                assert.deepEqual(pagina.eventos, [eventos[4]]);
            }
            assert.deepEqual((await consultarHistorial(usuario, { ...dia, tipo: 'reapertura' })).eventos
                .map(e => e.idOrigen), ['4', '3', '2']);
        });
    });
});
