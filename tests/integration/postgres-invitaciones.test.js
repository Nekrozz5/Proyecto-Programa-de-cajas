const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { conBasesPostgres } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { instalarInvitacionesEnPool } = require('../../database/migraciones-tenant');
const { aleatorio, crearCsrf, opcionesCookie, resumen } = require('../../server/lib/sesion-plataforma');
const { guardarSesionIncorporacion, verificarSesionIncorporacion, verificarTokenSesion } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant, obtenerContextoTenantDesdeRequest } = require('../../server/tenancy/tenant-context');
const altas = require('../../server/repositories/alta.repo');
const invitaciones = require('../../server/repositories/invitaciones.repo');

const permisos = ['sesion', 'negocios.leer', 'planes.leer', 'suscripciones.leer',
    'negocios.crear', 'planes.asignar', 'suscripciones.gestionar'];
const ejecutar = promisify(execFile);
const destinatario = 'propiedad@example.test';
const password = 'Ensayo7-' + aleatorio().slice(0, 16);
const opciones = { skip: !process.env.POSTGRES_TEST_URL, timeout: 60000 };

async function laboratorio(t, https, fn) {
    const env = process.env;
    const dominio = https ? 'admicash.com' : 'localhost:3000';
    const esquema = https ? 'https' : 'http';
    const origen = `${esquema}://panel.${dominio}`;
    process.env = {
        ...env, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', PORT: '3000', POS_E2E_BOUND_PORT: '3000',
        TENANT_HOST_SUFFIX: dominio.split(':')[0], PANEL_ORIGEN: origen, PANEL_HABILITADO: 'true',
        TRUST_PROXY: String(https), PANEL_PROXY_SECRET: aleatorio(), PANEL_SESSION_KEY: aleatorio(),
        PANEL_TOTP_KEY_V1: aleatorio(), SESSION_SECRET: aleatorio()
    };
    t.after(() => { process.env = env; });
    await conBasesPostgres(['control', 'norte', 'sur'], async ({ control, norte, sur }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma({ altas: true });
        const actor = randomUUID();
        const token = aleatorio();
        const huella = resumen(origen, 'sesion', token);
        await control.query(`
            INSERT INTO plataforma_identidad (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
            VALUES ($1,'titular','ensayo','activa',$2,'ensayo',1)
        `, [actor, permisos]);
        await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
            VALUES ($1,$2,clock_timestamp(),clock_timestamp())`, [huella, actor]);
        const peticion = (slug, method = 'POST') => {
            const host = slug + '.' + dominio;
            const headers = new Headers({ host });
            if (method === 'POST') headers.set('origin', esquema + '://' + host);
            if (https) headers.set('x-forwarded-proto', 'https');
            if (slug === 'panel') {
                headers.set('cookie', opcionesCookie(origen, 'sesion').name + '=' + token);
                if (https) headers.set('x-panel-ingress', process.env.PANEL_PROXY_SECRET);
            }
            return { method, headers };
        };
        const central = peticion('panel');
        t.mock.method(require('next/headers'), 'headers', async () => central.headers);
        const csrf = crearCsrf(origen, 'sesion', token);
        const ids = {};
        for (const slug of ['norte', 'sur']) {
            const operacionId = randomUUID();
            const resultado = await altas.confirmarAlta({ operacionId, nombre: 'Negocio ' + slug,
                slug, codigo: 'basico', version: 1, modalidad: 'pago', csrf });
            assert.equal(resultado.status, 200);
            await ejecutar(process.execPath, ['scripts/procesar-altas.js', plan.control.base, operacionId, plan[slug].base]);
            ids[slug] = { operacionId, csrf, tenantId: resultado.data.tenantId };
        }
        await Promise.all([instalarInvitacionesEnPool(norte), instalarInvitacionesEnPool(sur)]);
        const entregas = [];
        const gestionar = (accion, slug, campos = {}, request = central) => {
            const { operacionId } = ids[slug];
            return invitaciones.gestionar(request, accion, { operacionId, csrf, ...campos },
                async (_base, mensaje) => { entregas.push(mensaje); });
        };
        const canje = (slug, codigo, cambio) => invitaciones.acceder(peticion(slug), 'canjear',
            { destinatario, password, repetir: password, codigo, confirmar: 'si', ...cambio });
        await fn({ control, norte, sur, ids, actor, huella, peticion, gestionar, canje, entregas });
    });
}

test('17.03 · rechaza contexto, origen, permisos, sesión y negocios fuera de su primera instalación', opciones, async t => {
    await laboratorio(t, true, async ({ control, norte, sur, ids, actor, huella, peticion, gestionar, entregas }) => {
        const datos = { destinatario };
        assert.equal((await gestionar('emitir', 'norte', datos, peticion('norte'))).status, 404);
        assert.equal((await gestionar('emitir', 'norte', datos, peticion('panel', 'GET'))).status, 403);
        const ajena = peticion('panel');
        ajena.headers.set('origin', 'https://norte.admicash.com');
        assert.equal((await gestionar('emitir', 'norte', datos, ajena)).status, 403);
        const sinIngreso = peticion('panel');
        sinIngreso.headers.delete('x-panel-ingress');
        assert.equal((await gestionar('emitir', 'norte', datos, sinIngreso)).status, 403);
        assert.equal((await gestionar('emitir', 'norte', { ...datos, csrf: 'invalido' })).status, 403);
        await ejecutarConContextoTenant({ tenantId: ids.norte.tenantId, tenant: { tenant_id: ids.norte.tenantId } },
            async () => assert.equal((await gestionar('emitir', 'norte', datos)).status, 403));
        for (const permiso of permisos.slice(1)) {
            await control.query('UPDATE plataforma_identidad SET permisos = $2 WHERE id = $1', [actor, permisos.filter(p => p !== permiso)]);
            assert.equal((await gestionar('emitir', 'norte', datos)).status, 403);
        }
        await control.query('UPDATE plataforma_identidad SET permisos = $2 WHERE id = $1', [actor, permisos]);
        await norte.query('UPDATE configuracion_negocio SET configurado = 1 WHERE id = 1');
        await sur.query(`INSERT INTO usuarios (tenant_id,nombre,nombre_usuario,pin_o_password,rol,activo)
            VALUES ($1,'Anterior','anterior','ensayo','propietario',0)`, [ids.sur.tenantId]);
        assert.equal((await gestionar('emitir', 'norte', datos)).status, 409);
        assert.equal((await gestionar('emitir', 'sur', datos)).status, 409);
        assert.equal(await invitaciones.consultarIncorporacion(peticion('norte', 'GET')), null);
        await control.query('UPDATE plataforma_sesiones SET revocada_en = now() WHERE resumen = $1', [huella]);
        assert.ok([401, 403].includes((await gestionar('emitir', 'norte', datos)).status));
        assert.equal(entregas.length, 0);
        assert.equal((await norte.query('SELECT FROM invitaciones_primer_propietario')).rowCount, 0);
        assert.equal((await sur.query('SELECT FROM cupos_operaciones')).rowCount, 0);
    });
});

test('17.03 · revocación, caducidad, sustitución, destino y canje concurrente con una sola plaza', opciones, async t => {
    await laboratorio(t, false, async ({ control, norte, sur, ids, peticion, gestionar, canje, entregas }) => {
        assert.equal((await gestionar('emitir', 'norte', { destinatario })).status, 200);
        const [inicial] = entregas;
        assert.equal(inicial.enlace, 'http://norte.localhost:3000/activar');
        assert.equal(inicial.destinatario, destinatario);
        const vista = await invitaciones.consultarIncorporacion(peticion('norte', 'GET'));
        assert.equal(vista.usuarioId, null);
        assert.equal((await gestionar('emitir', 'sur', { destinatario })).status, 200);
        assert.equal((await canje('sur', inicial.codigo)).status, 409);
        assert.equal((await canje('norte', inicial.codigo, { destinatario: 'ajeno@example.test' })).status, 409);
        assert.equal((await canje('norte', inicial.codigo, { confirmar: '' })).status, 409);
        assert.equal((await gestionar('revocar', 'norte')).data.estado, 'revocada');
        assert.equal((await canje('norte', inicial.codigo)).status, 409);
        assert.equal((await gestionar('reenviar', 'norte')).status, 200);
        const vencida = entregas.at(-1);
        await norte.query("UPDATE invitaciones_primer_propietario SET vence_en = clock_timestamp() - interval '1 second'");
        assert.equal((await canje('norte', vencida.codigo)).status, 409);
        assert.equal((await gestionar('consultar', 'norte')).data.estado, 'vencida');
        await gestionar('reenviar', 'norte');
        const anterior = entregas.at(-1);
        await gestionar('reenviar', 'norte');
        const actual = entregas.at(-1);
        assert.equal((await canje('norte', anterior.codigo)).status, 409);
        for (let i = 0; i < 3; i++) {
            await norte.query(`INSERT INTO usuarios (tenant_id,nombre,nombre_usuario,pin_o_password,rol)
                VALUES ($1,$2,$2,'ensayo','user')`, [ids.norte.tenantId, 'Cajero ' + i]);
        }
        assert.match((await canje('norte', actual.codigo)).error, /plaza/);
        await norte.query("UPDATE usuarios SET activo = 0 WHERE tenant_id = $1 AND nombre_usuario = 'Cajero 0'", [ids.norte.tenantId]);
        await norte.query("ALTER TABLE cupos_operaciones ADD CONSTRAINT corte_ensayo CHECK (tipo <> 'alta')");
        assert.equal((await canje('norte', actual.codigo)).status, 503);
        assert.equal((await norte.query("SELECT FROM usuarios WHERE rol = 'propietario'")).rowCount, 0);
        assert.equal((await gestionar('consultar', 'norte')).data.estado, 'vigente');
        await norte.query('ALTER TABLE cupos_operaciones DROP CONSTRAINT corte_ensayo');
        const respuestas = await Promise.all([canje('norte', actual.codigo), canje('norte', actual.codigo)]);
        assert.deepEqual(respuestas.map(r => r.status).sort(), [200, 409]);
        const recibo = (await norte.query(`SELECT i.usuario_id, i.verificador, c.tipo, c.limite
            FROM invitaciones_primer_propietario i JOIN cupos_operaciones c
                ON c.tenant_id = i.tenant_id AND c.operacion_id = i.invitacion_id`)).rows;
        assert.deepEqual(recibo, [{ usuario_id: respuestas.find(r => r.ok).data.usuario.id, verificador: null, tipo: 'alta', limite: 3 }]);
        assert.equal((await norte.query("SELECT FROM usuarios WHERE rol = 'propietario'")).rowCount, 1);
        assert.equal((await sur.query("SELECT FROM usuarios WHERE rol = 'propietario'")).rowCount, 0);
        assert.equal((await gestionar('reenviar', 'norte')).status, 409);
        assert.equal((await gestionar('consultar', 'norte')).data.estado, 'canjeada');
        const eventos = await control.query("SELECT * FROM plataforma_eventos WHERE operacion LIKE 'invitaciones.%' OR operacion = 'altas.propietario'");
        assert.equal(eventos.rows.filter(e => e.operacion === 'altas.propietario').length, 1);
        for (const secreto of [password, destinatario, ...entregas.map(e => e.codigo)]) {
            assert.ok(!JSON.stringify(eventos.rows).includes(secreto));
        }
        assert.equal((await norte.query('SELECT FROM cajas')).rowCount, 0);
        assert.equal((await control.query("SELECT FROM control_tenants WHERE estado = 'activo'")).rowCount, 0);
    });
});

test('17.03 · fallo central después del commit local, recuperación y sesión de configuración', opciones, async t => {
    await laboratorio(t, false, async ({ control, norte, peticion, gestionar, canje, entregas }) => {
        await gestionar('emitir', 'norte', { destinatario });
        await control.query("ALTER TABLE plataforma_eventos ADD CONSTRAINT corte_ensayo CHECK (operacion <> 'altas.propietario')");
        assert.equal((await canje('norte', entregas[0].codigo)).status, 503);
        assert.equal((await norte.query('SELECT FROM cupos_operaciones')).rowCount, 1);
        assert.equal((await control.query("SELECT FROM plataforma_eventos WHERE operacion = 'altas.propietario'")).rowCount, 0);
        await control.query('ALTER TABLE plataforma_eventos DROP CONSTRAINT corte_ensayo');
        assert.equal((await canje('norte', entregas[0].codigo)).status, 409);
        assert.equal((await invitaciones.acceder(peticion('sur'), 'ingresar', { destinatario, password })).status, 409);
        const acceso = await invitaciones.acceder(peticion('norte'), 'ingresar', { destinatario, password });
        assert.equal(acceso.status, 200);
        assert.equal((await control.query("SELECT FROM plataforma_eventos WHERE operacion = 'altas.propietario'")).rowCount, 1);
        const { usuario, contexto } = acceso.data;
        const valores = new Map();
        const cookies = { set: (k, value, opciones) => valores.set(k, { value, opciones }), get: k => valores.get(k) };
        await guardarSesionIncorporacion(cookies, usuario, contexto, peticion('norte'));
        const cookie = valores.get('admicash_incorporacion');
        assert.equal(cookie.opciones.path, '/activar');
        assert.equal(cookie.opciones.httpOnly, true);
        assert.equal(await verificarSesionIncorporacion(cookies, contexto, usuario.id), true);
        assert.equal(await verificarSesionIncorporacion(cookies, { ...contexto, tenantId: randomUUID() }, usuario.id), false);
        assert.equal(await verificarTokenSesion(cookie.value), null);
        await assert.rejects(obtenerContextoTenantDesdeRequest(peticion('norte')), { status: 404 });
    });
});
