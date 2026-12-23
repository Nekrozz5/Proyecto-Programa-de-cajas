const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool, Client } = require('pg');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant, configurarResolverSecretoTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant, obtenerContextoTenantActual } = require('../../server/tenancy/tenant-context');
const { crearUsuarioEnTenant } = require('../../server/repositories/auth.repo');
const { crearTokenSesion, verificarTokenSesion } = require('../../server/lib/sesion');
const { aleatorio, resumen, opcionesCookie, crearCsrf } = require('../../server/lib/sesion-plataforma');
const {
    listarNegociosPlataforma: listar, obtenerNegocioPlataforma: ficha, listarAuditoriaPlataforma: historial
} = require('../../server/actions/plataforma.actions.js');
const { asignarPlanPlataforma } = require('../../server/actions/planes.actions.js');
const { registrarSuscripcionPlataforma } = require('../../server/actions/suscripciones.actions.js');
const { consultarCuposPlataforma } = require('../../server/repositories/cupos.repo');
const { responderCasoSoportePlataforma } = require('../../server/actions/soporte.actions.js');

const origen = 'http://panel.localhost:3000';
const marca = 'MARCADOR_PRIVADO';
const fallo = `postgresql://prueba:${marca}@interno.invalid/base`;

function laboratorio(t, ejecutar, locales = []) {
    const previo = process.env;
    process.env = {
        ...previo, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: 'localhost',
        PORT: '3000', POS_E2E_BOUND_PORT: '3000', PANEL_HABILITADO: 'true', PANEL_ORIGEN: origen,
        PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio(), SESSION_SECRET: aleatorio()
    };
    t.after(() => {
        configurarResolverSecretoTenant(null);
        process.env = previo;
    });
    return conBasesPostgres(['control', ...locales], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma();
        const { control } = pools;
        // Sesión sintética posterior al segundo factor. La comprobación de la
        // cookie, la prueba CSRF, la vigencia y los permisos es la de 15.02.
        const actor = randomUUID();
        const token = aleatorio();
        await control.query(`INSERT INTO plataforma_identidad
            (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
            VALUES ($1, 'titular', $2, 'activa', '{sesion,negocios.leer,auditoria.leer}', $2, 1)`,
        [actor, marca]);
        await control.query(`INSERT INTO plataforma_sesiones (actor, resumen, mfa_en, actividad_en)
            VALUES ($1, $2, now(), now())`, [actor, resumen(origen, 'sesion', token)]);
        const csrf = crearCsrf(origen, 'sesion', token);
        const cookie = opcionesCookie(origen, 'sesion').name + '=' + token;
        const headers = new Headers({ host: 'panel.localhost:3000', origin: origen, cookie });
        t.mock.method(require('next/headers'), 'headers', async () => headers);
        const avisos = [];
        t.mock.method(console, 'warn', mensaje => avisos.push(mensaje));
        await ejecutar({ control, actor, csrf, cookie, headers, avisos, pools, plan });
        assert.ok(!JSON.stringify(avisos).includes(marca));
    });
}

function datos(respuesta) {
    assert.equal(respuesta.ok, true);
    assert.equal(respuesta.status, 200);
    assert.ok(!JSON.stringify(respuesta).includes(marca));
    return respuesta.data;
}

function rechazo(respuesta, status) {
    assert.equal(respuesta.ok, false);
    assert.equal(respuesta.status, status);
    assert.equal(respuesta.data, undefined);
    assert.ok(!JSON.stringify(respuesta).includes(marca));
}

