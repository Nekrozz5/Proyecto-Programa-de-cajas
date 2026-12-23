const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID, randomBytes, generateKeyPairSync } = require('node:crypto');
const { setTimeout: esperar } = require('node:timers/promises');
const { conBasesPostgres, cabecerasNegocio, simularPeticionAccion } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant, enTransaccion } = require('../../server/repositories/db');
const { crearTokenSesion, obtenerUsuarioSesion, ejecutarConSesionAction, verificarTokenSesion } = require('../../server/lib/sesion');
const { abrirCaja, obtenerCajaAbierta } = require('../../server/repositories/cajas.repo');
const { prepararDatosComerciales, consultarEstadoComercial } = require('../e2e/helpers/datos-comerciales');
const {
    crearUsuario, crearUsuarioEnTenant, crearUsuarioConPermiso, borrarUsuarioConPermiso, reactivarUsuarioConPermiso,
    verificarUsuarioEnTenant
} = require('../../server/repositories/auth.repo');
const { emparejarDispositivo, revocarDispositivo } = require('../../server/repositories/dispositivos.repo');
const { crearDesafioEmparejamiento, confirmarEmparejamiento } = require('../../server/tenancy/device-auth');
const { consultarCuposLocales } = require('../../server/repositories/cupos.repo');
const {
    consultarCuposLocalesAction, consultarCuposPlataformaAction, listarReactivablesAction, reactivarUsuarioAction
} = require('../../server/actions/cupos.actions.js');
const { aleatorio, resumen, crearCsrf, opcionesCookie, entradaPlataforma } = require('../../server/lib/sesion-plataforma');
const { POST } = require('../../app/api/auth/device/route.js');

const opciones = { timeout: 60000, skip: !process.env.POSTGRES_TEST_URL };
const clave = 'A1' + randomBytes(18).toString('hex');
// El emisor mantiene el secreto en memoria durante todo el proceso de prueba.
const secretoSesion = randomBytes(32).toString('hex');
const pin = '4826';

function terminal(nombre, codigo) {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return {
        accion: 'emparejar', nombre, codigo, operacionId: randomUUID(),
        clavePublica: publicKey.export({ type: 'spki', format: 'pem' }).trim()
    };
}

function laboratorio(t, ejecutar) {
    const sesion = simularPeticionAccion(t, 'uno');
    return conBasesPostgres(['control', 'uno', 'dos'], async ({ control, uno, dos }, bases) => {
        process.env.CONTROL_DATABASE_URL = bases.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: bases.uno.url, dos: bases.dos.url });
        process.env.SESSION_SECRET = secretoSesion;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma({ suscripciones: true });

        async function preparar(pool, slug) {
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: bases[slug].base });
            const tenantId = tenant.tenant_id;
            await ejecutarMigracionesEnPool(pool);
            const local = fn => ejecutarConContextoTenant({ tenant, tenantId, pool }, fn);
            const titular = await local(() => crearUsuario('Titular', clave, 'propietario'));
            const token = (id, rol, deviceId) => local(() =>
                crearTokenSesion({ tenantId, id, nombre: 'Prueba', rol, deviceId }));
            const asignar = (codigo, revision, version = 1) => control.query(`
                INSERT INTO plataforma_asignaciones (tenant_id, codigo, version, revision, operacion_id)
                VALUES ($1, $2, $3, $4, $5)
            `, [tenantId, codigo, version, revision, randomUUID()]);
            const alta = (nombre, operacionId) => local(() =>
                crearUsuarioConPermiso(titular, nombre, pin, 'user', operacionId));
            const desafio = () => local(() => crearDesafioEmparejamiento(tenantId, titular));
            const canjear = async (datos, cookie, origen) => {
                const headers = cabecerasNegocio(slug, cookie);
                if (origen) headers.set('origin', origen);
                const respuesta = await POST(new Request('http://' + headers.get('host') + '/api/auth/device', {
                    method: 'POST', headers, body: JSON.stringify(datos)
                }));
                assert.match(respuesta.headers.get('cache-control'), /no-store/);
                return { status: respuesta.status, ...await respuesta.json() };
            };
            return { pool, tenantId, titular, local, token, asignar, alta, desafio, canjear };
        }

        const a = await preparar(uno, 'uno');
        const b = await preparar(dos, 'dos');
        assert.equal(a.titular, b.titular);
        await ejecutar({ a, b, control, sesion });
    });
}

