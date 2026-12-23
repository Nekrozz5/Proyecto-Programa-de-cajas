const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomInt, generateKeyPairSync, sign } = require('node:crypto');
const { registerHooks } = require('node:module');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool, instalarInvitacionesEnPool } = require('../../database/migraciones-tenant');
const { aleatorio, crearCsrf, opcionesCookie, resumen } = require('../../server/lib/sesion-plataforma');
const { crearTokenSesion, guardarSesionIncorporacion, exigirUsuarioSesion } = require('../../server/lib/sesion');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../../server/tenancy/tenant-context');
const { abrirCaja } = require('../../server/repositories/cajas.repo');
const altas = require('../../server/repositories/alta.repo');
const invitaciones = require('../../server/repositories/invitaciones.repo');

const ejecutar = promisify(execFile);
const origen = slug => `http://${slug}.localhost:3000`;
const permisos = ['sesion', 'negocios.leer', 'planes.leer', 'suscripciones.leer',
    'negocios.crear', 'planes.asignar', 'suscripciones.gestionar'];
const entrada = (paso, decision, campos = {}) => ({ paso, operacionId: randomUUID(), datos: { decision, ...campos } });

function peticion(slug, valores = {}) {
    return {
        method: 'POST', headers: new Headers({ host: new URL(origen(slug)).host, origin: origen(slug) }),
        cookies: { get: name => valores[name] && { value: valores[name] } }
    };
}

function resultado(respuesta) {
    assert.equal(respuesta.status, 200, respuesta.error ?? respuesta.codigo);
    return respuesta.data;
}

function credencialTerminal(slug, nombre, operacionId = randomUUID()) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const firma = sign('sha256', Buffer.from(`incorporacion:${origen(slug)}:${operacionId}`), privateKey).toString('base64');
    return { paso: 'terminal', operacionId, datos: { decision: 'emparejar', nombre,
        clavePublica: publicKey.export({ format: 'pem', type: 'spki' }), firma } };
}