test('15.03 · directorio vacío, totales de todo el filtro, fichas y fallos sin detalles técnicos', t =>
    laboratorio(t, async ({ control, actor, csrf }) => {
        const ceros = { activo: 0, migrando: 0, suspendido: 0, error: 0, archivado: 0 };
        const vacio = { total: 0, totales: ceros, negocios: [], siguiente: null };
        assert.deepEqual(datos(await listar({ csrf })), vacio);
        const ids = {};
        for (const [slug, estado, version, error] of [
            ['b-sur', 'migrando', 5, null], ['a-norte', 'activo', 7, null],
            ['c', 'error', 0, fallo], ['d', 'suspendido', 0, null], ['e', 'archivado', 3, null],
            ['f', 'error', 0, 'La base operativa no coincide con el registro del tenant.']
        ]) {
            ids[slug] = randomUUID();
            await control.query(`INSERT INTO control_tenants
                (tenant_id, nombre, slug, estado, schema_version, ultimo_error_provisionamiento,
                 database_name, database_secret_ref, plan)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7)`,
            [ids[slug], slug.includes('-') ? 'Café Central' : slug, slug, estado, version, error, marca]);
        }
        const norte = ids['a-norte'];
        const sur = ids['b-sur'];
        const fecha = '2025-04-02T12:13:14.000Z';
        await control.query('UPDATE control_tenants SET ultimo_backup_exitoso = $1 WHERE tenant_id = $2', [fecha, norte]);
        const filtro = { csrf, busqueda: '  cENTRal ', limite: 1 };
        const primera = datos(await listar(filtro));
        const segunda = datos(await listar({ ...filtro, cursor: primera.siguiente }));
        const totales = { ...ceros, activo: 1, migrando: 1 };
        const activo = { tenantId: norte, nombre: 'Café Central', slug: 'a-norte', estado: 'activo',
            version: 7, preparacion: 'completada' };
        const migrando = { tenantId: sur, nombre: 'Café Central', slug: 'b-sur', estado: 'migrando',
            version: 5, preparacion: 'en_curso' };
        assert.deepEqual(primera, { total: 2, totales, negocios: [activo], siguiente: 'a-norte' });
        assert.deepEqual(segunda, { total: 2, totales, negocios: [migrando], siguiente: null });
        assert.deepEqual(datos(await listar({ ...filtro, cursor: 'b-sur' })),
            { total: 2, totales, negocios: [], siguiente: null });
        assert.deepEqual(datos(await listar({ csrf, busqueda: '%_' })), vacio);
        assert.deepEqual(datos(await listar({ csrf, busqueda: 'SUR', estado: 'migrando' })),
            { total: 1, totales: { ...ceros, migrando: 1 }, negocios: [migrando], siguiente: null });
        assert.deepEqual(datos(await listar({ csrf, busqueda: norte })).negocios, [activo]);
        const todos = datos(await listar({ csrf }));
        assert.deepEqual(todos.totales, { activo: 1, migrando: 1, suspendido: 1, archivado: 1, error: 2 });
        assert.deepEqual(todos.negocios.map(n => n.preparacion),
            ['completada', 'en_curso', 'fallida', 'sin_registro', 'completada', 'error_configuracion']);
        assert.deepEqual(datos(await ficha({ csrf, tenantId: norte })), {
            ...activo, ultimaCopia: { estado: 'registrada', fecha, verificacion: 'sin_evidencia' }
        });
        assert.deepEqual(datos(await ficha({ csrf, tenantId: sur })), {
            ...migrando, ultimaCopia: { estado: 'sin_registro', fecha: null, verificacion: 'sin_evidencia' }
        });
        assert.equal(datos(await ficha({ csrf, tenantId: ids.c })).preparacion, 'fallida');
        const desconocido = randomUUID();
        rechazo(await ficha({ csrf, tenantId: desconocido }), 404);
        const eventos = datos(await historial({ csrf, actor, destino: norte })).eventos;
        assert.equal(eventos.length, 1);
        assert.equal(eventos[0].operacion, 'negocios.leer');
        assert.equal(eventos[0].resultado, 'aceptado');
        assert.equal(datos(await historial({ csrf, destino: desconocido })).eventos[0].resultado, 'rechazado');
        const { rows } = await control.query('SELECT actor, operacion, destino, resultado, motivo FROM plataforma_eventos');
        assert.ok(rows.some(e => e.actor === actor && e.operacion === 'auditoria.leer' && e.resultado === 'aceptado'));
        assert.doesNotMatch(JSON.stringify(rows), /MARCADOR_PRIVADO|Café|Central|a-norte|postgresql/i);
    }));