test('una plaza por categoría, dos altas y dos canjes HTTP simultáneos, sin efectos parciales', opciones,
    t => laboratorio(t, async ({ a, b }) => {
        assert.deepEqual(await a.local(consultarCuposLocales), {
            revisionPlan: 0,
            usuarios: { usados: 1, limite: null, disponibles: null, exceso: 0, permiteAlta: true },
            terminales: { usados: 0, limite: null, disponibles: null, exceso: 0, permiteAlta: true }
        });
        await a.asignar('basico', 1);
        await b.asignar('estandar', 1);
        await a.local(() => crearUsuario('Técnico', clave, 'developer'));
        await a.local(() => crearUsuarioConPermiso(a.titular, 'Administrador', clave, 'admin'));
        const codigo = await a.canjear({ accion: 'crear-desafio' }, await a.token(a.titular, 'propietario'));
        assert.equal(codigo.status, 200);
        const canjes = [terminal('Caja A', codigo.desafio.codigo), terminal('Caja B', (await a.desafio()).codigo)];
        canjes[1].accion = 'activar';
        await a.pool.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, creado_por)
            VALUES ($1, 'Pendiente', 'pendiente', $2)`, [a.tenantId, a.titular]);
        assert.deepEqual(await a.local(consultarCuposLocales), {
            revisionPlan: 1,
            usuarios: { usados: 2, limite: 3, disponibles: 1, exceso: 0, permiteAlta: true },
            terminales: { usados: 0, limite: 1, disponibles: 1, exceso: 0, permiteAlta: true }
        });

        const altas = [['Operador A', randomUUID()], ['Operador B', randomUUID()]];
        const [usuarios, dispositivos] = await Promise.all([
            Promise.allSettled(altas.map(datos => a.alta(...datos))),
            Promise.all(canjes.map(datos => a.canjear({ ...datos, tenantId: b.tenantId, limite: 200 })))
        ]);
        assert.deepEqual(usuarios.map(x => x.status).sort(), ['fulfilled', 'rejected']);
        const ganador = usuarios.findIndex(x => x.status === 'fulfilled');
        assert.equal(usuarios[1 - ganador].reason.status, 409);
        assert.deepEqual(dispositivos.map(d => d.status).sort(), [200, 409]);
        const indice = dispositivos.findIndex(d => d.ok);
        const rechazada = dispositivos[1 - indice];
        assert.match(rechazada.error, /plazas/);
        assert.doesNotMatch(rechazada.error, /plan|plataforma|revisi|básico|suscrip/i);
        const pos = dispositivos[indice].dispositivo;
        assert.equal(pos.tenantId, a.tenantId);
        assert.equal(await a.alta(...altas[ganador]), usuarios[ganador].value);
        assert.deepEqual(await a.canjear(canjes[indice]), dispositivos[indice]);
        await assert.rejects(a.alta('Distinto', altas[ganador][1]), { status: 409 });
        assert.equal((await a.canjear({ ...canjes[indice], nombre: 'Distinta' })).ok, false);
        const { rows: [hechos] } = await a.pool.query(`
            SELECT (SELECT count(*)::int FROM usuarios WHERE rol = 'user') AS cajeros,
                (SELECT count(*)::int FROM eventos_auditoria WHERE evento = 'alta_usuario') AS altas,
                (SELECT count(*)::int FROM dispositivos_pos) AS terminales,
                (SELECT count(*)::int FROM dispositivos_pos_desafios WHERE usado_en IS NULL AND operacion_cupo IS NULL) AS libres,
                (SELECT count(*)::int FROM cupos_operaciones WHERE revision_plan = 1) AS operaciones
        `);
        assert.deepEqual(hechos, { cajeros: 1, altas: 2, terminales: 2, libres: 1, operaciones: 3 });
        const { rows: recibos } = await a.pool.query(`
            SELECT operacion_id, codigo_plan, version_plan, limite FROM cupos_operaciones
            WHERE operacion_id = ANY($1) ORDER BY limite
        `, [[...altas.map(x => x[1]), ...canjes.map(x => x.operacionId)]]);
        assert.deepEqual(recibos, [
            { operacion_id: canjes[indice].operacionId, codigo_plan: 'basico', version_plan: 1, limite: 1 },
            { operacion_id: altas[ganador][1], codigo_plan: 'basico', version_plan: 1, limite: 3 }
        ]);

        await assert.rejects(crearUsuarioEnTenant(a.pool, a.tenantId, 'Otro', 'otro', pin, 'user'), { status: 409 });
        await assert.rejects(crearUsuarioEnTenant(b.pool, a.tenantId, 'Otro', 'otro', pin, 'user'), { status: 503 });
        await assert.rejects(a.local(() => emparejarDispositivo({
            ...canjes[1 - indice], administradorId: a.titular
        })), { status: 409 });
        await assert.rejects(a.local(() => confirmarEmparejamiento({
            ...canjes[1 - indice], tenantId: a.tenantId
        })), { status: 409 });
        await a.local(() => revocarDispositivo({ dispositivoId: pos.id, administradorId: a.titular }));
        assert.equal((await a.canjear(canjes[indice])).ok, false);
        assert.equal((await a.local(consultarCuposLocales)).terminales.disponibles, 1);
        const recuperada = await a.canjear(canjes[1 - indice]);
        assert.equal(recuperada.status, 200);
        assert.notEqual(recuperada.dispositivo.id, pos.id);
        assert.equal((await a.local(consultarCuposLocales)).terminales.usados, 1);
        assert.equal((await b.local(consultarCuposLocales)).terminales.usados, 0);
        const otro = await b.canjear({ ...canjes[indice], codigo: (await b.desafio()).codigo });
        assert.equal(otro.status, 200);
        assert.equal(otro.dispositivo.tenantId, b.tenantId);
        assert.equal((await b.local(consultarCuposLocales)).terminales.disponibles, 2);
    }));

test('alta con cliente conectado respeta el cupo y la transacción del llamador', opciones,
    t => laboratorio(t, async ({ a }) => {
        await a.asignar('basico', 1);
        const cliente = await a.pool.connect();
        const crear = nombre => crearUsuarioEnTenant(cliente, a.tenantId, nombre, nombre, pin, 'user', randomUUID());
        try {
            await crear('Confirmado');
            assert.equal(cliente.getTransactionStatus(), 'I');
            await cliente.query('BEGIN');
            await crear('Temporal');
            assert.equal(cliente.getTransactionStatus(), 'T');
            await cliente.query('ROLLBACK');
            assert.equal((await a.local(consultarCuposLocales)).usuarios.usados, 2);
            await crear('Último');
            await assert.rejects(crear('Sin plaza'), { status: 409 });
            assert.equal(cliente.getTransactionStatus(), 'I');
            assert.equal((await a.local(consultarCuposLocales)).usuarios.usados, 3);
        } finally {
            cliente.release(true);
        }
    }));

test('baja, dos reactivaciones en competencia y reintento tras otra baja respetan la identidad', opciones,
    t => laboratorio(t, async ({ a, b, sesion }) => {
        await a.asignar('basico', 1);
        const ids = [await a.alta('Uno'), await a.alta('Dos')];
        assert.equal(await b.alta('Uno'), ids[0]);
        for (const id of ids) await a.local(() => borrarUsuarioConPermiso(a.titular, id));
        const admin = await a.local(() => crearUsuarioConPermiso(a.titular, 'Jefe', clave, 'admin'));
        const operaciones = ids.map(usuarioId => ({ usuarioId, operacionId: randomUUID() }));
        const reactivar = datos => a.local(() => reactivarUsuarioConPermiso(admin, datos.usuarioId, datos.operacionId));
        const intentos = await Promise.allSettled(operaciones.map(reactivar));
        assert.deepEqual(intentos.map(x => x.status).sort(), ['fulfilled', 'rejected']);
        const i = intentos.findIndex(x => x.status === 'fulfilled');
        assert.equal(intentos[1 - i].reason.status, 409);
        const recibos = () => a.pool.query(`SELECT usuario_id, operacion_id FROM cupos_operaciones
            WHERE tenant_id = $1 AND tipo = 'reactivacion'`, [a.tenantId]).then(r => r.rows);
        const unico = [{ usuario_id: ids[i], operacion_id: operaciones[i].operacionId }];
        assert.deepEqual(await recibos(), unico);
        assert.equal(await reactivar(operaciones[i]), ids[i]);
        assert.equal(await reactivar({ usuarioId: ids[i] }), ids[i]);
        assert.equal((await a.local(consultarCuposLocales)).usuarios.usados, 3);
        const cookie = await a.token(admin, 'admin');
        sesion('uno', cookie);
        assert.equal((await consultarCuposLocalesAction()).data.usuarios.usados, 3);
        assert.deepEqual((await listarReactivablesAction({ tenantId: b.tenantId })).data, [
            { id: ids[1 - i], nombre: i === 0 ? 'Dos' : 'Uno', rol: 'user' }
        ]);
        assert.equal((await reactivarUsuarioAction({ usuarioId: ids[i] })).status, 400);
        assert.equal((await reactivarUsuarioAction({ usuarioId: ids[i], operacionId: randomUUID() })).status, 409);
        const respuesta = await reactivarUsuarioAction({ ...operaciones[i], tenantId: b.tenantId });
        assert.deepEqual(respuesta.data, { usuarioId: ids[i] });
        await a.local(() => borrarUsuarioConPermiso(admin, ids[i]));
        assert.equal(await reactivar(operaciones[i]), ids[i]);
        assert.deepEqual(await recibos(), unico);
        assert.equal((await a.local(consultarCuposLocales)).usuarios.usados, 2);
        assert.equal((await a.pool.query("SELECT * FROM eventos_auditoria WHERE evento = 'reactivacion_usuario'")).rowCount, 1);
        assert.equal((await b.local(consultarCuposLocales)).usuarios.usados, 2);
        await assert.rejects(a.local(() => reactivarUsuarioConPermiso(admin, a.titular)), /Permiso denegado/);
        await a.local(() => borrarUsuarioConPermiso(a.titular, admin));
        assert.equal(await verificarTokenSesion(cookie), null);
        await a.local(() => reactivarUsuarioConPermiso(a.titular, admin, randomUUID()));
        assert.equal((await consultarCuposLocalesAction()).status, 401);
        assert.equal(await verificarTokenSesion(cookie), null);
    }));

test('AUTH-001 · reactivar en el mismo segundo exige otro ingreso sin cambiar el turno ni el otro negocio', opciones,
    t => laboratorio(t, async ({ a, b, sesion }) => {
        async function preparar(negocio) {
            await prepararDatosComerciales(negocio.pool);
            const id = await negocio.alta('Operador');
            const pos = await negocio.canjear(terminal('Caja', (await negocio.desafio()).codigo));
            const turno = await negocio.local(() => abrirCaja(id, 100));
            return { id, deviceId: pos.dispositivo.id, turno };
        }
        const { id, deviceId, turno } = await preparar(a);
        assert.deepEqual(await preparar(b), { id, deviceId, turno });
        const companero = await a.alta('Segundo');
        const estado = negocio => consultarEstadoComercial(async sql => (await negocio.pool.query(sql)).rows);
        const inicialB = await estado(b);
        const plazas = await a.local(consultarCuposLocales);
        const baja = () => a.local(() => borrarUsuarioConPermiso(a.titular, id));
        const operacion = randomUUID();
        const reactivar = () => a.local(() => reactivarUsuarioConPermiso(a.titular, id, operacion));
        function verificarEnOtroProceso(credenciales, esperadas) {
            const proceso = spawnSync(process.execPath, ['-e', `
                const { verificarTokenSesion } = require('./server/lib/sesion');
                const { cerrarPoolsPostgres } = require('./database/postgres');
                const entradas = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
                Promise.all(entradas.map(verificarTokenSesion))
                    .then(filas => process.stdout.write(JSON.stringify(filas.map(Boolean))))
                    .finally(cerrarPoolsPostgres);
            `], {
                input: JSON.stringify(credenciales), encoding: 'utf8', timeout: 15_000,
                env: {
                    NODE_ENV: 'test', SESSION_SECRET: secretoSesion,
                    CONTROL_DATABASE_URL: process.env.CONTROL_DATABASE_URL,
                    TENANT_DATABASE_URLS_JSON: process.env.TENANT_DATABASE_URLS_JSON,
                    PG_SSL: process.env.PG_SSL, PG_SSL_CA: process.env.PG_SSL_CA
                }
            });
            assert.equal(proceso.status, 0);
            assert.deepEqual(JSON.parse(proceso.stdout), esperadas);
        }
        async function acceso(slug, credencial) {
            const usuario = await obtenerUsuarioSesion({ method: 'GET', headers: cabecerasNegocio(slug, credencial) });
            sesion(slug, credencial);
            const accion = await ejecutarConSesionAction(['user'], actor => obtenerCajaAbierta(actor.id))
                .then(caja => caja.id, error => error.status);
            return [usuario?.id ?? null, accion];
        }

        const ingreso = await verificarUsuarioEnTenant(a.pool, a.tenantId, 'Operador', pin);
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const anterior = await a.token(id, 'user', deviceId);
        const otra = await b.token(id, 'user', deviceId);
        const compartida = await a.token(companero, 'user', deviceId);
        const inicio = await verificarTokenSesion(anterior);
        const permitido = [id, turno];
        assert.deepEqual(await acceso('uno', anterior), permitido);
        assert.deepEqual(await acceso('dos', otra), permitido);
        assert.deepEqual(await acceso('dos', anterior), [null, 401]);
        verificarEnOtroProceso([anterior, otra], [true, true]);
        await baja();
        assert.deepEqual(await acceso('uno', anterior), [null, 401]);
        await assert.rejects(a.local(() => enTransaccion(async () => {
            await reactivarUsuarioConPermiso(a.titular, id, operacion);
            throw new Error('Revertir reactivación');
        })), /Revertir reactivación/);
        assert.deepEqual(await acceso('uno', anterior), [null, 401]);
        await reactivar();
        assert.deepEqual(await acceso('uno', anterior), [null, 401]);
        await assert.rejects(crearTokenSesion({ ...ingreso, deviceId }), { status: 401 });
        const nueva = await a.token(id, 'user', deviceId);
        verificarEnOtroProceso([anterior, nueva, compartida, otra], [false, true, true, true]);
        const vigente = await verificarTokenSesion(nueva);
        assert.equal(vigente.revisionCajero, 1);
        assert.equal(vigente.iat, inicio.iat);
        assert.deepEqual(await acceso('uno', nueva), permitido);
        assert.equal(await reactivar(), id);
        await assert.rejects(a.local(() => reactivarUsuarioConPermiso(a.titular, id, randomUUID())), { status: 409 });
        assert.deepEqual(await acceso('uno', nueva), permitido);
        await assert.rejects(a.local(() => enTransaccion(async () => {
            await borrarUsuarioConPermiso(a.titular, id);
            throw new Error('Revertir baja');
        })), /Revertir baja/);
        assert.deepEqual(await acceso('uno', nueva), permitido);
        assert.deepEqual(await a.local(consultarCuposLocales), plazas);
        await baja();
        await a.local(() => reactivarUsuarioConPermiso(a.titular, id, randomUUID()));
        assert.deepEqual(await acceso('uno', anterior), [null, 401]);
        assert.deepEqual(await acceso('uno', nueva), [null, 401]);
        const ultima = await a.token(id, 'user', deviceId);
        assert.deepEqual(await acceso('uno', ultima), permitido);
        await a.local(() => revocarDispositivo({ administradorId: a.titular, dispositivoId: deviceId }));
        assert.deepEqual(await acceso('uno', ultima), [null, 401]);
        assert.equal(await verificarTokenSesion(ultima), null);
        assert.deepEqual(await acceso('dos', otra), permitido);
        assert.deepEqual(await estado(b), inicialB);
    }));

test('sesión local, aislamiento por host y control de intentos en la ruta de canje', opciones,
    t => laboratorio(t, async ({ a, b, sesion }) => {
        await a.asignar('premium', 1);
        await b.asignar('basico', 1);
        const titular = await a.token(a.titular, 'propietario');
        sesion('uno', titular);
        const consulta = await consultarCuposLocalesAction({ tenantId: b.tenantId });
        assert.deepEqual(consulta.data, {
            revisionPlan: 1,
            usuarios: { usados: 1, limite: 30, disponibles: 29, exceso: 0, permiteAlta: true },
            terminales: { usados: 0, limite: 10, disponibles: 10, exceso: 0, permiteAlta: true }
        });
        sesion('dos', titular);
        assert.equal((await consultarCuposLocalesAction()).status, 401);
        sesion('dos', await b.token(b.titular, 'propietario'));
        assert.equal((await consultarCuposLocalesAction()).data.usuarios.limite, 3);
        const tecnico = await a.local(() => crearUsuario('Técnico', clave, 'developer'));
        sesion('uno', await a.token(tecnico, 'developer'));
        assert.equal((await consultarCuposLocalesAction()).status, 403);
        assert.equal((await a.canjear({ accion: 'desafio' }, titular, 'http://dos.localhost:3000')).status, 403);
        assert.equal((await a.canjear({ accion: 'desafio' })).status, 401);
        const datos = terminal('Puesto', (await a.desafio()).codigo);
        const [primera, repetida] = await Promise.all([a.canjear(datos), a.canjear(datos)]);
        assert.equal(primera.status, 200);
        assert.deepEqual(primera, repetida);
        const cajero = await a.alta('Vendedor');
        const cookie = await a.token(cajero, 'user', primera.dispositivo.id);
        sesion('uno', cookie);
        assert.equal((await consultarCuposLocalesAction()).status, 403);
        assert.equal((await listarReactivablesAction()).status, 403);
        assert.equal((await reactivarUsuarioAction({ usuarioId: cajero })).status, 403);
        assert.equal((await a.canjear({ accion: 'desafio' }, cookie)).status, 403);
        assert.equal((await a.pool.query('SELECT * FROM login_intentos')).rowCount, 0);
        const invalido = { ...datos, codigo: 'invalido' };
        for (let n = 0; n < 20; n++) assert.equal((await a.canjear(invalido)).status, 400);
        assert.equal((await a.canjear(invalido)).status, 429);
        assert.equal((await a.pool.query('SELECT count(*)::int AS n FROM dispositivos_pos')).rows[0].n, 1);
        assert.equal((await b.pool.query('SELECT * FROM login_intentos')).rowCount, 0);
    }));

test('panel de cupos autoriza cada lectura, separa negocios y audita sin detalles operativos', opciones,
    t => laboratorio(t, async ({ a, b, control }) => {
        const host = 'panel.localhost:3000';
        const origen = 'http://' + host;
        const entorno = { PANEL_HABILITADO: 'true', PANEL_ORIGEN: origen, PORT: '3000', POS_E2E_BOUND_PORT: '3000',
            PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio(), TRUST_PROXY: 'false' };
        for (const [nombre, valor] of Object.entries(entorno)) {
            const previo = process.env[nombre];
            t.after(() => {
                if (previo === undefined) delete process.env[nombre];
                else process.env[nombre] = previo;
            });
            process.env[nombre] = valor;
        }
        await a.asignar('basico', 1);
        await b.asignar('premium', 1);
        await a.alta('Operador local');
        await a.canjear(terminal('Terminal privada', (await a.desafio()).codigo));
        await a.desafio();
        const actor = randomUUID();
        const token = aleatorio();
        const csrf = crearCsrf(origen, 'sesion', token);
        await control.query(`INSERT INTO plataforma_identidad
            (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
            VALUES ($1, 'sintetico', '-', 'activa', '{sesion,negocios.leer,planes.leer}', '-', 1)`, [actor]);
        await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
            VALUES ($1, $2, now(), now())`, [resumen(origen, 'sesion', token), actor]);
        const headers = new Headers({ host, origin: origen, cookie: opcionesCookie(origen, 'sesion').name + '=' + token });
        assert.ok((await entradaPlataforma({ method: 'POST', headers }, 'sesion', csrf)).prueba);
        t.mock.method(require('next/headers'), 'headers', async () => headers);
        const leer = (negocio, extra) => consultarCuposPlataformaAction({ tenantId: negocio.tenantId, csrf, ...extra });
        const res = await leer(a);
        assert.equal(res.status, 200);
        assert.ok(Number.isFinite(Date.parse(res.data.lectura)));
        assert.deepEqual(res.data, {
            lectura: res.data.lectura,
            usuarios: { usados: 2, limite: 3, disponibles: 1, exceso: 0, permiteAlta: true },
            terminales: { usados: 1, limite: 1, disponibles: 0, exceso: 0, permiteAlta: false }
        });
        const otro = await leer(b);
        assert.equal(otro.data.usuarios.usados, 1);
        assert.equal(otro.data.usuarios.limite, 30);
        assert.equal(otro.data.terminales.usados, 0);
        assert.equal((await leer(a, { limite: 20 })).status, 400);
        assert.equal((await a.local(() => leer(b))).status, 403);
        const mapa = process.env.TENANT_DATABASE_URLS_JSON;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: JSON.parse(mapa).dos });
        assert.deepEqual(await leer(a), { ok: false, status: 503, error: 'Consumo no disponible.' });
        process.env.TENANT_DATABASE_URLS_JSON = mapa;
        assert.equal((await leer(a)).status, 200);
        headers.set('origin', 'http://uno.localhost:3000');
        assert.equal((await leer(a)).status, 403);
        headers.set('origin', origen);
        headers.set('host', 'uno.localhost:3000');
        assert.equal((await leer(a)).ok, false);
        headers.set('host', host);
        assert.equal((await leer(a, { csrf: 'invalido' })).ok, false);
        await control.query("UPDATE plataforma_identidad SET permisos = '{sesion,negocios.leer}' WHERE id = $1", [actor]);
        assert.equal((await leer(a)).status, 403);
        const eventos = await control.query(`SELECT resultado, motivo FROM plataforma_eventos
            WHERE actor = $1 AND operacion = 'cupos.leer' AND destino = $2 ORDER BY instante`, [actor, a.tenantId]);
        assert.deepEqual(eventos.rows, [
            { resultado: 'aceptado', motivo: 'ok' }, { resultado: 'rechazado', motivo: 'servicio' },
            { resultado: 'aceptado', motivo: 'ok' }, { resultado: 'rechazado', motivo: 'permiso' }
        ]);
        await control.query("UPDATE plataforma_identidad SET permisos = '{sesion,planes.leer}' WHERE id = $1", [actor]);
        assert.equal((await leer(a)).ok, false);
        await control.query("UPDATE plataforma_identidad SET permisos = '{sesion,negocios.leer,planes.leer}' WHERE id = $1", [actor]);
        await control.query('UPDATE plataforma_sesiones SET revocada_en = now() WHERE actor = $1', [actor]);
        assert.equal((await leer(a)).ok, false);
    }));

