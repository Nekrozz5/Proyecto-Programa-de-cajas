const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: esperar } = require('node:timers/promises');
const { conBasesPostgres } = require('../postgres-fixture');
const { VERSION_VIGENTE } = require('../fixtures/migrations');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { provisionarTenant } = require('../../database/provisionar-tenant');
const { crearTenant, obtenerTenantPorId, obtenerTenantPorSlug, listarTenantsActivos } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearCsrf, resumen, opcionesCookie } = require('../../server/lib/sesion-plataforma');
const altas = require('../../server/repositories/alta.repo');
const invitaciones = require('../../server/repositories/invitaciones.repo');

const permisos = ['sesion', 'negocios.leer', 'planes.leer', 'suscripciones.leer',
    'negocios.crear', 'planes.asignar', 'suscripciones.gestionar'];
const aleatorio = () => randomBytes(32).toString('hex');

async function laboratorio(t, ejecutar, { pruebas = false, https = false, actualizar = false } = {}) {
    const previo = process.env;
    const host = https ? 'panel.admicash.com' : 'panel.localhost:3000';
    const origen = (https ? 'https://' : 'http://') + host;
    process.env = {
        ...previo, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT',
        PORT: '3000', POS_E2E_BOUND_PORT: '3000', TENANT_HOST_SUFFIX: https ? 'admicash.com' : 'localhost',
        PANEL_HABILITADO: 'true', PANEL_ORIGEN: origen, TRUST_PROXY: String(https),
        PANEL_PROXY_SECRET: aleatorio(), PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio()
    };
    t.after(() => { process.env = previo; });
    await conBasesPostgres(['control', 'nueva', 'vecina', 'otra'], async (pools, plan) => {
        const { control } = pools;
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        if (actualizar) {
            await ejecutarMigracionesPlataforma({ suscripciones: true });
            assert.equal(await altas.disponible(), false);
        }
        await ejecutarMigracionesPlataforma({ altas: true, pruebas });
        assert.equal(await altas.disponible(), true);
        const actor = randomUUID();
        const token = aleatorio();
        await control.query(`
            INSERT INTO plataforma_identidad (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
            VALUES ($1,'titular','sintetico','activa',$2,'sintetico',1)
        `, [actor, permisos]);
        await control.query(`
            INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
            VALUES ($1,$2,clock_timestamp(),clock_timestamp())
        `, [resumen(origen, 'sesion', token), actor]);
        const cookie = opcionesCookie(origen, 'sesion').name + '=' + token;
        const cabeceras = new Headers({ host, origin: origen, cookie });
        if (https) {
            cabeceras.set('x-panel-ingress', process.env.PANEL_PROXY_SECRET);
            cabeceras.set('x-forwarded-proto', 'https');
        }
        t.mock.method(require('next/headers'), 'headers', async () => cabeceras);
        const csrf = crearCsrf(origen, 'sesion', token);
        const datos = { operacionId: randomUUID(), nombre: '  Negocio de ensayo ', slug: ' SuR-1 ',
            codigo: 'basico', version: 1, modalidad: 'pago', csrf };
        const id = { operacionId: datos.operacionId, csrf };
        await ejecutar({ ...pools, plan, actor, cabeceras, datos, id });
    });
}

