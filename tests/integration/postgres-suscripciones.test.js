const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { registerHooks } = require('node:module');
const { conBasesPostgres, cabecerasNegocio } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearTokenSesion } = require('../../server/lib/sesion');
const planes = require('../../server/repositories/planes.repo');
const { aleatorio, resumen, crearCsrf, opcionesCookie } = require('../../server/lib/sesion-plataforma');
const calendario = require('../../server/domain/suscripciones');

const instalar = () => ejecutarMigracionesPlataforma({ suscripciones: true });
const permisos = ['sesion', 'negocios.leer', 'suscripciones.leer', 'suscripciones.gestionar', 'planes.leer'];
const clave = () => randomBytes(32).toString('hex');
const historial = async control => (await control.query('SELECT * FROM plataforma_migraciones ORDER BY version')).rows;
const contar = async control => (await control.query('SELECT count(*)::int AS n FROM plataforma_suscripciones')).rows[0].n;

test('16.03 · v3 opcional limpia, concurrente, incremental, repetible y transaccional', async () => {
    await conBasesPostgres(['limpia', 'antes', 'fallo', 'operativa'], async (pools, plan) => {
        const { limpia, antes, fallo, operativa } = pools;
        process.env.CONTROL_DATABASE_URL = plan.limpia.url;
        await ejecutarMigracionesControl();
        await Promise.all([instalar(), instalar()]);
        assert.deepEqual((await historial(limpia)).map(f => f.version), [1, 2, 3]);
        assert.equal(await contar(limpia), 0);

        process.env.CONTROL_DATABASE_URL = plan.antes.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma({ planes: true });
        const inicial = await historial(antes);
        assert.deepEqual(inicial.map(f => f.version), [1, 2]);
        const negocio = await crearTenant({ slug: 'anterior', nombre: 'Anterior', databaseName: 'anterior' });
        await antes.query(`INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
            VALUES ($1,1,'premium',1,$2)`, [negocio.tenant_id, randomUUID()]);
        const inventario = () => antes.query('SELECT * FROM control_tenants JOIN plataforma_asignaciones USING (tenant_id)');
        const previo = await inventario();
        await instalar();
        const versiones = await historial(antes);
        assert.deepEqual(versiones.slice(0, 2), inicial);
        assert.equal(versiones[2].version, 3);
        await ejecutarMigracionesPlataforma();
        await ejecutarMigracionesPlataforma({ planes: true });
        await instalar();
        assert.deepEqual(await historial(antes), versiones);
        assert.deepEqual((await inventario()).rows, previo.rows);
        assert.equal(await contar(antes), 0);

        process.env.CONTROL_DATABASE_URL = plan.fallo.url;
        await ejecutarMigracionesControl();
        await fallo.query('CREATE TABLE plataforma_suscripciones (prueba integer)');
        await assert.rejects(instalar(), { code: '42P07' });
        assert.deepEqual((await fallo.query(`SELECT to_regclass('plataforma_migraciones') AS historial,
            to_regclass('plataforma_planes') AS planes`)).rows, [{ historial: null, planes: null }]);
        await fallo.query('ALTER TABLE plataforma_suscripciones RENAME TO colision');
        await instalar();
        assert.equal(await contar(fallo), 0);
        await fallo.query('INSERT INTO plataforma_migraciones(version) VALUES (5)');
        await assert.rejects(instalar(), /Historial de plataforma incompatible/);

        process.env.CONTROL_DATABASE_URL = plan.operativa.url;
        await ejecutarMigracionesEnPool(operativa);
        await assert.rejects(instalar(), /base de control preparada/);
    });
});