test('15.03 · historial por día boliviano, actor y destino sin repetir ni saltar eventos al auditar la lectura', t =>
    laboratorio(t, async ({ control, actor, csrf }) => {
        const destino = randomUUID();
        const otro = randomUUID();
        const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
        for (const [i, instante] of [
            '2025-01-02T03:59:59.999999Z', '2025-01-02T04:00:00Z', '2025-01-02T04:00:00Z',
            '2025-01-02T04:00:00.000001Z', '2025-01-03T03:59:59.999999Z',
            '2025-01-03T04:00:00Z', '2025-01-02T12:00:00Z'
        ].entries()) {
            await control.query(`INSERT INTO plataforma_eventos
                (id, instante, actor, destino, operacion, resultado, motivo, correlacion)
                VALUES ($1, $2, $3, $4, $5, 'rechazado', $6, gen_random_uuid())`,
            [ids[i], instante, i === 6 ? null : actor, i === 6 ? otro : destino,
                i === 4 ? fallo : 'ingreso', i === 4 ? marca : 'credencial']);
        }
        const dia = { csrf, desde: '2025-01-02', hasta: '2025-01-02' };
        const filtro = { ...dia, actor, destino, limite: 2 };
        const primera = datos(await historial(filtro));
        const segunda = datos(await historial({ ...filtro, cursor: primera.siguiente }));
        assert.deepEqual(primera.eventos.map(e => e.id), [ids[4], ids[3]]);
        assert.deepEqual(segunda.eventos.map(e => e.id), [ids[2], ids[1]]);
        assert.equal(segunda.siguiente, null);
        assert.equal(primera.eventos[0].operacion, 'otra');
        assert.equal(primera.eventos[0].motivo, 'otro');
        assert.equal(segunda.eventos[1].instante, '2025-01-02T04:00:00.000Z');
        assert.equal(segunda.eventos[1].motivo, 'credencial');
        assert.deepEqual(datos(await historial({ ...dia, destino: otro })).eventos.map(e => e.id), [ids[6]]);
        assert.deepEqual(datos(await historial({ ...dia, destino: otro, actor })).eventos, []);
        const antes = datos(await historial({ csrf, limite: 100 })).eventos;
        const inicio = datos(await historial({ csrf, limite: 2 }));
        const resto = datos(await historial({ csrf, limite: 100, cursor: inicio.siguiente }));
        assert.deepEqual(resto.eventos, antes.slice(1));
        assert.equal(resto.siguiente, null);
    }));

test('PANEL-002 y SOP-001 · el titular puede identificar los rechazos sin recibir el formulario', t =>
    laboratorio(t, async ({ control, actor, csrf }) => {
        for (const [operacion, ejecutar] of [
            ['planes.asignar', asignarPlanPlataforma],
            ['suscripciones.gestionar', registrarSuscripcionPlataforma],
            ['cupos.leer', consultarCuposPlataforma],
            ['soporte.panel.responder', responderCasoSoportePlataforma]
        ]) {
            rechazo(await ejecutar({ csrf, tenantId: randomUUID(), texto: marca }), 403);
            const { rows } = await control.query(`SELECT id, instante, correlacion
                FROM plataforma_eventos WHERE actor = $1 AND operacion = $2`, [actor, operacion]);
            assert.equal(rows.length, 1, operacion);
            const [fila] = rows;
            const { eventos } = datos(await historial({ csrf, actor }));
            assert.deepEqual(eventos.find(e => e.id === fila.id), {
                id: fila.id, instante: fila.instante.toISOString(), actor, destino: null,
                operacion, resultado: 'rechazado', motivo: operacion === 'soporte.panel.responder' ? 'otro' : 'permiso',
                correlacion: fila.correlacion
            });
        }
    }));