function lanzar(plan, operacionId, destino = 'nueva') {
    const argumentos = ['scripts/procesar-altas.js', plan.control.base, operacionId];
    if (destino !== null) argumentos.push(plan[destino].base);
    const hijo = spawn(process.execPath, argumentos, {
        env: { NODE_ENV: 'test', POSTGRES_TEST_URL: process.env.POSTGRES_TEST_URL }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let salida = '';
    hijo.stdout.on('data', trozo => { salida += trozo; });
    hijo.stderr.on('data', trozo => { salida += trozo; });
    const fin = new Promise((resolve, reject) => {
        hijo.on('error', reject);
        hijo.once('close', (codigo, senal) => resolve({ codigo, senal, salida: salida.trim() }));
    });
    return { hijo, fin };
}

test('17.01 · revisión, reserva concurrente normalizada y mantenimiento aislado', async t => {
    await laboratorio(t, async ({ control, plan, datos, id, otra }) => {
        const opciones = await altas.opcionesAlta({ csrf: id.csrf });
        assert.equal(opciones.status, 200);
        assert.deepEqual(opciones.data, { prueba: false, planes: [
            { codigo: 'basico', version: 1, cupos: { usuarios: 3, terminales: 1 } },
            { codigo: 'estandar', version: 1, cupos: { usuarios: 10, terminales: 3 } },
            { codigo: 'premium', version: 1, cupos: { usuarios: 30, terminales: 10 } }
        ] });
        const revisar = await altas.revisarAlta(datos);
        assert.equal(revisar.data.slug, 'sur-1');
        assert.equal(revisar.data.nombre, 'Negocio de ensayo');
        assert.equal(revisar.data.etapa, 'revision');
        assert.equal((await altas.revisarAlta({ ...datos, slug: 'a'.repeat(55) })).status, 200);
        for (const cambio of [{ slug: ' PANEL ' }, { slug: 'a'.repeat(56) }, { slug: 'prueba;echo' },
            { base_fisica: plan.nueva.base }, { secreto_id: randomUUID() }, { database_secret_ref: 'ajena' },
            { comando: 'simular' }, { destinatario: 'prueba@example.invalid' },
            { nombre: '' }, { tenantId: randomUUID() }, { databaseName: 'ajena' }, { version: 0 },
            { modalidad: 'prueba', duracionDias: 366 }, { duracionDias: 1 }, { operacionId: 'invalido' }]) {
            assert.equal((await altas.confirmarAlta({ ...datos, ...cambio })).status, 400);
        }
        assert.equal((await altas.confirmarAlta({ ...datos, modalidad: 'prueba', duracionDias: 5 })).status, 503);
        assert.equal((await altas.confirmarAlta({ ...datos, version: 2 })).status, 409);
        assert.equal((await control.query('SELECT FROM control_tenants')).rowCount, 0);
        const centro = { ...datos, slug: 'CENTRO' };
        assert.equal((await altas.revisarAlta(centro)).data.etapa, 'revision');
        const anterior = await crearTenant({ nombre: 'Preexistente', slug: 'anterior', databaseName: 'negocio_centro' });
        assert.equal((await altas.confirmarAlta(centro)).status, 409);
        await ejecutarMigracionesPlataforma({ altas: true });
        assert.deepEqual(await obtenerTenantPorId(anterior.tenant_id), anterior);
        assert.deepEqual((await control.query('SELECT version FROM plataforma_migraciones ORDER BY version')).rows,
            [{ version: 1 }, { version: 2 }, { version: 3 }]);
        const intentos = [datos, { ...datos, slug: 'sur-1', operacionId: randomUUID() }];
        const respuestas = await Promise.all(intentos.map(altas.confirmarAlta));
        assert.deepEqual(respuestas.map(r => r.status).sort(), [200, 409]);
        const ganadora = intentos[respuestas.findIndex(r => r.ok)];
        const reserva = respuestas.find(r => r.ok).data;
        assert.equal((await control.query('SELECT FROM plataforma_altas')).rowCount, 1);
        assert.deepEqual((await altas.confirmarAlta(ganadora)).data, reserva);
        assert.deepEqual((await altas.consultarAlta({ tenantId: reserva.tenantId, csrf: id.csrf })).data, reserva);
        assert.equal((await altas.consultarAlta({ ...id, tenantId: anterior.tenant_id })).status, 400);
        for (const cambio of [{ nombre: 'Otro' }, { slug: 'otra' }, { codigo: 'premium' },
            { modalidad: 'prueba', duracionDias: 7 }]) {
            assert.equal((await altas.confirmarAlta({ ...ganadora, ...cambio })).status, 409);
        }
        assert.equal(await obtenerTenantPorSlug('sur-1'), null);
        assert.equal(await obtenerTenantPorId(reserva.tenantId), null);
        assert.deepEqual(await listarTenantsActivos(), [anterior]);
        await assert.rejects(provisionarTenant('sur-1'), /registrado y activo/);
        await assert.rejects(control.query("UPDATE control_tenants SET estado='activo' WHERE slug='sur-1'"));
        await assert.rejects(control.query(`
            INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
            VALUES ($1,1,'premium',1,$2)
        `, [reserva.tenantId, randomUUID()]));
        await ejecutarMigracionesPlataforma({ pruebas: true });
        await assert.rejects(control.query(`
            INSERT INTO plataforma_pruebas (tenant_id, operacion_id, inicio, duracion_dias, fin)
            VALUES ($1,$2,'2028-01-01',7,'2028-01-08')
        `, [anterior.tenant_id, reserva.operacionId]), /reservado/);
        assert.deepEqual((await control.query("SELECT estado, database_name FROM control_tenants WHERE slug='sur-1'")).rows,
            [{ estado: 'suspendido', database_name: 'negocio_sur_1' }]);
        assert.equal((await lanzar(plan, reserva.operacionId, 'control').fin).codigo, 1);
        const perdida = intentos[respuestas.findIndex(r => !r.ok)];
        const [aceptada, rechazada] = await Promise.all([
            lanzar(plan, ganadora.operacionId).fin, lanzar(plan, perdida.operacionId, 'otra').fin
        ]);
        assert.equal(aceptada.salida, 'incorporacion');
        assert.equal(rechazada.codigo, 1);
        assert.equal((await otra.query("SELECT to_regnamespace('ensayo_alta') AS marca")).rows[0].marca, null);
        assert.equal((await control.query('SELECT FROM plataforma_asignaciones')).rowCount, 1);
        assert.deepEqual(await obtenerTenantPorId(anterior.tenant_id), anterior);
    }, { actualizar: true });
});

test('17.01 · ingreso central, permisos, CSRF, revocación y rechazo sin escritura parcial', async t => {
    await laboratorio(t, async ({ control, cabeceras, datos, id }) => {
        const peticiones = [() => altas.opcionesAlta({ csrf: id.csrf }), () => altas.revisarAlta(datos),
            () => altas.confirmarAlta(datos), () => altas.consultarAlta(id), () => altas.reanudarAlta(id)];
        for (const campo of ['host', 'origin', 'x-panel-ingress', 'cookie']) {
            const valor = cabeceras.get(campo);
            cabeceras.set(campo, campo === 'host' ? 'tienda.admicash.com' : 'invalido');
            for (const pedir of peticiones) assert.equal((await pedir()).ok, false);
            cabeceras.set(campo, valor);
        }
        assert.equal((await altas.confirmarAlta({ ...datos, csrf: 'invalido' })).ok, false);
        const tenantId = randomUUID();
        const contexto = { tenantId, tenant: { tenant_id: tenantId, slug: 'vecino' } };
        for (const pedir of peticiones) assert.equal((await ejecutarConContextoTenant(contexto, pedir)).status, 403);
        for (const permiso of permisos.slice(1)) {
            await control.query('UPDATE plataforma_identidad SET permisos = $1', [permisos.filter(p => p !== permiso)]);
            assert.equal((await altas.confirmarAlta(datos)).status, 403);
            assert.equal((await altas.reanudarAlta(id)).status, 403);
        }
        await control.query('UPDATE plataforma_identidad SET permisos = $1', [permisos]);
        await control.query(`
            CREATE FUNCTION negar_auditoria() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'detalle confidencial'; END $$;
            CREATE TRIGGER ensayo_auditoria BEFORE INSERT ON plataforma_eventos
                FOR EACH ROW WHEN (NEW.operacion = 'altas.confirmar') EXECUTE FUNCTION negar_auditoria()
        `);
        const fallo = await altas.confirmarAlta(datos);
        assert.equal(fallo.status, 503);
        assert.doesNotMatch(JSON.stringify(fallo), /confidencial/);
        await control.query('UPDATE plataforma_sesiones SET revocada_en = clock_timestamp()');
        for (const pedir of peticiones) assert.equal((await pedir()).ok, false);
        assert.equal((await control.query('SELECT FROM plataforma_altas')).rowCount, 0);
        assert.equal((await control.query('SELECT FROM control_tenants')).rowCount, 0);
        const eventos = await control.query("SELECT * FROM plataforma_eventos WHERE operacion LIKE 'altas.%'");
        assert.ok(eventos.rows.some(e => e.motivo === 'permiso' && e.resultado === 'rechazado'));
        assert.doesNotMatch(JSON.stringify(eventos.rows), /confidencial|Negocio de ensayo|cookie|csrf/i);
    }, { https: true });
});

// Detener al hijo cuando ya confirmó el efecto operativo y todavía no
// confirmó su acuse. El bloqueo de prueba nunca se instala en la aplicación.
async function prepararCortes(control) {
    await control.query(`
        CREATE TABLE corte_ensayo (etapa TEXT);
        INSERT INTO corte_ensayo VALUES (NULL);
        CREATE FUNCTION cortar_avance() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.etapa <> OLD.etapa AND NEW.etapa = (SELECT etapa FROM corte_ensayo) THEN
                PERFORM pg_advisory_xact_lock(1701);
                RAISE EXCEPTION 'acuse perdido';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER ensayo_corte BEFORE UPDATE ON plataforma_altas
            FOR EACH ROW EXECUTE FUNCTION cortar_avance()
    `);
}

async function cortar(control, plan, id, etapa) {
    const bloqueo = await control.connect();
    await bloqueo.query('UPDATE corte_ensayo SET etapa = $1', [etapa]);
    await bloqueo.query('SELECT pg_advisory_lock(1701)');
    const { hijo, fin } = lanzar(plan, id.operacionId);
    try {
        const limite = Date.now() + 10000;
        let esperando;
        do {
            const { rowCount } = await bloqueo.query(`
                SELECT FROM pg_stat_activity WHERE datname = current_database()
                AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
            `);
            esperando = rowCount > 0;
            if (!esperando) await esperar(20);
        } while (!esperando && hijo.exitCode === null && Date.now() < limite);
        assert.ok(esperando, 'El proceso debe llegar al acuse de ' + etapa);
        const segundo = await lanzar(plan, id.operacionId, null).fin;
        assert.equal(segundo.salida, 'en_proceso');
    } finally {
        hijo.kill('SIGKILL');
        await fin;
        await bloqueo.query('SELECT pg_advisory_unlock(1701)');
        await bloqueo.query('UPDATE corte_ensayo SET etapa = NULL');
        bloqueo.release();
    }
    assert.equal((await fin).senal, 'SIGKILL');
}

async function comprobarVigencia(t, control, tenantId, prueba) {
    // 31 de enero en La Paz, 1 de febrero en UTC. Emular dentro de una
    // transacción privada el evento futuro del asistente, sin publicar el POS.
    const reloj = t.mock.method(Date, 'now', () => Date.parse('2028-02-01T03:59:00Z'));
    const cliente = await control.connect();
    const conteo = async () => (await cliente.query(`
        SELECT (SELECT count(*)::int FROM plataforma_suscripciones WHERE tenant_id = $1) AS pagos,
               ${prueba ? '(SELECT count(*)::int FROM plataforma_pruebas WHERE tenant_id = $1)' : '0'} AS pruebas
    `, [tenantId])).rows[0];
    try {
        await assert.rejects(altas.iniciarVigenciaAlta(cliente, tenantId));
        for (const confirmar of [false, true]) {
            await cliente.query('BEGIN');
            await cliente.query("UPDATE control_tenants SET estado = 'activo' WHERE tenant_id = $1", [tenantId]);
            const inicio = await altas.iniciarVigenciaAlta(cliente, tenantId);
            assert.equal(inicio.inicio, '2028-01-31');
            assert.equal(inicio.vencimiento, prueba ? '2028-02-07' : '2028-02-29');
            assert.deepEqual(await altas.iniciarVigenciaAlta(cliente, tenantId), inicio);
            assert.equal(await obtenerTenantPorId(tenantId), null);
            if (!confirmar) {
                await cliente.query('ROLLBACK');
                assert.deepEqual(await conteo(), { pagos: 0, pruebas: 0 });
            } else {
                await cliente.query("UPDATE control_tenants SET estado = 'suspendido' WHERE tenant_id = $1", [tenantId]);
                await cliente.query('COMMIT');
                assert.deepEqual(await conteo(), prueba ? { pagos: 0, pruebas: 1 } : { pagos: 1, pruebas: 0 });
                reloj.mock.mockImplementation(() => Date.parse('2028-02-10T12:00:00Z'));
                await cliente.query('BEGIN');
                await cliente.query("UPDATE control_tenants SET estado = 'activo' WHERE tenant_id = $1", [tenantId]);
                assert.deepEqual(await altas.iniciarVigenciaAlta(cliente, tenantId), inicio);
                await cliente.query('ROLLBACK');
                assert.equal((await cliente.query(`
                    SELECT FROM plataforma_eventos WHERE destino = $1 AND operacion = 'altas.vigencia'
                `, [tenantId])).rowCount, 1);
            }
        }
    } finally {
        reloj.mock.restore();
        await cliente.query('ROLLBACK');
        cliente.release();
    }
}

test('17.01 · cortes de proceso antes y después de migrar y configurar, recuperación y prueba única', { timeout: 45000 }, async t => {
    await laboratorio(t, async ({ control, nueva, vecina, plan, datos, id }) => {
        const vecino = await crearTenant({ nombre: 'Testigo', slug: 'vecina', databaseName: plan.vecina.base });
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ vecina: plan.vecina.url });
        assert.equal(await provisionarTenant('vecina'), VERSION_VIGENTE);
        const testigo = await obtenerTenantPorId(vecino.tenant_id);
        const perfil = async pool => (await pool.query('SELECT id, tenant_id, rol, pin_o_password FROM usuarios')).rows;
        const [original] = await perfil(vecina);
        const solicitud = { ...datos, modalidad: 'prueba', duracionDias: 7, codigo: 'estandar' };
        const [primera, segunda] = await Promise.all([altas.confirmarAlta(solicitud), altas.confirmarAlta(solicitud)]);
        assert.ok(primera.ok);
        assert.deepEqual(segunda, primera);
        const { tenantId } = primera.data;
        const progreso = async () => (await altas.consultarAlta(id)).data;
        const asignaciones = async () => (await control.query(`
            SELECT tenant_id, codigo, version, revision, operacion_id FROM plataforma_asignaciones
        `)).rows;
        await prepararCortes(control);
        assert.equal((await lanzar(plan, id.operacionId, 'vecina').fin).codigo, 1);
        await cortar(control, plan, id, 'base');
        assert.equal((await progreso()).etapa, 'registrada');
        assert.equal((await nueva.query('SELECT FROM ensayo_alta.base')).rowCount, 1);
        await cortar(control, plan, id, 'secreto');
        assert.equal((await progreso()).etapa, 'base');
        assert.equal((await nueva.query("SELECT to_regclass('schema_migrations') AS tabla")).rows[0].tabla, null);
        const secreto = async () => (await nueva.query('SELECT id, verificador FROM ensayo_alta.secreto')).rows;
        const [inicial] = await secreto();
        assert.ok(inicial);
        assert.equal((await lanzar(plan, id.operacionId, 'otra').fin).codigo, 1);
        await nueva.query(`
            CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP);
            CREATE FUNCTION fallar_migracion() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'simulacion privada'; END $$;
            CREATE TRIGGER averia BEFORE INSERT ON schema_migrations
                FOR EACH ROW WHEN (NEW.version = 2) EXECUTE FUNCTION fallar_migracion()
        `);
        const fallo = await lanzar(plan, id.operacionId).fin;
        assert.equal(fallo.codigo, 1);
        assert.doesNotMatch(fallo.salida, /simulacion|verificador|password/i);
        const interrumpida = await progreso();
        assert.equal(interrumpida.etapa, 'secreto');
        assert.equal(interrumpida.error, 'migracion');
        assert.equal(interrumpida.inicio, null);
        assert.equal((await nueva.query('SELECT FROM schema_migrations')).rowCount, 0);
        assert.equal((await nueva.query("SELECT to_regclass('usuarios') AS tabla")).rows[0].tabla, null);
        assert.deepEqual(await asignaciones(), []);
        assert.equal(await obtenerTenantPorId(tenantId), null);
        assert.equal((await lanzar(plan, id.operacionId).fin).codigo, 1);
        await nueva.query('ALTER TABLE schema_migrations DISABLE TRIGGER averia');
        assert.equal((await altas.reanudarAlta(id)).data.error, null);
        await cortar(control, plan, id, 'migrada');
        assert.equal((await progreso()).etapa, 'secreto');
        const historial = async () => (await nueva.query('SELECT * FROM schema_migrations ORDER BY version')).rows;
        const aplicado = await historial();
        assert.deepEqual(aplicado.map(f => f.version), Array.from({ length: VERSION_VIGENTE }, (_, i) => i + 1));
        assert.deepEqual(await perfil(nueva), []);
        await cortar(control, plan, id, 'configurada');
        assert.equal((await progreso()).etapa, 'migrada');
        const [tecnico] = await perfil(nueva);
        assert.equal(tecnico.id, original.id);
        assert.equal(tecnico.tenant_id, tenantId);
        assert.equal(tecnico.rol, 'developer');
        assert.ok(tecnico.pin_o_password === inicial.verificador);
        assert.deepEqual(await asignaciones(), []);
        assert.equal((await lanzar(plan, id.operacionId, null).fin).salida, 'incorporacion');
        const lista = await progreso();
        assert.equal(lista.etapa, 'incorporacion');
        assert.equal(lista.intentos, 6);
        assert.equal(lista.inicio, null);
        assert.equal(lista.vencimiento, null);
        await assert.rejects(control.query(`
            INSERT INTO plataforma_pruebas (tenant_id, operacion_id, inicio, duracion_dias, fin)
            VALUES ($1,$2,'2028-01-01',7,'2028-01-08')
        `, [tenantId, id.operacionId]), /prematura/);
        await assert.rejects(crearTenant({ nombre: 'Otra', slug: 'otra', databaseName: plan.nueva.base }), /reservada/);
        assert.deepEqual(lista.cupos, { usuarios: 10, terminales: 3 });
        assert.equal((await lanzar(plan, id.operacionId).fin).salida, 'incorporacion');
        assert.deepEqual((await altas.reanudarAlta(id)).data, lista);
        assert.deepEqual((await altas.confirmarAlta(solicitud)).data, lista);
        assert.deepEqual(await asignaciones(), [{ tenant_id: tenantId, codigo: 'estandar', version: 1,
            revision: 1, operacion_id: id.operacionId }]);
        assert.equal((await control.query('SELECT FROM plataforma_pruebas')).rowCount, 0);
        assert.equal((await nueva.query('SELECT FROM ensayo_alta.base')).rowCount, 1);
        assert.equal((await nueva.query('SELECT configurado FROM configuracion_negocio')).rows[0].configurado, 0);
        assert.deepEqual(await historial(), aplicado);
        assert.equal((await perfil(nueva)).length, 1);
        assert.ok((await perfil(nueva))[0].pin_o_password === tecnico.pin_o_password);
        assert.equal((await secreto()).length, 1);
        assert.ok((await secreto())[0].id === inicial.id && (await secreto())[0].verificador === inicial.verificador);
        const auditoria = (await control.query('SELECT * FROM plataforma_eventos WHERE correlacion = $1', [id.operacionId])).rows;
        assert.ok(auditoria.some(e => e.motivo === 'migracion' && e.resultado === 'rechazado'));
        assert.deepEqual(auditoria.filter(e => e.operacion === 'altas.incidencia').map(e => e.motivo).sort(),
            ['sin_acuse_1', 'sin_acuse_2', 'sin_acuse_4', 'sin_acuse_5']);
        assert.deepEqual(auditoria.filter(e => e.operacion === 'altas.procesar' && e.resultado === 'aceptado')
            .map(e => e.motivo).sort(), ['base', 'configurada', 'incorporacion', 'migrada', 'secreto']);
        assert.doesNotMatch(JSON.stringify([auditoria, lista]), /simulacion privada|verificador|password|\$2[aby]\$|pos_f3_/i);
        await comprobarVigencia(t, control, tenantId, true);
        assert.equal(await obtenerTenantPorId(tenantId), null);
        assert.deepEqual(await obtenerTenantPorId(vecino.tenant_id), testigo);
        assert.ok((await perfil(vecina))[0].pin_o_password === original.pin_o_password);
    }, { pruebas: true });
});