test('una reducción durante la escritura revierte el alta y conserva los excesos existentes', opciones,
    t => laboratorio(t, async ({ a, control }) => {
        await control.query(`
            INSERT INTO plataforma_planes (codigo, version, comparacion, efectiva_desde, operacion_id)
            VALUES ('estandar', 2, 'ninguna', now(), $1)
        `, [randomUUID()]);
        await a.asignar('estandar', 1, 2);
        const ids = [await a.alta('A'), await a.alta('B'), await a.alta('C')];
        const dato = terminal('Principal');
        const directa = () => a.local(() => emparejarDispositivo({ ...dato, administradorId: a.titular }));
        const primera = await directa();
        assert.deepEqual(await directa(), primera);
        const segunda = await a.canjear(terminal('Segunda', (await a.desafio()).codigo));
        assert.equal(segunda.status, 200);
        const operacionId = randomUUID();
        const alta = () => a.alta('En curso', operacionId);
        // Detener al escritor después de su INSERT de usuario, justo antes del
        // comprobante. El cambio de control usa otra base, con su propio COMMIT.
        const freno = await a.pool.connect();
        let intento;
        try {
            await freno.query('BEGIN');
            await freno.query('LOCK TABLE cupos_operaciones IN SHARE MODE');
            intento = Promise.allSettled([alta()]);
            let bloqueada = false;
            for (let i = 0; i < 200 && !bloqueada; i++) {
                const { rowCount } = await freno.query(`
                    SELECT FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
                    AND relation = 'cupos_operaciones'::regclass AND mode = 'RowExclusiveLock' AND NOT granted
                `);
                bloqueada = rowCount === 1;
                if (!bloqueada) await esperar(15);
            }
            assert.ok(bloqueada);
            await a.asignar('basico', 2);
        } finally {
            await freno.query('ROLLBACK');
            freno.release();
        }
        const [resultado] = await intento;
        assert.equal(resultado.reason.status, 409);
        assert.match(resultado.reason.message, /cambiaron/);
        assert.deepEqual(await a.local(consultarCuposLocales), {
            revisionPlan: 2,
            usuarios: { usados: 4, limite: 3, disponibles: 0, exceso: 1, permiteAlta: false },
            terminales: { usados: 2, limite: 1, disponibles: 0, exceso: 1, permiteAlta: false }
        });
        assert.deepEqual((await a.pool.query(`
            SELECT DISTINCT revision_plan, version_plan, limite FROM cupos_operaciones
            WHERE tipo = 'alta' AND actor_id IS NOT NULL
        `)).rows, [{ revision_plan: 1, version_plan: 2, limite: 10 }]);
        assert.equal((await a.pool.query("SELECT * FROM eventos_auditoria WHERE evento = 'alta_usuario'")).rowCount, 3);
        await assert.rejects(alta(), { status: 409 });
        await a.local(() => borrarUsuarioConPermiso(a.titular, ids[0]));
        await assert.rejects(alta(), { status: 409 });
        await a.local(() => borrarUsuarioConPermiso(a.titular, ids[1]));
        const concedida = await alta();
        assert.equal(await alta(), concedida);
        assert.deepEqual((await a.pool.query('SELECT revision_plan, limite FROM cupos_operaciones WHERE operacion_id = $1',
            [operacionId])).rows, [{ revision_plan: 2, limite: 3 }]);
        assert.deepEqual(await directa(), primera);
    }));