test('15.03 · acciones directas, dos negocios con IDs locales iguales y ninguna conexión operativa', t =>
    laboratorio(t, async ({ control, actor, csrf, cookie, headers, pools, plan }) => {
        const sesiones = [];
        const negocios = {};
        const roles = ['propietario', 'admin', 'developer'];
        configurarResolverSecretoTenant(async slug => plan[slug].url);
        for (const slug of ['a', 'b']) {
            const { tenant_id: tenantId } = await crearTenant({
                slug, nombre: slug, databaseName: plan[slug].base, databaseSecretRef: slug
            });
            negocios[slug] = tenantId;
            await ejecutarMigracionesEnPool(pools[slug]);
            for (const rol of roles) {
                const id = Number(await crearUsuarioEnTenant(pools[slug], tenantId, rol, rol, 'A1' + aleatorio(), rol));
                const token = await crearTokenSesion({ id, nombre: rol, rol, tenantId });
                assert.equal((await verificarTokenSesion(token))?.rol, rol);
                sesiones.push({ id, token });
            }
        }
        assert.deepEqual(sesiones.slice(0, 3).map(s => s.id), sesiones.slice(3).map(s => s.id));
        assert.notEqual(negocios.a, negocios.b);
        const acciones = [
            () => listar({ csrf }), () => ficha({ csrf, tenantId: negocios.a }), () => historial({ csrf })
        ];
        // Observar también las adquisiciones de conexiones que el POS dejó abiertas.
        const resolver = t.mock.fn(async slug => plan[slug].url);
        configurarResolverSecretoTenant(resolver);
        const destinos = new Set();
        const conectar = Pool.prototype.connect;
        const observador = t.mock.method(Pool.prototype, 'connect', function (...args) {
            destinos.add(this.options.connectionString);
            return conectar.apply(this, args);
        });
        try {
            for (const accion of acciones) datos(await accion());
            assert.equal(obtenerContextoTenantActual(), null);
            for (const { token } of sesiones) {
                headers.set('cookie', 'pos_session=' + token);
                for (const accion of acciones) rechazo(await accion(), 403);
            }
            headers.set('cookie', cookie);
            headers.set('host', 'a.localhost:3000');
            for (const accion of acciones) rechazo(await accion(), 404);
            headers.set('host', 'panel.localhost:3000');
            headers.set('origin', 'http://a.localhost:3000');
            rechazo(await listar({ csrf }), 403);
            headers.set('origin', origen);
            rechazo(await listar({}), 403);
            await ejecutarConContextoTenant(contextoOperativo(pools.a, 'a', negocios.a), async () => {
                for (const accion of acciones) rechazo(await accion(), 403);
            });
            await control.query("UPDATE plataforma_identidad SET permisos = '{sesion,auditoria.leer}' WHERE id = $1", [actor]);
            rechazo(await listar({ csrf }), 403);
            rechazo(await ficha({ csrf, tenantId: negocios.a }), 403);
            datos(await historial({ csrf }));
            await control.query("UPDATE plataforma_identidad SET permisos = '{sesion,negocios.leer}' WHERE id = $1", [actor]);
            rechazo(await historial({ csrf }), 403);
            datos(await listar({ csrf }));
            // Comprobar el estado de la cuenta mientras la sesión aún es válida.
            // El bloqueo definitivo revoca también las sesiones mediante trigger.
            await control.query(`UPDATE plataforma_identidad SET estado = 'reinscripcion',
                permisos = '{sesion,negocios.leer,auditoria.leer}' WHERE id = $1`, [actor]);
            for (const accion of acciones) rechazo(await accion(), 401);
            await control.query("UPDATE plataforma_identidad SET estado = 'activa' WHERE id = $1", [actor]);
            for (const accion of acciones) datos(await accion());
            await control.query('UPDATE plataforma_sesiones SET revocada_en = now() WHERE actor = $1', [actor]);
            for (const accion of acciones) rechazo(await accion(), 401);
            await control.query("UPDATE plataforma_identidad SET estado = 'bloqueada' WHERE id = $1", [actor]);
            for (const accion of acciones) rechazo(await accion(), 401);
            assert.deepEqual(destinos, new Set([plan.control.url]));
            assert.equal(resolver.mock.callCount(), 0);
        } finally {
            observador.mock.restore();
        }
    }, ['a', 'b']));

test('15.03 · entradas acotadas, error de auditoría sin entrega de datos ni trazas sensibles', t =>
    laboratorio(t, async ({ control, csrf, avisos }) => {
        for (const filtro of [
            { limite: 0 }, { limite: 101 }, { limite: 1.5 }, { limite: '1' }, { estado: 'otro' },
            { cursor: fallo }, { busqueda: 'a'.repeat(101) }, { busqueda: ['x'] }, { permiso: 'sesion' }
        ]) rechazo(await listar({ csrf, ...filtro }), 400);
        rechazo(await ficha({ csrf, tenantId: fallo }), 400);
        for (const filtro of [
            { limite: 101 }, { desde: '2025-02-29' }, { hasta: 'ayer' }, { desde: '2025-01-02', hasta: '2025-01-01' },
            { actor: 1 }, { destino: fallo }, { cursor: '2025-01-01' }
        ]) rechazo(await historial({ csrf, ...filtro }), 400);
        const { tenant_id: tenantId } = await crearTenant({ nombre: 'Prueba', slug: 'local', databaseName: marca });
        const consulta = Client.prototype.query;
        let fichaRegistrada = false;
        const simularFallo = t.mock.method(Client.prototype, 'query', function (sql, ...args) {
            if (typeof sql === 'string' && sql.includes('INSERT INTO plataforma_eventos')) {
                // Dejar insertar el evento de ficha y fallar en la auditoría
                // de acceso del titular para comprobar que ambos se revierten.
                if (!args[0].includes(tenantId)) throw new Error(fallo);
                fichaRegistrada = true;
            }
            return consulta.call(this, sql, ...args);
        });
        try {
            rechazo(await listar({ csrf }), 503);
            rechazo(await ficha({ csrf, tenantId }), 503);
            rechazo(await historial({ csrf }), 503);
        } finally {
            simularFallo.mock.restore();
        }
        assert.equal(avisos.length, 3);
        assert.equal(fichaRegistrada, true);
        assert.deepEqual((await control.query('SELECT id FROM plataforma_eventos WHERE destino = $1', [tenantId])).rows, []);
        assert.equal(datos(await ficha({ csrf, tenantId })).tenantId, tenantId);
    }));