test('17.06 · caída al asignar, recuperación por referencia y entrega privada con acuse perdido', async t => {
    await laboratorio(t, async ({ control, nueva, plan, datos, id, cabeceras }) => {
        const { data: reserva } = await altas.confirmarAlta(datos);
        const recuperar = () => lanzar(plan, id.operacionId, null).fin;
        assert.deepEqual((await control.query('SELECT base_fisica, secreto_id, intentos FROM plataforma_altas')).rows,
            [{ base_fisica: null, secreto_id: null, intentos: 0 }]);
        assert.equal((await nueva.query("SELECT to_regnamespace('ensayo_alta') AS marca")).rows[0].marca, null);
        assert.equal((await recuperar()).codigo, 1, 'Sin destino reservado no se puede elegir uno al azar');
        await prepararCortes(control);
        await cortar(control, plan, id, 'incorporacion');
        const estado = async () => (await control.query(`
            SELECT a.etapa, a.intentos, a.error, a.inicio, a.vencimiento, t.estado, t.schema_version,
                (SELECT count(*)::int FROM plataforma_asignaciones) AS asignaciones,
                (SELECT count(*)::int FROM plataforma_suscripciones) AS vigencias
            FROM plataforma_altas a JOIN control_tenants t USING (tenant_id)
        `)).rows[0];
        const pendiente = { etapa: 'configurada', intentos: 1, error: null, inicio: null, vencimiento: null,
            estado: 'suspendido', schema_version: 0, asignaciones: 0, vigencias: 0 };
        assert.deepEqual(await estado(), pendiente);
        const recibo = async () => (await nueva.query(`
            SELECT u.id, u.tenant_id, u.rol, u.xmin::text AS escritura, s.id AS referencia,
                u.pin_o_password = s.verificador AS entregado
            FROM usuarios u JOIN ensayo_alta.secreto s USING (tenant_id)
        `)).rows;
        const tecnico = await recibo();
        assert.equal(tecnico.length, 1);
        assert.equal(tecnico[0].tenant_id, reserva.tenantId);
        assert.equal(tecnico[0].rol, 'developer');
        assert.equal(tecnico[0].entregado, true);
        assert.equal((await lanzar(plan, id.operacionId, 'otra').fin).codigo, 1);
        assert.deepEqual(await estado(), pendiente);
        assert.equal((await recuperar()).salida, 'incorporacion');
        assert.equal((await recuperar()).salida, 'incorporacion');
        assert.equal((await lanzar(plan, id.operacionId, 'otra').fin).codigo, 1);
        const preparada = { ...pendiente, etapa: 'incorporacion', intentos: 2, schema_version: VERSION_VIGENTE, asignaciones: 1 };
        assert.deepEqual(await estado(), preparada);
        assert.deepEqual(await recibo(), tecnico);
        assert.equal((await nueva.query('SELECT FROM invitaciones_primer_propietario')).rowCount, 0);
        assert.equal(await obtenerTenantPorId(reserva.tenantId), null);

        // El titular debe autorizar el mensaje después de la preparación.
        // Simulamos que el buzón lo recibió pero no pudo confirmar la entrega.
        const peticion = { method: 'POST', headers: cabeceras };
        const destinatario = 'inicial@example.invalid';
        const buzon = [];
        const entregar = async (base, mensaje) => {
            buzon.push({ base, mensaje });
            throw new Error('acuse privado perdido');
        };
        const emitir = () => invitaciones.gestionar(peticion, 'emitir', { ...id, destinatario }, entregar);
        const perdida = await emitir();
        assert.equal(perdida.status, 503);
        assert.equal(buzon.length, 1);
        const [{ base, mensaje }] = buzon;
        assert.equal(base, plan.control.base);
        assert.equal(mensaje.destinatario, destinatario);
        assert.equal(mensaje.enlace, 'http://sur-1.localhost:3000/activar');
        assert.ok(typeof mensaje.codigo === 'string' && mensaje.codigo.length > 20);
        const consultar = await invitaciones.gestionar(peticion, 'consultar', id, entregar);
        assert.deepEqual(consultar.data, { estado: 'vigente' });
        assert.equal((await emitir()).status, 409);
        assert.equal((await recuperar()).salida, 'incorporacion');
        assert.equal(buzon.length, 1);
        assert.deepEqual((await nueva.query(`
            SELECT tenant_id, operacion_id, usuario_id FROM invitaciones_primer_propietario
        `)).rows, [{ tenant_id: reserva.tenantId, operacion_id: id.operacionId, usuario_id: null }]);
        const eventos = (await control.query('SELECT * FROM plataforma_eventos')).rows;
        assert.deepEqual(eventos.filter(e => e.operacion === 'altas.incidencia').map(e => e.motivo), ['sin_acuse_1']);
        const publico = JSON.stringify([eventos, perdida, consultar, await altas.consultarAlta(id)]);
        for (const privado of [mensaje.codigo, destinatario, tecnico[0].referencia, 'acuse privado perdido', 'pos_f3_']) {
            assert.ok(!publico.includes(privado));
        }
        assert.deepEqual(await estado(), preparada);
        assert.deepEqual(await recibo(), tecnico);
    });
});

