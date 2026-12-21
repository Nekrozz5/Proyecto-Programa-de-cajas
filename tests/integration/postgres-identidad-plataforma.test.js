const test = require('node:test');
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { spawn } = require('node:child_process');
const { generateSync } = require('otplib');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearUsuario } = require('../../server/repositories/auth.repo');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearTokenSesion, verificarTokenSesion } = require('../../server/lib/sesion');
const { aleatorio } = require('../../server/lib/sesion-plataforma');
const { prepararAltaPrivada, consultarConSesionPlataforma } = require('../../server/repositories/identidad-plataforma.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL aislado' };
const origen = 'https://panel.ejemplo.test';
const nombre = '__Host-admicash_panel';
const credenciales = { usuario: 'titular.prueba', password: aleatorio() };
const invitacion = aleatorio();
const alta = base => ({ ...credenciales, origen, base, invitacion });

function configurar(plan) {
    Object.assign(process.env, {
        CONTROL_DATABASE_URL: plan.control.url, TENANCY_MODE: 'AWS_MULTI_TENANT',
        PANEL_HABILITADO: 'true', PANEL_ORIGEN: origen, TENANT_HOST_SUFFIX: 'ejemplo.test',
        PANEL_PROXY_SECRET: aleatorio(), TRUST_PROXY: 'true', CLIENT_IP_HEADER: 'x-real-ip',
        SESSION_SECRET: aleatorio(), PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio()
    });
}

function cli(datos) {
    return new Promise((resolve, reject) => {
        const hijo = spawn(process.execPath, ['scripts/inicializar-plataforma.js'], { stdio: 'pipe' });
        let salida = '';
        hijo.stdout.on('data', parte => { salida += parte; });
        hijo.stderr.on('data', parte => { salida += parte; });
        hijo.on('error', reject);
        hijo.on('close', estado => {
            if (salida && salida.trim() !== 'No se pudo preparar la inscripción privada.') {
                return reject(new Error('El CLI emitió una salida inesperada.'));
            }
            resolve(estado);
        });
        hijo.stdin.end(JSON.stringify(datos));
    });
}

test('control limpio, reversión completa, reintento, CLI concurrente y renovación privada', opciones, () =>
    conBasesPostgres(['control'], async ({ control }, plan) => {
        configurar(plan);
        await assert.rejects(ejecutarMigracionesPlataforma(), /preparada/);
        await ejecutarMigracionesControl();
        await control.query('CREATE TABLE plataforma_eventos (id integer)');
        await assert.rejects(ejecutarMigracionesPlataforma(), { code: '42P07' });
        const { rows: [estado] } = await control.query(`SELECT to_regclass('plataforma_migraciones') AS historial,
            to_regclass('plataforma_identidad') AS cuenta`);
        assert.deepEqual(estado, { historial: null, cuenta: null });
        await control.query('ALTER TABLE plataforma_eventos RENAME TO conflicto_sintetico');
        await ejecutarMigracionesPlataforma();
        const datos = alta(plan.control.base);
        assert.deepEqual((await Promise.all([cli(datos), cli(datos)])).sort(), [0, 1]);
        assert.equal((await control.query('SELECT 1 FROM plataforma_identidad')).rowCount, 1);
        assert.equal((await control.query("SELECT 1 FROM plataforma_eventos WHERE operacion='alta'")).rowCount, 2);
        const renovar = { ...datos, invitacion: aleatorio() };
        assert.equal(await prepararAltaPrivada(renovar, true), false);
        await control.query("UPDATE plataforma_retos SET expira_en=now() WHERE fase='alta'");
        assert.equal(await prepararAltaPrivada(datos, true), false);
        assert.equal(await prepararAltaPrivada(renovar, true), true);
        await assert.rejects(control.query("UPDATE plataforma_eventos SET motivo='otro' WHERE operacion='alta'"));
    }));