test('si falla control no hay alta, canje ni consumo del código, y se puede reintentar', opciones,
    t => laboratorio(t, async ({ a, control }) => {
        await a.asignar('basico', 1);
        const datos = terminal('Recuperable', (await a.desafio()).codigo);
        const operacion = randomUUID();
        await control.query('UPDATE plataforma_migraciones SET version = 4 WHERE version = 3');
        await assert.rejects(a.alta('Recuperable', operacion), { status: 503 });
        assert.equal((await a.canjear(datos)).status, 503);
        assert.equal((await a.pool.query('SELECT * FROM usuarios')).rowCount, 1);
        assert.equal((await a.pool.query('SELECT * FROM dispositivos_pos')).rowCount, 0);
        assert.deepEqual((await a.pool.query('SELECT usado_en, operacion_cupo FROM dispositivos_pos_desafios')).rows,
            [{ usado_en: null, operacion_cupo: null }]);
        await control.query('UPDATE plataforma_migraciones SET version = 3 WHERE version = 4');
        const [x, y] = await Promise.all([a.alta('Recuperable', operacion), a.alta('Recuperable', operacion)]);
        assert.equal(x, y);
        assert.equal((await a.canjear(datos)).status, 200);
        await assert.rejects(a.pool.query('UPDATE cupos_operaciones SET limite = 7 WHERE operacion_id = $1', [operacion]),
            /inmutable/);
        assert.equal((await a.pool.query("SELECT * FROM eventos_auditoria WHERE evento = 'alta_usuario'")).rowCount, 1);
    }));