test('17.06 · recuperación ante un perfil técnico alterado sin reemplazarlo ni publicar', async t => {
    await laboratorio(t, async ({ control, nueva, plan, datos, id }) => {
        const { data: reserva } = await altas.confirmarAlta(datos);
        await prepararCortes(control);
        await cortar(control, plan, id, 'incorporacion');
        await nueva.query('UPDATE usuarios SET activo = 0 WHERE tenant_id = $1', [reserva.tenantId]);
        const recuperar = () => lanzar(plan, id.operacionId, null).fin;
        assert.equal((await recuperar()).codigo, 1);
        const { data: fallo } = await altas.consultarAlta(id);
        assert.equal(fallo.etapa, 'configurada');
        assert.equal(fallo.error, 'configuracion');
        assert.equal(fallo.intentos, 2);
        assert.deepEqual((await nueva.query('SELECT activo FROM usuarios')).rows, [{ activo: 0 }]);
        assert.equal((await control.query('SELECT FROM plataforma_asignaciones')).rowCount, 0);
        assert.equal(await obtenerTenantPorId(reserva.tenantId), null);
        assert.equal((await recuperar()).codigo, 1);
        assert.equal((await altas.consultarAlta(id)).data.intentos, 2);
        // Solo el laboratorio revierte la avería en el destino original.
        await nueva.query('UPDATE usuarios SET activo = 1 WHERE tenant_id = $1', [reserva.tenantId]);
        assert.equal((await altas.reanudarAlta(id)).data.error, null);
        assert.equal((await recuperar()).salida, 'incorporacion');
        assert.equal((await control.query("SELECT FROM plataforma_eventos WHERE operacion = 'altas.incidencia'")).rowCount, 1);
        assert.equal((await control.query('SELECT FROM plataforma_asignaciones')).rowCount, 1);
    });
});