// Doble limitado a las cabeceras y Set-Cookie de Next. Cada llamada conserva
// su propia instantánea incluso al enviar dos consumos en paralelo.
async function navegadores(t) {
    const acciones = await import('../../server/actions/identidad-plataforma.actions.js');
    const contexto = new AsyncLocalStorage();
    t.mock.method(require('next/headers'), 'headers', async () => contexto.getStore().headers);
    t.mock.method(require('next/headers'), 'cookies', async () => contexto.getStore().cookies);
    // Fijar un intervalo completo entre generación y verificación, incluso
    // si el reloj real cruza el límite de 30 s durante una carrera.
    const inicio = Date.now() + 30000;
    let avance = 0;
    t.mock.method(Date, 'now', () => inicio + avance);
    const totp = (secret, avanzar = false) => {
        if (avanzar) avance += 30000;
        return generateSync({ secret, epoch: Math.floor(Date.now() / 1000) });
    };
    function navegador(copia) {
        const jar = new Map(copia?.jar);
        const cliente = { jar, csrf: copia?.csrf };
        const cabeceras = () => new Headers({
            host: 'panel.ejemplo.test', origin: origen, 'x-panel-ingress': process.env.PANEL_PROXY_SECRET,
            'x-forwarded-proto': 'https', 'x-real-ip': '192.0.2.1',
            cookie: Array.from(jar, ([k, v]) => k + '=' + v).join('; ')
        });
        cliente.llamar = async (accion, datos = {}, modificar) => {
            const headers = cabeceras();
            modificar?.(headers);
            const cookies = { set(o) {
                assert.ok(o.secure && o.httpOnly && o.path === '/' && o.sameSite === 'strict' && !('domain' in o));
                if (o.maxAge) jar.set(o.name, o.value);
                else jar.delete(o.name);
            } };
            const r = await contexto.run({ headers, cookies }, () =>
                acciones[accion + 'Plataforma']({ csrf: cliente.csrf, ...datos }));
            if (r.data?.csrf) cliente.csrf = r.data.csrf;
            return r;
        };
        cliente.leer = (permiso = 'sesion', fn) =>
            consultarConSesionPlataforma({ headers: cabeceras(), method: 'GET' }, permiso, fn);
        cliente.iniciar = async (datos = credenciales) => {
            assert.ok((await cliente.llamar('prepararIngreso')).ok);
            return cliente.llamar('iniciarSesion', datos);
        };
        return cliente;
    }
    return { navegador, totp };
}

async function inscribir(cliente, totp) {
    await cliente.llamar('prepararIngreso');
    const datos = { ...credenciales, invitacion };
    assert.equal((await cliente.llamar('inscribir', datos, h => h.delete('origin'))).status, 403);
    const inscripcion = await cliente.llamar('inscribir', datos);
    assert.equal(inscripcion.status, 202);
    assert.equal((await cliente.leer()).status, 401);
    const semilla = inscripcion.data.semilla;
    const codigo = totp(semilla);
    const fin = await cliente.llamar('confirmarInscripcion', { codigo });
    assert.ok(fin.ok && fin.data.codigos.length === 8 && !cliente.jar.has(nombre));
    return { semilla, codigo, reserva: fin.data.codigos };
}