test('17.04 · configuración inicial desde 17.03, aislamiento y recuperación de la activación', {
    skip: !process.env.POSTGRES_TEST_URL, timeout: 90_000
}, async t => {
    const env = process.env;
    process.env = {
        ...env, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: 'localhost',
        PORT: '3000', POS_E2E_BOUND_PORT: '3000', PANEL_ORIGEN: origen('panel'), PANEL_HABILITADO: 'true',
        TRUST_PROXY: 'false', PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio(), SESSION_SECRET: aleatorio()
    };
    t.after(() => { process.env = env; });
    let actual = peticion('panel');
    t.mock.method(require('next/headers'), 'headers', async () => actual.headers);
    t.mock.method(require('next/headers'), 'cookies', async () => actual.cookies);
    t.mock.method(require('next/cache'), 'revalidatePath', () => {});
    // Node estricto requiere extensiones donde Next resuelve imports del POS.
    const hooks = registerHooks({ resolve(specifier, context, next) {
        if (/\/(asistente|turnos|ventas)\.actions\.js$/.test(context.parentURL)
            && (specifier.startsWith('next/') || specifier.startsWith('.')) && !specifier.endsWith('.js')) {
            return next(specifier + '.js', context);
        }
        return next(specifier, context);
    } });
    const [acciones, { abrirTurnoAction }] = await Promise.all([
        import('../../server/actions/asistente.actions.js'), import('../../server/actions/turnos.actions.js')
    ]).finally(() => hooks.deregister());
    const consultar = (slug, cookies) => {
        actual = peticion(slug, cookies);
        return acciones.consultarAsistenteAction();
    };
    const confirmar = (slug, cookies, datos) => {
        actual = peticion(slug, cookies);
        return acciones.confirmarPasoAsistenteAction(datos);
    };

    await conBasesPostgres(['control', 'norte', 'sur', 'operativo'], async ({ control, norte, sur, operativo }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify(Object.fromEntries(
            ['norte', 'sur', 'operativo'].map(slug => [slug, plan[slug].url])
        ));
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma({ altas: true, pruebas: true });
        const titular = randomUUID();
        const tokenPanel = aleatorio();
        const origenPanel = origen('panel');
        await control.query(`INSERT INTO plataforma_identidad (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
            VALUES ($1,'titular',$2,'activa',$3,$4,1)`, [titular, aleatorio(), permisos, aleatorio()]);
        await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
            VALUES ($1,$2,clock_timestamp(),clock_timestamp())`, [resumen(origenPanel, 'sesion', tokenPanel), titular]);
        const central = peticion('panel');
        central.headers.set('cookie', `${opcionesCookie(origenPanel, 'sesion').name}=${tokenPanel}`);
        const csrf = crearCsrf(origenPanel, 'sesion', tokenPanel);
        const ids = {};
        const identidades = {};

        async function abrirSesion(slug, accion = 'ingresar', codigo) {
            const { destinatario, password } = identidades[slug];
            const request = peticion(slug);
            const { usuario, contexto } = resultado(await invitaciones.acceder(request, accion,
                { destinatario, password, repetir: password, codigo, confirmar: 'si' }));
            const valores = {};
            await guardarSesionIncorporacion({ set(name, value, opciones) {
                assert.equal(opciones.path, '/activar');
                assert.equal(opciones.httpOnly, true);
                valores[name] = value;
            } }, usuario, contexto, request);
            return { valores, usuario };
        }

        for (const [slug, pool] of Object.entries({ norte, sur })) {
            const operacionId = randomUUID();
            const beneficio = slug === 'sur' ? { modalidad: 'prueba', duracionDias: 7 } : { modalidad: 'pago' };
            actual = central;
            const alta = resultado(await altas.confirmarAlta({ operacionId, nombre: `Local ${slug}`, slug,
                codigo: 'basico', version: 1, ...beneficio, csrf }));
            ids[slug] = alta.tenantId;
            await ejecutar(process.execPath, ['scripts/procesar-altas.js', plan.control.base, operacionId, plan[slug].base]);
            await instalarInvitacionesEnPool(pool);
            identidades[slug] = { destinatario: `${slug}@example.test`, password: 'Local9-' + aleatorio() };
            let codigo;
            resultado(await invitaciones.gestionar(central, 'emitir', { operacionId, csrf, destinatario: identidades[slug].destinatario },
                async (_base, mensaje) => { codigo = mensaje.codigo; }));
            Object.assign(identidades[slug], await abrirSesion(slug, 'canjear', codigo));
        }

        const primero = identidades.norte.valores;
        const surCookie = identidades.sur.valores;
        const propietarioId = identidades.norte.usuario.id;
        const enNorte = fn => ejecutarConContextoTenant(contextoOperativo(norte, 'norte', ids.norte), fn);
        const filas = async (pool, sql, parametros) => (await pool.query(sql, parametros)).rows;

        await t.test('el alcance restringido, origen, orden y segundo dispositivo se verifican en servidor', async () => {
            assert.equal((await consultar('norte')).status, 403);
            assert.equal((await consultar('sur', primero)).status, 403);
            actual = peticion('norte', primero);
            actual.headers.set('origin', origen('sur'));
            assert.equal((await acciones.consultarAsistenteAction()).status, 403);
            const inicial = resultado(await consultar('norte', primero));
            assert.equal(inicial.pasoPendiente, 'identidad');
            assert.equal(inicial.opciones.identidadEditable, true);
            assert.equal(inicial.resumen.nombreNegocio, 'Local norte');
            assert.equal((await confirmar('norte', primero, entrada('caja', 'crear', { nombre: 'Caja Central' }))).codigo, 'paso_desordenado');
            const otro = resultado(await consultar('sur', surCookie));
            assert.equal(otro.pasoPendiente, 'identidad');
            assert.equal(otro.resumen.cupos.usuarios.usados, 1);
            assert.equal(otro.resumen.cupos.usuarios.limite, 3);
            assert.equal(otro.resumen.cupos.terminales.limite, 1);
            assert.equal(propietarioId, identidades.sur.usuario.id);
            const identidad = entrada('identidad', 'definir', { nombre: 'Tienda Norte' });
            assert.equal(resultado(await confirmar('norte', primero, identidad)).pasoPendiente, 'operacion');
            const { valores } = await abrirSesion('norte');
            assert.notEqual(valores.admicash_incorporacion, primero.admicash_incorporacion);
            await norte.query('UPDATE sesiones_admin SET revocada_en = now()');
            assert.equal((await confirmar('norte', primero, identidad)).status, 403);
            identidades.norte.valores = (await abrirSesion('norte')).valores;
            const reanudado = resultado(await consultar('norte', identidades.norte.valores));
            assert.equal(reanudado.pasoPendiente, 'operacion');
            assert.equal(reanudado.opciones.identidadEditable, false);
            assert.equal(reanudado.opciones.nombreActual, 'Tienda Norte');
            assert.equal(reanudado.opciones.modalidades.length, 4);
        });

        const sesion = identidades.norte.valores;
        const enviar = datos => confirmar('norte', sesion, datos);
        await t.test('la configuración preserva fiscalidad y la caja se confirma una sola vez, incluso tras rollback', async () => {
            await norte.query(`UPDATE configuracion_negocio SET nit_negocio = '123456', regimen_tributario = 'regimen_general',
                iva_porcentaje = 11, color_primario = '#112233', habilita_apps_comida = 1 WHERE id = 1`);
            const modalidad = entrada('operacion', 'definir', { modalidad: 'perecedero', delivery: true });
            const operativo = resultado(await enviar(modalidad));
            assert.deepEqual(operativo.opciones.modalidades, []);
            const caja = entrada('caja', 'crear', { nombre: 'Caja Central' });
            await norte.query("ALTER TABLE eventos_auditoria ADD CONSTRAINT ensayo_asistente CHECK (evento <> 'caja')");
            assert.equal((await enviar(caja)).codigo, 'reintentar');
            assert.deepEqual(await filas(norte, 'SELECT nombre FROM cajas_fisicas'), []);
            assert.equal(resultado(await consultar('norte', sesion)).pasoPendiente, 'caja');
            await norte.query('ALTER TABLE eventos_auditoria DROP CONSTRAINT ensayo_asistente');
            const respuestas = await Promise.all([enviar(caja), enviar(entrada('caja', 'crear', { nombre: 'Caja Competidora' }))]);
            assert.deepEqual(respuestas.map(r => r.status).sort(), [200, 409]);
            const [ganadora] = await filas(norte, 'SELECT id, nombre FROM cajas_fisicas');
            assert.ok(['Caja Central', 'Caja Competidora'].includes(ganadora.nombre));
            assert.equal(resultado(await consultar('norte', sesion)).resumen.cajaFisicaId, ganadora.id);
            assert.equal((await filas(norte, 'SELECT FROM cajas_fisicas')).length, 1);
            assert.deepEqual(await filas(norte, `SELECT nombre_negocio, usa_vencimiento, usa_recetas_ensamblaje, habilita_delivery,
                nit_negocio, iva_porcentaje::int, color_primario, habilita_apps_comida, configurado FROM configuracion_negocio`), [{
                nombre_negocio: 'Tienda Norte', usa_vencimiento: 1, usa_recetas_ensamblaje: 0, habilita_delivery: 1,
                nit_negocio: '123456', iva_porcentaje: 11, color_primario: '#112233', habilita_apps_comida: 1, configurado: 0
            }]);
        });

        let cajeroId;
        let dispositivoId;
        await t.test('usuarios y terminales verifican cupos, jerarquía, prueba de posesión e idempotencia', async () => {
            const pin = String(randomInt(100000, 1000000));
            const altaUsuario = entrada('usuarios', 'crear', { nombre: 'Operador Uno', rol: 'user', pin });
            assert.equal((await enviar({ ...altaUsuario, datos: { ...altaUsuario.datos, rol: 'developer' } })).status, 400);
            for (const nombre of ['previo1', 'previo2']) {
                await norte.query(`INSERT INTO usuarios (tenant_id,nombre,nombre_usuario,pin_o_password,rol)
                    VALUES ($1,$2,$2,$3,'user')`, [ids.norte, nombre, aleatorio()]);
            }
            assert.equal((await enviar(altaUsuario)).codigo, 'cupo_agotado');
            assert.equal((await filas(norte, 'SELECT FROM cupos_operaciones')).length, 1);
            await norte.query("UPDATE usuarios SET activo = 0 WHERE nombre_usuario IN ('previo1','previo2')");
            const altas = await Promise.all([enviar(altaUsuario), enviar(altaUsuario)]);
            for (const respuesta of altas) resultado(respuesta);
            const [usuario] = await filas(norte, "SELECT id, rol, pin_o_password FROM usuarios WHERE nombre_usuario = 'operador uno'");
            cajeroId = usuario.id;
            assert.equal(usuario.rol, 'user');
            assert.notEqual(usuario.pin_o_password, pin);
            assert.equal((await filas(norte, 'SELECT FROM cupos_operaciones')).length, 2);
            assert.equal((await enviar(entrada('terminal', 'omitir'))).codigo, 'terminal_requerida');
            const terminal = credencialTerminal('norte', 'Terminal Uno');
            const anterior = credencialTerminal('norte', 'Terminal previa');
            await norte.query(`INSERT INTO dispositivos_pos (tenant_id,nombre,clave_publica,estado,creado_por)
                VALUES ($1,'Terminal previa',$2,'activo',$3)`, [ids.norte, anterior.datos.clavePublica, propietarioId]);
            assert.equal((await enviar(terminal)).codigo, 'cupo_agotado');
            await norte.query("UPDATE dispositivos_pos SET estado = 'revocado', revocado_en = now() WHERE nombre = 'Terminal previa'");
            assert.equal((await enviar({ ...terminal, datos: { ...terminal.datos, firma: anterior.datos.firma } })).codigo, 'prueba_terminal');
            assert.equal((await filas(norte, "SELECT FROM dispositivos_pos WHERE estado = 'activo'")).length, 0);
            assert.equal((await filas(norte, 'SELECT FROM cupos_operaciones')).length, 2);
            const respuestas = await Promise.all([enviar(terminal), enviar(terminal)]);
            const estado = resultado(respuestas[0]);
            assert.deepEqual(resultado(respuestas[1]), estado);
            dispositivoId = estado.resumen.terminalId;
            assert.deepEqual(estado.pasos.find(p => p.paso === 'terminal'), {
                paso: 'terminal', operacionId: terminal.operacionId, decision: 'emparejar', recursoId: String(dispositivoId)
            });
            assert.deepEqual(estado.resumen.cupos.terminales,
                { usados: 1, limite: 1, disponibles: 0, exceso: 0, permiteAlta: false });
            assert.deepEqual(await filas(norte, 'SELECT tipo, limite, revision_plan FROM cupos_operaciones ORDER BY confirmada_en'), [
                { tipo: 'alta', limite: 3, revision_plan: 1 }, { tipo: 'alta', limite: 3, revision_plan: 1 },
                { tipo: 'emparejamiento', limite: 1, revision_plan: 1 }
            ]);
            assert.equal((await filas(norte, 'SELECT FROM dispositivo_pruebas_usadas')).length, 1);
            assert.equal((await filas(sur, 'SELECT FROM dispositivos_pos')).length, 0);
            assert.ok(!JSON.stringify(estado).includes(terminal.datos.clavePublica));
            assert.ok(!JSON.stringify(estado).includes('developer'));
        });

        await t.test('confirma vigencia tras un corte central y abre el POS solo al terminar', async () => {
            // Ni el pool directo permite emitir una sesión ordinaria antes del alta.
            const emitir = () => enNorte(() => crearTokenSesion({
                id: cajeroId, nombre: 'Operador Uno', rol: 'user', deviceId: dispositivoId, tenantId: ids.norte
            }));
            await assert.rejects(emitir(), /sin acceso al tenant/);
            const cajero = { pos_session: 'invalida' };
            const abrir = async cookies => {
                actual = peticion('norte', cookies);
                if (cookies.pos_session) actual.headers.set('cookie', 'pos_session=' + cookies.pos_session);
                return abrirTurnoAction({ montoInicial: 20 });
            };
            assert.equal((await consultar('norte', cajero)).status, 403);
            assert.equal((await abrir(cajero)).status, 404);
            await assert.rejects(enNorte(() => abrirCaja(cajeroId, 20)), { status: 403 });
            const catalogo = entrada('catalogo', 'cargar_muestra');
            const muestra = resultado(await enviar(catalogo));
            assert.deepEqual(resultado(await enviar(catalogo)), muestra);
            assert.deepEqual(await filas(norte, 'SELECT nombre, precio::int FROM productos'), [{ nombre: 'Artículo de ejemplo', precio: 10 }]);
            assert.deepEqual(await filas(sur, 'SELECT id FROM productos'), []);
            const final = entrada('finalizar', 'confirmar');
            await control.query("ALTER TABLE plataforma_eventos ADD CONSTRAINT ensayo_asistente CHECK (operacion <> 'altas.vigencia')");
            assert.equal((await enviar(final)).status, 503);
            assert.equal(resultado(await consultar('norte', sesion)).estado, 'confirmacion_pendiente');
            assert.deepEqual(await filas(control, "SELECT etapa, inicio FROM plataforma_altas WHERE slug = 'norte'"),
                [{ etapa: 'incorporacion', inicio: null }]);
            assert.equal((await filas(control, 'SELECT FROM plataforma_suscripciones')).length, 0);
            await assert.rejects(enNorte(() => abrirCaja(cajeroId, 20)), { status: 403 });
            const retomada = (await abrirSesion('norte')).valores;
            await control.query('ALTER TABLE plataforma_eventos DROP CONSTRAINT ensayo_asistente');
            await norte.query('ALTER TABLE configuracion_negocio ADD CONSTRAINT ensayo_asistente CHECK (configurado = 0)');
            assert.equal((await confirmar('norte', retomada, final)).status, 503);
            assert.equal((await filas(control, 'SELECT FROM plataforma_suscripciones')).length, 1);
            cajero.pos_session = await emitir();
            assert.equal((await abrir(cajero)).status, 403);
            const recuperacion = { pos_session: await crearTokenSesion({ ...identidades.norte.usuario, tenantId: ids.norte }) };
            const pendiente = resultado(await consultar('norte', recuperacion));
            assert.equal(pendiente.estado, 'confirmacion_pendiente');
            assert.equal(pendiente.pasos.at(-1).operacionId, final.operacionId);
            await norte.query('ALTER TABLE configuracion_negocio DROP CONSTRAINT ensayo_asistente');
            const finales = await Promise.all([confirmar('norte', recuperacion, final),
                confirmar('norte', recuperacion, entrada('finalizar', 'confirmar'))]);
            const estado = resultado(finales[0]);
            assert.deepEqual(resultado(finales[1]), estado);
            assert.equal(estado.estado, 'completado');
            assert.equal(estado.pasoPendiente, null);
            assert.deepEqual(estado.resumen.faltantes, []);
            assert.deepEqual(await filas(control, "SELECT estado, database_name FROM control_tenants WHERE slug = 'norte'"),
                [{ estado: 'activo', database_name: plan.norte.base }]);
            assert.equal((await filas(control, "SELECT FROM plataforma_eventos WHERE operacion = 'altas.vigencia'")).length, 1);
            assert.equal((await filas(control, 'SELECT FROM plataforma_suscripciones')).length, 1);
            assert.equal((await filas(norte, "SELECT FROM eventos_auditoria WHERE entidad = 'configuracion_inicial'")).length, 7);
            assert.equal((await filas(norte, 'SELECT FROM cajas_fisicas')).length, 1);
            assert.equal((await filas(norte, "SELECT FROM usuarios WHERE activo = 1 AND rol = 'user'")).length, 1);
            assert.equal((await filas(norte, "SELECT FROM dispositivos_pos WHERE estado = 'activo'")).length, 1);
            assert.equal((await consultar('norte', cajero)).status, 403);
            assert.equal((await abrir({ pos_session: retomada.admicash_incorporacion })).status, 401);
            const turno = await abrir(cajero);
            assert.equal(turno.ok, true, JSON.stringify(turno));
            assert.deepEqual(await filas(norte, 'SELECT id, usuario_id, monto_inicial::int, estado FROM cajas'),
                [{ id: turno.data.cajaId, usuario_id: cajeroId, monto_inicial: 20, estado: 'abierta' }]);
        });

        await t.test('las omisiones son explícitas, la prueba se concede una vez y el negocio operativo conserva su sesión', async () => {
            const legado = await crearTenant({ nombre: 'Negocio previo', slug: 'operativo', databaseName: plan.operativo.base });
            await ejecutarMigracionesEnPool(operativo);
            await instalarInvitacionesEnPool(operativo);
            await operativo.query("INSERT INTO configuracion_negocio (id, nombre_negocio, configurado) VALUES (1,'Anterior',1)");
            const [usuario] = await filas(operativo, `INSERT INTO usuarios (tenant_id,nombre,nombre_usuario,pin_o_password,rol)
                VALUES ($1,'Dueño anterior','anterior',$2,'propietario') RETURNING id`, [legado.tenant_id, aleatorio()]);
            const ordinaria = { pos_session: await crearTokenSesion({ ...usuario, nombre: 'Dueño anterior', rol: 'propietario', tenantId: legado.tenant_id }) };
            const config = await filas(operativo, 'SELECT * FROM configuracion_negocio');
            const sesiones = await filas(operativo, 'SELECT * FROM sesiones_admin');
            assert.equal((await confirmar('operativo', ordinaria, entrada('identidad', 'definir', { nombre: 'Cambio' }))).status, 409);
            assert.equal((await exigirUsuarioSesion(peticion('operativo', ordinaria))).rol, 'propietario');
            assert.deepEqual(await filas(operativo, 'SELECT * FROM configuracion_negocio'), config);
            assert.deepEqual(await filas(operativo, 'SELECT * FROM sesiones_admin'), sesiones);
            await operativo.query("INSERT INTO cajas_fisicas (nombre) VALUES ('Caja anterior')");
            await ejecutarConContextoTenant(contextoOperativo(operativo, 'operativo', legado.tenant_id), () => abrirCaja(usuario.id, 12));
            assert.deepEqual(await filas(operativo, 'SELECT estado, monto_inicial::int FROM cajas'),
                [{ estado: 'abierta', monto_inicial: 12 }]);

            await sur.query("UPDATE configuracion_negocio SET nombre_negocio = 'Local existente' WHERE id = 1");
            for (const paso of [entrada('identidad', 'conservar'), entrada('operacion', 'conservar'),
                entrada('caja', 'crear', { nombre: 'Caja Sur' }), entrada('usuarios', 'omitir'), entrada('terminal', 'omitir')]) {
                resultado(await confirmar('sur', surCookie, paso));
            }
            await sur.query("INSERT INTO categorias (nombre) VALUES ('Preexistente')");
            assert.equal((await confirmar('sur', surCookie, entrada('catalogo', 'cargar_muestra'))).codigo, 'catalogo_existente');
            resultado(await confirmar('sur', surCookie, entrada('catalogo', 'omitir')));
            const final = entrada('finalizar', 'confirmar');
            const resultados = await Promise.all([confirmar('sur', surCookie, final), confirmar('sur', surCookie, final)]);
            assert.deepEqual(resultado(resultados[0]), resultado(resultados[1]));
            assert.deepEqual(await filas(control, 'SELECT (fin - inicio)::int AS dias FROM plataforma_pruebas WHERE tenant_id = $1',
                [ids.sur]), [{ dias: 7 }]);
            assert.equal((await filas(sur, 'SELECT FROM productos')).length, 0);
            assert.deepEqual(await filas(sur, 'SELECT nombre FROM categorias'), [{ nombre: 'Preexistente' }]);
            assert.equal((await filas(sur, 'SELECT FROM dispositivos_pos')).length, 0);
            assert.equal((await filas(sur, 'SELECT FROM cupos_operaciones')).length, 1);
        });
    });
});