test('17.06 · una referencia ajena no habilita preparación ni vigencia', async t => {
    await laboratorio(t, async ({ control, nueva, plan, datos, id }) => {
        const { data: reserva } = await altas.confirmarAlta(datos);
        const otraBase = 'pos_f3_' + randomBytes(10).toString('hex') + '_1';
        await control.query('UPDATE plataforma_altas SET base_fisica = $1, secreto_id = gen_random_uuid()', [otraBase]);
        assert.equal((await lanzar(plan, id.operacionId, null).fin).codigo, 1);
        assert.equal((await altas.consultarAlta(id)).data.intentos, 0);
        assert.equal((await nueva.query("SELECT to_regnamespace('ensayo_alta') AS marca")).rows[0].marca, null);
        await control.query('UPDATE plataforma_altas SET base_fisica = $1', [plan.nueva.base]);
        assert.equal((await lanzar(plan, id.operacionId).fin).salida, 'incorporacion');
        const client = await control.connect();
        try {
            await client.query('BEGIN');
            await client.query('UPDATE plataforma_altas SET base_fisica = $1', [otraBase]);
            await client.query("UPDATE control_tenants SET estado = 'activo' WHERE tenant_id = $1", [reserva.tenantId]);
            await assert.rejects(altas.iniciarVigenciaAlta(client, reserva.tenantId), /Incorporación pendiente/);
        } finally {
            await client.query('ROLLBACK');
            client.release();
        }
        assert.equal((await control.query('SELECT FROM plataforma_suscripciones')).rowCount, 0);
        assert.equal(await obtenerTenantPorId(reserva.tenantId), null);
    });
});