test('dos negocios con developer local, migración concurrente, MFA, recuperación en carrera y revocación', opciones, async t =>
    conBasesPostgres(['control', 'a', 'b'], async (pools, plan) => {
        configurar(plan);
        const { control } = pools;
        const { navegador, totp } = await navegadores(t);
        const logs = [];
        t.mock.method(console, 'warn', (...args) => logs.push(args));
        await ejecutarMigracionesControl();
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ a: plan.a.url, b: plan.b.url });
        const locales = [];
        for (const slug of ['a', 'b']) {
            const tenant = await crearTenant({ slug, nombre: slug, databaseName: plan[slug].base });
            await ejecutarMigracionesEnPool(pools[slug]);
            const ctx = contextoOperativo(pools[slug], slug, tenant.tenant_id);
            const id = await ejecutarConContextoTenant(ctx, () => crearUsuario('Tecnico', 'A1' + aleatorio(), 'developer'));
            const token = await crearTokenSesion({ id, tenantId: tenant.tenant_id, rol: 'developer', nombre: 'Tecnico' });
            assert.equal((await verificarTokenSesion(token)).rol, 'developer');
            locales.push({ id, token });
        }
        assert.equal(locales[0].id, locales[1].id);
        async function inventario() {
            return Promise.all([
                control.query('SELECT * FROM control_tenants ORDER BY slug'),
                ...[pools.a, pools.b].map(pool => pool.query(`SELECT version, to_regclass('plataforma_identidad') AS panel,
                    (SELECT count(*) FROM usuarios) AS usuarios FROM schema_migrations ORDER BY version`))
            ]).then(resultados => resultados.map(r => r.rows));
        }
        const antes = await inventario();
        await Promise.all([ejecutarMigracionesPlataforma(), ejecutarMigracionesPlataforma()]);
        await ejecutarMigracionesPlataforma();
        assert.deepEqual((await control.query('SELECT version FROM plataforma_migraciones')).rows, [{ version: 1 }]);
        assert.ok(await prepararAltaPrivada(alta(plan.control.base)));
        for (const { token } of locales) {
            const pos = navegador();
            pos.jar.set('pos_session', token);
            assert.equal((await pos.leer()).status, 401);
            pos.jar.set(nombre, token);
            assert.equal((await pos.leer()).status, 401);
        }
        const uno = navegador();
        const { semilla, codigo, reserva } = await inscribir(uno, totp);
        const dos = navegador();
        assert.equal((await dos.iniciar()).status, 202);
        assert.equal((await dos.leer()).status, 401);
        assert.equal((await dos.llamar('verificarFactor', { codigo })).status, 401);
        const repetido = navegador(dos);
        const prueba = { codigo: totp(semilla, true) };
        assert.ok((await dos.llamar('verificarFactor', prueba)).ok);
        assert.equal((await repetido.llamar('verificarFactor', prueba)).status, 401);
        assert.equal(await verificarTokenSesion(dos.jar.get(nombre)), null);
        assert.ok((await dos.leer()).ok);
        assert.equal((await dos.llamar('cerrarSesion', { csrf: 'invalida' })).status, 403);
        assert.ok((await dos.leer()).ok);
        await uno.iniciar();
        assert.ok((await uno.llamar('verificarFactor', { codigo: totp(semilla, true) })).ok);
        await control.query("UPDATE plataforma_identidad SET permisos=array_remove(permisos,'negocios.leer') WHERE titular");
        assert.equal((await uno.leer('negocios.leer', () => assert.fail())).status, 403);
        assert.ok((await uno.leer('auditoria.leer', (_, actor) => actor.id)).ok);
        const perdido = navegador();
        const alterno = navegador();
        await perdido.iniciar();
        await alterno.iniciar();
        const canje = { codigo: reserva[0] };
        assert.equal((await perdido.llamar('recuperar', canje, h => h.set('origin', 'https://a.ejemplo.test'))).status, 403);
        const resultados = await Promise.all([perdido, alterno].map(c => c.llamar('recuperar', canje)));
        assert.deepEqual(resultados.map(r => r.status).sort(), [202, 401]);
        const indice = resultados.findIndex(r => r.ok);
        const nuevo = [perdido, alterno][indice];
        for (const cliente of [uno, dos, nuevo]) assert.equal((await cliente.leer()).status, 401);
        const nueva = resultados[indice].data.semilla;
        const fin = await nuevo.llamar('confirmarInscripcion', { codigo: totp(nueva) });
        assert.ok(fin.ok && !fin.data.codigos.some(c => reserva.includes(c)));
        assert.equal((await nuevo.leer()).status, 401);
        await nuevo.iniciar();
        for (const c of reserva.slice(0, 2)) {
            assert.equal((await nuevo.llamar('recuperar', { codigo: c })).status, 401);
        }
        assert.ok((await nuevo.llamar('verificarFactor', { codigo: totp(nueva, true) })).ok);
        assert.equal((await nuevo.leer('negocios.leer', () => assert.fail())).status, 403);
        const copia = navegador(nuevo);
        nuevo.jar.set('pos_session', locales[0].token);
        assert.equal((await nuevo.llamar('cerrarSesion')).status, 204);
        assert.ok(!nuevo.jar.has(nombre) && nuevo.jar.has('pos_session'));
        assert.equal((await copia.leer()).status, 401);
        const { rows: eventos } = await control.query('SELECT * FROM plataforma_eventos');
        assert.ok(eventos.every(e => e.instante && e.operacion && e.resultado && e.correlacion && e.destino));
        assert.ok(eventos.some(e => e.actor && e.operacion === 'recuperar' && e.resultado === 'aceptado'));
        assert.ok(eventos.some(e => e.operacion === 'recuperar' && e.resultado === 'rechazado'));
        const evidencia = JSON.stringify([eventos, logs]);
        assert.ok(!evidencia.includes(JSON.stringify(codigo)));
        for (const secreto of [credenciales.usuario, credenciales.password, semilla, nueva, invitacion,
            ...reserva, ...fin.data.codigos, dos.jar.get(nombre), locales[0].token, '192.0.2.1']) {
            assert.ok(!evidencia.includes(secreto), 'dato sensible en auditoría');
        }
        assert.deepEqual(await inventario(), antes);
    }));