test('un UUID ya usado no consume un código nuevo y el canje sin UUID recupera su misma terminal', opciones,
    t => laboratorio(t, async ({ a }) => {
        await a.asignar('premium', 1);
        const operacionId = randomUUID();
        const usuario = await a.alta('Vendedor', operacionId);
        await assert.rejects(a.local(() => crearUsuarioConPermiso(a.titular, 'Vendedor', '4901', 'user', operacionId)),
            { status: 409 });
        assert.equal(await a.alta('Vendedor', operacionId), usuario);
        const datos = terminal('Mostrador', (await a.desafio()).codigo);
        assert.equal((await a.canjear({ ...datos, operacionId })).status, 409);
        assert.equal((await a.pool.query('SELECT * FROM dispositivos_pos')).rowCount, 0);
        const peticion = { accion: 'activar', nombre: datos.nombre,
            clave_publica: datos.clavePublica, codigoEmparejamiento: datos.codigo };
        const respuesta = await a.canjear(peticion);
        assert.equal(respuesta.status, 200);
        assert.deepEqual(await a.canjear(peticion), respuesta);
        assert.equal((await a.pool.query('SELECT * FROM dispositivos_pos')).rowCount, 1);
        assert.equal((await a.pool.query('SELECT * FROM cupos_operaciones WHERE dispositivo_id IS NOT NULL')).rowCount, 1);
    }));