async function escenario(t, ejecutar, operativo = false) {
    const previo = process.env;
    process.env = {
        ...previo, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: 'localhost',
        PORT: '3000', POS_E2E_BOUND_PORT: '3000', PANEL_HABILITADO: 'true', TRUST_PROXY: 'false',
        PANEL_ORIGEN: 'http://panel.localhost:3000', SESSION_SECRET: clave(),
        PANEL_SESSION_KEY: clave(), PANEL_TOTP_KEY_V1: clave()
    };
    t.after(() => { process.env = previo; });
    const acciones = await import('../../server/actions/suscripciones.actions.js');
    return conBasesPostgres(operativo ? ['control', 'a', 'b'] : ['control'], async (pools, plan) => {
        const { control } = pools;
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await instalar();
        const ids = {};
        for (const slug of ['a', 'b']) {
            ids[slug] = (await crearTenant({ slug, nombre: slug, databaseName: plan[slug]?.base ?? slug })).tenant_id;
        }
        const actor = randomUUID();
        await control.query(`INSERT INTO plataforma_identidad
            (id,usuario,password_hash,estado,permisos,factor,ultimo_paso)
            VALUES ($1,'titular',$2,'activa',$3,$4,1)`, [actor, clave(), permisos, clave()]);
        let headers;
        let csrf;
        t.mock.method(require('next/headers'), 'headers', async () => headers);
        async function panel(https = false) {
            const origen = https ? 'https://panel.admicash.com' : 'http://panel.localhost:3000';
            Object.assign(process.env, {
                PANEL_ORIGEN: origen, TENANT_HOST_SUFFIX: https ? 'admicash.com' : 'localhost',
                TRUST_PROXY: String(https), PANEL_PROXY_SECRET: clave()
            });
            const token = aleatorio();
            csrf = crearCsrf(origen, 'sesion', token);
            headers = new Headers({
                host: new URL(origen).host, origin: origen,
                cookie: opcionesCookie(origen, 'sesion').name + '=' + token
            });
            if (https) {
                headers.set('x-forwarded-proto', 'https');
                headers.set('x-panel-ingress', process.env.PANEL_PROXY_SECRET);
            }
            await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
                VALUES ($1,$2,now() - interval '1 second',now() - interval '1 second')`,
            [resumen(origen, 'sesion', token), actor]);
            return headers;
        }
        const entrada = await panel();
        let instante = '2024-01-31T04:00Z';
        const fecha = calendario.fechaLaPaz;
        // Solo se controla el reloj comercial. Sesión y CSRF siguen su curso.
        t.mock.method(calendario, 'fechaLaPaz', () => fecha(Date.parse(instante)));
        return ejecutar({
            pools, plan, control, ids, actor, entrada, panel,
            reloj: valor => { instante = valor; },
            local: (slug, token) => { headers = cabecerasNegocio(slug, token); },
            cambio: (tipo, efectivaDesde, revisionEsperada, tenantId = ids.a) =>
                ({ tipo, efectivaDesde, revisionEsperada, tenantId, operacionId: randomUUID() }),
            registrar: datos => acciones.registrarSuscripcionPlataforma({ csrf, ...datos }),
            consultar: (tenantId = ids.a) => acciones.consultarSuscripcionPlataforma({ csrf, tenantId }),
            fichaPlan: (tenantId = ids.a) => planes.consultarPlanes({ csrf, tenantId }),
            resumen: () => acciones.resumenSuscripcionesPlataforma({ csrf })
        });
    });
}

function resultado(res) {
    assert.equal(res.ok, true, res.error);
    return res.data;
}

test('16.03 · panel, origen, sesión, permiso por acción y auditoría sin formulario', t => escenario(t, async ({
    control, ids, actor, entrada, panel, registrar, consultar, resumen, cambio
}) => {
    const alta = cambio('alta', '2024-01-31', 0);
    const escritura = () => registrar(alta);
    const operaciones = [() => consultar(), resumen, escritura];
    assert.equal(resultado(await consultar()).estado, 'sin_registro');
    for (const accion of operaciones) {
        entrada.set('origin', 'http://a.localhost:3000');
        assert.equal((await accion()).status, 403);
        entrada.set('origin', process.env.PANEL_ORIGEN);
        entrada.set('host', 'a.localhost:3000');
        assert.equal((await accion()).status, 404);
        entrada.set('host', 'panel.localhost:3000');
        const enNegocio = await ejecutarConContextoTenant({ tenantId: ids.a, tenant: { tenant_id: ids.a } }, accion);
        assert.equal(enNegocio.status, 403);
    }
    assert.equal((await registrar({ ...alta, csrf: 'invalido' })).ok, false);
    assert.equal((await registrar({ ...alta, estado: 'activo' })).status, 400);
    assert.equal((await consultar(randomUUID())).status, 404);
    const autorizar = lista => control.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2', [lista, actor]);
    await autorizar(['sesion', 'negocios.leer', 'planes.leer']);
    for (const accion of operaciones) assert.equal((await accion()).motivo, 'permiso_suscripciones');
    await autorizar(permisos.filter(p => p !== 'suscripciones.gestionar'));
    assert.equal(resultado(await consultar()).puedeGestionar, false);
    assert.equal((await escritura()).status, 403);
    await autorizar(permisos.filter(p => p !== 'negocios.leer'));
    assert.equal((await escritura()).status, 403);
    await autorizar(permisos);
    const https = await panel(true);
    const prueba = https.get('x-panel-ingress');
    https.delete('x-panel-ingress');
    for (const accion of operaciones) assert.equal((await accion()).status, 403);
    assert.equal(await contar(control), 0);
    https.set('x-panel-ingress', prueba);
    assert.equal(resultado(await escritura()).revision, 1);
    assert.equal(resultado(await resumen()).totales.vigente, 1);
    assert.equal(resultado(await consultar()).puedeGestionar, true);
    await control.query('UPDATE plataforma_sesiones SET revocada_en = now() WHERE actor = $1', [actor]);
    for (const accion of operaciones) assert.equal((await accion()).ok, false);
    const { rows } = await control.query(`SELECT actor,operacion,destino,resultado,motivo,correlacion
        FROM plataforma_eventos WHERE operacion LIKE 'suscripciones.%'`);
    assert.ok(rows.some(e => e.operacion === 'suscripciones.gestionar' && e.actor === actor
        && e.destino === ids.a && e.correlacion === alta.operacionId && e.resultado === 'aceptado'));
    assert.ok(rows.some(e => e.motivo === 'permiso' && e.resultado === 'rechazado'));
    assert.ok(rows.some(e => e.operacion === 'suscripciones.resumen' && e.destino === null));
    assert.ok(rows.every(e => ['ok', 'permiso', 'entrada'].includes(e.motivo)));
    assert.equal(await contar(control), 1);
}));

test('16.03 · la misma renovación se aplica una vez y dos revisiones distintas compiten sin sobrescribir', t =>
    escenario(t, async ({ control, ids, registrar, consultar, reloj, cambio }) => {
        const alta = cambio('alta', '2024-01-31', 0);
        assert.equal(resultado(await registrar(alta)).venceEl, '2024-02-29');
        reloj('2024-02-29T04:01Z');
        const renovar = cambio('renovar', '2024-02-29', 1);
        const [primera, segunda] = await Promise.all([registrar(renovar), registrar(renovar)]);
        assert.equal(resultado(primera).venceEl, '2024-03-31');
        assert.deepEqual(segunda, primera);
        assert.equal(await contar(control), 2);
        const resultados = await Promise.all([registrar(cambio('renovar', '2024-03-10', 2)),
            registrar(cambio('cancelar', '2024-03-10', 2))]);
        assert.deepEqual(resultados.map(r => r.status).sort(), [200, 409]);
        reloj('2024-03-01T12:00Z');
        assert.deepEqual(await registrar(renovar), primera);
        for (const invalido of [
            { ...renovar, tipo: 'cancelar' }, { ...alta, tenantId: ids.b },
            cambio('renovar', '2024-02-28', 3), cambio('cancelar', '2024-03-05', 3),
            cambio('renovar', '2024-03-12', 1)
        ]) assert.equal((await registrar(invalido)).status, 409);
        const ficha = resultado(await consultar());
        assert.equal(ficha.revision, 3);
        assert.equal(ficha.revisionEfectiva, 2);
        assert.equal(ficha.venceEl, '2024-03-31');
        assert.deepEqual(ficha.historial.map(e => e.revision), [3, 2, 1]);
        assert.equal(resultado(await consultar(ids.b)).estado, 'sin_registro');
        await assert.rejects(control.query('UPDATE plataforma_suscripciones SET revision = 4 WHERE revision = 3'),
            /solo inserción/);
        assert.equal(await contar(control), 3);
        assert.ok((await control.query(`SELECT 1 FROM plataforma_eventos WHERE motivo='conflicto' AND destino=$1`,
            [ids.a])).rowCount > 0);
    }));

test('16.03 · un fallo al auditar el cambio revierte la suscripción y permite reintentar', t =>
    escenario(t, async ({ control, registrar, cambio }) => {
        const alta = cambio('alta', '2024-01-31', 0);
        await control.query(`CREATE TRIGGER simular_fallo BEFORE INSERT ON plataforma_eventos FOR EACH ROW
            WHEN (NEW.operacion = 'suscripciones.gestionar' AND NEW.resultado = 'aceptado')
            EXECUTE FUNCTION proteger_eventos_plataforma()`);
        const res = await registrar(alta);
        assert.equal(res.status, 503);
        assert.doesNotMatch(res.error, /inserción|simular_fallo|plataforma_eventos/);
        assert.equal(await contar(control), 0);
        await control.query('ALTER TABLE plataforma_eventos DISABLE TRIGGER simular_fallo');
        assert.equal(resultado(await registrar(alta)).revision, 1);
        assert.equal(await contar(control), 1);
    }));

test('16.03 · resumen y ficha usan los cortes efectivos y renovar no altera estados técnicos', t =>
    escenario(t, async ({ control, ids, reloj, cambio, consultar, registrar, resumen }) => {
        await control.query(`UPDATE control_tenants SET estado = CASE WHEN tenant_id=$1 THEN 'suspendido' ELSE 'migrando' END
            WHERE tenant_id IN ($1,$2)`, [ids.a, ids.b]);
        const registro = async () => (await control.query('SELECT * FROM control_tenants ORDER BY tenant_id')).rows;
        const anterior = await registro();
        resultado(await registrar(cambio('alta', '2024-01-31', 0)));
        resultado(await registrar(cambio('alta', '2024-02-02', 0, ids.b)));
        assert.deepEqual(resultado(await resumen()), {
            hoy: '2024-01-31', total: 2,
            totales: { sin_registro: 0, programada: 1, vigente: 1, gracia: 0, vencida: 0, cancelada: 0 },
            proximos: [{ tenantId: ids.a, venceEl: '2024-02-29' }, { tenantId: ids.b, venceEl: '2024-03-02' }],
            listado: [
                { tenantId: ids.a, slug: 'a', estadoTecnico: 'suspendido', estado: 'vigente',
                    proximoVencimiento: '2024-02-29', programado: null },
                { tenantId: ids.b, slug: 'b', estadoTecnico: 'migrando', estado: 'programada',
                    proximoVencimiento: '2024-03-02', programado: { tipo: 'alta', efectivaDesde: '2024-02-02' } }
            ]
        });
        reloj('2024-02-29T03:59Z');
        assert.equal(resultado(await resumen()).totales.vigente, 2);
        reloj('2024-02-29T04:01Z');
        assert.equal(resultado(await consultar()).estado, 'gracia');
        assert.equal(resultado(await resumen()).totales.gracia, 1);
        resultado(await registrar(cambio('renovar', '2024-02-29', 1)));
        assert.equal(resultado(await consultar()).estadoTecnico, 'suspendido');
        assert.equal(resultado(await consultar()).venceEl, '2024-03-31');
        resultado(await registrar(cambio('cancelar', '2024-03-15', 2)));
        resultado(await registrar(cambio('reactivar', '2024-04-01', 3)));
        reloj('2024-03-15T04:00Z');
        const actual = resultado(await consultar());
        assert.equal(actual.estado, 'cancelada');
        assert.equal(actual.proximaFecha, '2024-04-01');
        assert.equal(resultado(await consultar(ids.b)).estadoTecnico, 'migrando');
        const lista = resultado(await resumen());
        assert.deepEqual(lista.totales, { sin_registro: 0, programada: 0, vigente: 0, gracia: 0, vencida: 1, cancelada: 1 });
        assert.deepEqual(lista.proximos, [{ tenantId: ids.a, venceEl: '2024-05-01' }]);
        assert.deepEqual(lista.listado.map(n => n.estado), ['cancelada', 'vencida']);
        assert.deepEqual(lista.listado[0].programado, { tipo: 'reactivar', efectivaDesde: '2024-04-01' });
        reloj('2024-04-01T04:00Z');
        assert.equal(resultado(await consultar()).estado, 'vigente');
        assert.deepEqual(await registro(), anterior);
    }));

test('16.04 · el listado concilia todos los estados aunque haya más de diez vencimientos', t =>
    escenario(t, async ({ control, registrar, cambio, resumen }) => {
        for (let i = 1; i <= 12; i++) {
            const slug = 'local-' + i;
            const negocio = await crearTenant({ slug, nombre: slug, databaseName: slug });
            resultado(await registrar(cambio('alta', '2024-01-31', 0, negocio.tenant_id)));
        }
        const datos = resultado(await resumen());
        const inventario = await control.query('SELECT tenant_id FROM control_tenants ORDER BY tenant_id');
        assert.equal(datos.total, 14);
        assert.deepEqual(datos.listado.map(n => n.tenantId).sort(), inventario.rows.map(n => n.tenant_id));
        assert.equal(datos.totales.vigente, 12);
        assert.equal(datos.totales.sin_registro, 2);
        for (const [estado, cantidad] of Object.entries(datos.totales)) {
            assert.equal(datos.listado.filter(n => n.estado === estado).length, cantidad);
        }
        const ids = datos.listado.filter(n => n.proximoVencimiento === '2024-02-29').map(n => n.tenantId).sort();
        assert.equal(ids.length, 12);
        assert.deepEqual(datos.proximos.map(n => n.tenantId), ids.slice(0, 10));
    }));

async function accionesPos(t) {
    t.mock.method(require('next/cache'), 'revalidatePath', () => {});
    // Resolver como Next los imports sin extensión de estas dos acciones.
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (/\/(turnos|ventas)\.actions\.js$/.test(context.parentURL)
                && (specifier === 'next/cache' || specifier.startsWith('.')) && !specifier.endsWith('.js')) {
                return next(specifier + '.js', context);
            }
            return next(specifier, context);
        }
    });
    try {
        return {
            ...await import('../../server/actions/turnos.actions.js'),
            ...await import('../../server/actions/ventas.actions.js'),
            ...await import('../../server/actions/comparacion.actions.js')
        };
    } finally {
        hooks.deregister();
    }
}

async function prepararNegocios(pools, ids, plan) {
    process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ a: plan.a.url, b: plan.b.url });
    const tokens = {};
    for (const slug of ['a', 'b']) {
        const pool = pools[slug];
        const tenantId = ids[slug];
        const version = await ejecutarMigracionesEnPool(pool);
        const { rows } = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
        assert.deepEqual(rows.map(f => f.version), Array.from({ length: version }, (_, i) => i + 1));
        await pool.query("INSERT INTO cajas_fisicas (id,nombre) VALUES (1,'Principal'),(2,'Segunda')");
        await pool.query("INSERT INTO productos (id,nombre,precio) VALUES (1,'Producto',25)");
        await pool.query("INSERT INTO configuracion_negocio (id,nombre_negocio,configurado) VALUES (1,'Prueba',1)");
        await pool.query("INSERT INTO usuarios (id,tenant_id,nombre,nombre_usuario,pin_o_password,rol) VALUES (7,$1,'Ana','ana','','propietario'),(8,$1,'Luis','luis','','user')", [tenantId]);
        await pool.query("INSERT INTO dispositivos_pos (id,tenant_id,nombre,clave_publica,creado_por,estado) VALUES (1,$1,'Caja',$2,7,'activo')", [tenantId, clave()]);
        tokens[slug] = await crearTokenSesion({ tenantId, rol: 'propietario', id: 7, nombre: 'Ana' });
    }
    tokens.cajero = await crearTokenSesion({ tenantId: ids.a, rol: 'user', id: 8, nombre: 'Luis', deviceId: 1 });
    return tokens;
}

test('16.04 · solo el propietario y el administrador ven vigencia y límites del negocio autenticado', t =>
    escenario(t, async ({ control, pools, plan, ids, local, reloj, registrar, cambio }) => {
        const { consultarVigenciaLocalAction: leer } = await import('../../server/actions/suscripciones.actions.js');
        const tokens = await prepararNegocios(pools, ids, plan);
        resultado(await registrar(cambio('alta', '2024-01-31', 0)));
        resultado(await registrar(cambio('cancelar', '2024-03-01', 1)));
        await control.query(`INSERT INTO plataforma_asignaciones (tenant_id,revision,codigo,version,operacion_id)
            VALUES ($1,1,'estandar',1,$2)`, [ids.a, randomUUID()]);
        local('a', tokens.a);
        const esperado = {
            hoy: '2024-01-31', estado: 'vigente', venceEl: '2024-02-29', finGracia: '2024-03-03',
            programado: { tipo: 'cancelar', efectivaDesde: '2024-03-01' }, proximaFecha: '2024-02-29',
            apertura: true, consultar: true, filtrar: false
        };
        assert.deepEqual(resultado(await leer({ tenantId: ids.b })), esperado);
        for (const [id, rol] of [[9, 'admin'], [10, 'developer']]) {
            await pools.a.query(`INSERT INTO usuarios (id,tenant_id,nombre,nombre_usuario,pin_o_password,rol)
                VALUES ($1,$2,$3,$3,'',$3)`, [id, ids.a, rol]);
            local('a', await crearTokenSesion({ tenantId: ids.a, rol, id, nombre: rol }));
            if (rol === 'admin') assert.deepEqual(resultado(await leer()), esperado);
            else assert.equal((await leer()).status, 403);
        }
        local('a', tokens.cajero);
        assert.equal((await leer()).status, 403);
        local('b', tokens.a);
        assert.equal((await leer()).status, 401);
        local('b', tokens.b);
        assert.equal(resultado(await leer()).estado, 'sin_registro');
        local('a', tokens.a);
        reloj('2024-02-29T04:01Z');
        assert.equal(resultado(await leer()).estado, 'gracia');
        reloj('2024-03-01T04:01Z');
        const baja = resultado(await leer());
        assert.equal(baja.estado, 'cancelada');
        assert.deepEqual([baja.apertura, baja.consultar, baja.filtrar], [false, false, false]);
        const url = process.env.POSTGRES_TEST_URL;
        delete process.env.POSTGRES_TEST_URL;
        assert.equal(resultado(await leer()), null);
        process.env.POSTGRES_TEST_URL = url;
    }, true));

test('16.03 · POS aislado, cortes, recuperación del cobro, conciliación y fallo de consulta', t =>
    escenario(t, async ({ control, pools, plan, ids, local, reloj, cambio, registrar, panel, consultar, fichaPlan }) => {
        const pos = await accionesPos(t);
        const tokens = await prepararNegocios(pools, ids, plan);
        const abrir = (cajaFisicaId = 1) => pos.abrirTurnoAction({ cajaFisicaId, montoInicial: 100, tenantId: ids.b });
        const acceso = pos.obtenerAccesoComparacionAction;
        const comparar = () => pos.obtenerComparacionVentasAction({ tenantId: ids.b });
        const asignar = (codigo, revision) => control.query(`
            INSERT INTO plataforma_asignaciones (tenant_id,revision,codigo,version,operacion_id)
            VALUES ($1,$2,$3,1,$4)`, [ids.a, revision, codigo, randomUUID()]);
        await asignar('premium', 1);
        resultado(await registrar(cambio('alta', '2024-02-01', 0)));
        const prevista = resultado(await fichaPlan());
        assert.equal(prevista.acceso.consultar, false);
        assert.ok(prevista.catalogo.every(p => !p.acceso.consultar && !p.acceso.filtrar));
        local('a', tokens.a);
        assert.equal((await abrir()).status, 403);
        assert.equal(resultado(await acceso()).consultar, false);
        local('b', tokens.a);
        assert.equal((await abrir()).status, 401);
        local('b', tokens.b);
        assert.equal(resultado(await acceso()).filtrar, true);
        const b = resultado(await abrir());
        local('a', tokens.a);
        reloj('2024-03-01T03:59Z');
        assert.equal(resultado(await acceso()).filtrar, true);
        reloj('2024-03-01T04:01Z');
        assert.equal(resultado(await acceso()).filtrar, true);
        await asignar('estandar', 2);
        assert.equal(resultado(await acceso()).consultar, true);
        assert.equal(resultado(await acceso()).filtrar, false);
        await asignar('basico', 3);
        assert.equal(resultado(await acceso()).consultar, false);
        const { cajaId } = resultado(await abrir());
        assert.equal(cajaId, b.cajaId);
        await asignar('premium', 4);
        const ticket = {
            cajaId, claveVenta: randomUUID(), tenantId: ids.a, usuarioId: 7,
            items: [{ productoId: 1, cantidad: 1, precio: 25, nombre: 'Producto' }],
            metodoPago: 'efectivo', montoRecibido: 25, cambioEntregado: 0
        };
        reloj('2024-03-04T03:59Z');
        assert.equal(resultado(await acceso()).consultar, true);
        local('a', tokens.cajero);
        assert.equal((await acceso()).status, 403);
        local('a', tokens.a);
        reloj('2024-03-04T04:01Z');
        assert.equal(resultado(await acceso()).consultar, false);
        assert.equal((await comparar()).status, 403);
        local('a', tokens.cajero);
        assert.equal((await abrir(2)).status, 403);
        assert.equal((await pos.registrarVentaAction({ ...ticket, origen_offline: true })).status, 422);
        assert.equal((await pos.reabrirTurnoAction({ cajaId })).status, 403);
        local('a', tokens.a);
        assert.equal((await pos.registrarVentaAction({ ...ticket, origen_offline: true, created_at: new Date().toISOString() })).status, 422);
        assert.equal((await pools.a.query('SELECT id FROM movimientos')).rowCount, 0);
        const primera = resultado(await pos.registrarVentaAction(ticket)).venta;
        assert.equal(primera.claveVenta, ticket.claveVenta);
        await control.query('ALTER TABLE plataforma_suscripciones RENAME COLUMN vence_el TO corte_ilegible');
        assert.equal((await acceso()).status, 503);
        assert.equal((await comparar()).status, 503);
        assert.equal((await abrir(2)).status, 503);
        const cierre = { cajaId, efectivoReal: 125, qrReal: 0 };
        resultado(await pos.cerrarTurnoAction(cierre));
        const repetida = resultado(await pos.registrarVentaAction(ticket)).venta;
        assert.equal(repetida.movimientoId, primera.movimientoId);
        assert.equal(repetida.repetida, true);
        resultado(await pos.reabrirTurnoAction({ cajaId, motivo: 'Conciliar la venta pendiente' }));
        resultado(await pos.cerrarTurnoAction(cierre));
        const arqueos = await pools.a.query('SELECT estado, efectivo_esperado::int, diferencia_efectivo::int, veces_reabierta FROM cajas');
        assert.deepEqual(arqueos.rows, [{ estado: 'cerrada', efectivo_esperado: 125, diferencia_efectivo: 0, veces_reabierta: 1 }]);
        const pagos = await pools.a.query('SELECT monto::int FROM movimientos_pagos');
        assert.deepEqual(pagos.rows, [{ monto: 25 }]);
        assert.equal((await pools.b.query('SELECT 1 FROM movimientos')).rowCount, 0);
        assert.deepEqual((await pools.b.query('SELECT estado FROM cajas')).rows, [{ estado: 'abierta' }]);
        await panel();
        assert.equal((await consultar()).status, 503);
        await control.query('ALTER TABLE plataforma_suscripciones RENAME COLUMN corte_ilegible TO vence_el');
        assert.equal(resultado(await fichaPlan()).acceso.consultar, false);
        resultado(await registrar(cambio('reactivar', '2024-03-04', 1)));
        resultado(await registrar(cambio('cancelar', '2024-03-10', 2)));
        local('a', tokens.a);
        assert.equal(resultado(await acceso()).filtrar, true);
        reloj('2024-03-10T04:00Z');
        assert.equal((await abrir()).status, 403);
        assert.equal((await comparar()).status, 403);
        local('b', tokens.b);
        assert.equal(resultado(await acceso()).filtrar, true);
    }, true));

test('16.03 · controles fuera de laboratorio y detección de historial incoherente', t =>
    escenario(t, async ({ control, ids, registrar, consultar, cambio }) => {
        resultado(await registrar(cambio('alta', '2024-02-15', 0)));
        const enNegocio = fn => ejecutarConContextoTenant({ tenantId: ids.a, tenant: { tenant_id: ids.a } }, fn);
        await assert.rejects(enNegocio(planes.exigirAperturaLocal), { status: 403 });
        const url = process.env.POSTGRES_TEST_URL;
        delete process.env.POSTGRES_TEST_URL;
        assert.equal((await consultar()).status, 503);
        assert.equal((await registrar(cambio('renovar', '2024-03-01', 1))).status, 503);
        assert.equal(await contar(control), 1);
        assert.equal((await enNegocio(planes.accesoLocal)).filtrar, true);
        await enNegocio(planes.exigirAperturaLocal);
        process.env.POSTGRES_TEST_URL = url;
        await control.query('ALTER TABLE plataforma_suscripciones RENAME TO suscripciones_ausentes');
        await assert.rejects(enNegocio(planes.exigirAperturaLocal), { status: 503 });
        await assert.rejects(enNegocio(planes.accesoLocal), { status: 503 });
        assert.equal((await consultar()).status, 503);
    }));