test('orígenes, límites compartidos, caducidad, cierre global, cambio reciente y fallo de auditoría', opciones, async t =>
    conBasesPostgres(['control'], async ({ control }, plan) => {
        configurar(plan);
        const { navegador, totp } = await navegadores(t);
        t.mock.method(console, 'warn', () => {});
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma();
        assert.ok(await prepararAltaPrivada(alta(plan.control.base)));
        const cliente = navegador();
        const { semilla } = await inscribir(cliente, totp);
        assert.equal(await prepararAltaPrivada(alta(plan.control.base), true), false);
        await cliente.llamar('prepararIngreso');
        for (const slug of ['a', 'b']) {
            assert.equal((await cliente.llamar('iniciarSesion', credenciales, h => {
                h.set('host', slug + '.ejemplo.test');
                h.set('origin', 'https://' + slug + '.ejemplo.test');
            })).status, 404);
        }
        assert.equal((await cliente.llamar('iniciarSesion', credenciales, h => h.delete('origin'))).status, 403);
        const fallos = [];
        for (let i = 0; i < 5; i++) {
            const datos = i % 2 ? { ...credenciales, usuario: 'developer' } : { ...credenciales, password: aleatorio() };
            fallos.push(await cliente.llamar('iniciarSesion', datos, h => h.set('x-real-ip', '192.0.2.' + (i + 1))));
        }
        assert.equal(fallos[0].status, 401);
        assert.deepEqual(fallos[0], fallos[1]);
        assert.equal((await navegador().iniciar()).status, 429);
        await control.query(`UPDATE plataforma_limites SET bloqueo_hasta=now(), fallos='{}'
            WHERE clave LIKE 'password:%'`);
        assert.equal((await cliente.iniciar()).status, 202);
        const codigo = totp(semilla, true);
        await control.query("UPDATE plataforma_retos SET expira_en=now() WHERE fase='ingreso'");
        assert.equal((await cliente.llamar('verificarFactor', { codigo })).status, 401);
        await cliente.iniciar();
        for (let i = 0; i < 4; i++) {
            assert.equal((await cliente.llamar('verificarFactor', { codigo: 'x' })).status, 401);
        }
        assert.equal((await cliente.llamar('verificarFactor', { codigo })).status, 429);
        await control.query("UPDATE plataforma_limites SET bloqueo_hasta=now(), fallos='{}' WHERE clave LIKE 'factor:%'");
        const rival = navegador(cliente);
        const carrera = await Promise.all([cliente, rival].map(c => c.llamar('verificarFactor', { codigo })));
        assert.deepEqual(carrera.map(r => r.status).sort(), [200, 401]);
        const titular = carrera[0].ok ? cliente : rival;
        const segundo = navegador();
        await segundo.iniciar();
        assert.ok((await segundo.llamar('verificarFactor', { codigo: totp(semilla, true) })).ok);
        await control.query("UPDATE plataforma_sesiones SET mfa_en=now()-interval '6 minutes' WHERE revocada_en IS NULL");
        const nueva = aleatorio();
        assert.ok((await titular.leer()).ok);
        assert.equal((await titular.llamar('cambiarPassword', { nueva })).status, 401);
        assert.equal((await titular.llamar('cerrarTodas')).status, 401);
        const reciente = navegador();
        await reciente.iniciar();
        assert.ok((await reciente.llamar('verificarFactor', { codigo: totp(semilla, true) })).ok);
        assert.equal((await reciente.llamar('cerrarTodas')).status, 204);
        for (const c of [titular, segundo, reciente]) assert.equal((await c.leer()).status, 401);
        await reciente.iniciar();
        assert.ok((await reciente.llamar('verificarFactor', { codigo: totp(semilla, true) })).ok);
        const copia = navegador(reciente);
        assert.equal((await reciente.llamar('cambiarPassword', { nueva })).status, 204);
        assert.equal((await copia.leer()).status, 401);
        assert.equal((await reciente.iniciar()).status, 401);
        assert.equal((await reciente.iniciar({ ...credenciales, password: nueva })).status, 202);
        const confirmacion = { codigo: totp(semilla, true) };
        await control.query('ALTER TABLE plataforma_eventos RENAME TO eventos_fuera_de_servicio');
        assert.equal((await reciente.llamar('verificarFactor', confirmacion)).status, 503);
        assert.ok(!reciente.jar.has(nombre));
        await control.query('ALTER TABLE eventos_fuera_de_servicio RENAME TO plataforma_eventos');
        assert.ok((await reciente.llamar('verificarFactor', confirmacion)).ok);
        await control.query("UPDATE plataforma_sesiones SET actividad_en=now()-interval '16 minutes' WHERE revocada_en IS NULL");
        assert.equal((await reciente.leer()).status, 401);
        await control.query(`UPDATE plataforma_sesiones SET actividad_en=now(), mfa_en=now()-interval '31 minutes'
            WHERE revocada_en IS NULL`);
        assert.equal((await reciente.leer()).status, 401);
        await reciente.iniciar({ ...credenciales, password: nueva });
        await control.query("UPDATE plataforma_identidad SET estado='bloqueada' WHERE titular");
        assert.equal((await reciente.llamar('verificarFactor', { codigo: totp(semilla, true) })).status, 401);
        assert.equal((await control.query('SELECT 1 FROM plataforma_sesiones WHERE revocada_en IS NULL')).rowCount, 0);
        assert.equal((await control.query('SELECT 1 FROM plataforma_retos WHERE consumido_en IS NULL')).rowCount, 0);
        assert.equal((await control.query("SELECT 1 FROM plataforma_eventos WHERE operacion='bloquear'")).rowCount, 1);
        assert.equal(await prepararAltaPrivada(alta(plan.control.base)), false);
    }));