test('17.01 · pago sin extensión de pruebas y sin vigencia anticipada', async t => {
    await laboratorio(t, async ({ control, plan, datos, id }) => {
        const reserva = await altas.confirmarAlta(datos);
        assert.equal((await lanzar(plan, id.operacionId).fin).salida, 'incorporacion');
        assert.equal((await control.query('SELECT FROM plataforma_suscripciones')).rowCount, 0);
        await comprobarVigencia(t, control, reserva.data.tenantId, false);
        const suspendida = (await altas.consultarAlta(id)).data;
        assert.equal(suspendida.vencimiento, '2028-02-29');
        assert.equal(suspendida.activo, false);
        await control.query("UPDATE control_tenants SET estado = 'activo' WHERE tenant_id = $1", [reserva.data.tenantId]);
        assert.equal((await altas.consultarAlta(id)).data.activo, true);
    });
});

test('17.01 · una base ocupada y un secreto ajeno permanecen intactos', async t => {
    await laboratorio(t, async ({ control, nueva, otra, plan, datos, id }) => {
        await nueva.query('CREATE TABLE testigo (valor INTEGER PRIMARY KEY); INSERT INTO testigo VALUES (123)');
        await altas.confirmarAlta(datos);
        assert.equal((await lanzar(plan, id.operacionId).fin).codigo, 1);
        assert.equal((await altas.consultarAlta(id)).data.error, 'base');
        assert.deepEqual((await nueva.query('SELECT * FROM testigo')).rows, [{ valor: 123 }]);
        assert.equal((await nueva.query("SELECT to_regnamespace('ensayo_alta') AS marca")).rows[0].marca, null);
        const otraId = { operacionId: randomUUID(), csrf: id.csrf };
        const { data: reserva } = await altas.confirmarAlta({ ...datos, ...otraId, slug: 'otra' });
        await otra.query(`
            CREATE SCHEMA ensayo_alta;
            CREATE TABLE ensayo_alta.base (operacion_id UUID, tenant_id UUID, slug TEXT);
            CREATE TABLE ensayo_alta.secreto (id UUID, operacion_id UUID, tenant_id UUID, verificador TEXT)
        `);
        await otra.query("INSERT INTO ensayo_alta.base VALUES ($1,$2,'otra')", [otraId.operacionId, reserva.tenantId]);
        const ajeno = randomUUID();
        await otra.query("INSERT INTO ensayo_alta.secreto VALUES ($1,$2,$3,'inalterado')", [ajeno, id.operacionId, randomUUID()]);
        assert.equal((await lanzar(plan, otraId.operacionId, 'otra').fin).codigo, 1);
        assert.equal((await altas.consultarAlta(otraId)).data.error, 'secreto');
        assert.deepEqual((await otra.query('SELECT id, verificador FROM ensayo_alta.secreto')).rows,
            [{ id: ajeno, verificador: 'inalterado' }]);
        assert.equal((await otra.query("SELECT to_regclass('schema_migrations') AS tabla")).rows[0].tabla, null);
        assert.equal((await control.query('SELECT FROM plataforma_asignaciones')).rowCount, 0);
        assert.deepEqual(await listarTenantsActivos(), []);
    });
});
