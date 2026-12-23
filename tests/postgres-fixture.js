const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const { fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool } = require('pg');
const { cerrarPoolsPostgres } = require('../database/postgres');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { crearTenant } = require('../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../server/repositories/db');
const { crearUsuario } = require('../server/repositories/auth.repo');
const { escenarios, prepararDatosComerciales } = require('./e2e/helpers/datos-comerciales');

function urlPruebas(valor = process.env.POSTGRES_TEST_URL) {
    if (!valor) {
        throw new Error('Configura POSTGRES_TEST_URL con una base de mantenimiento y permiso CREATEDB.');
    }
    let url;
    try {
        url = new URL(valor);
    } catch {
        throw new Error('POSTGRES_TEST_URL no es una URL PostgreSQL válida.');
    }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/postgres') {
        throw new Error('POSTGRES_TEST_URL debe apuntar a la base de mantenimiento postgres.');
    }
    const parametros = ['host', 'port', 'user', 'sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey', 'application_name'];
    if ([...url.searchParams.keys()].some((clave) => !parametros.includes(clave))) {
        throw new Error('POSTGRES_TEST_URL contiene parámetros de conexión no admitidos.');
    }
    const hosts = url.searchParams.getAll('host');
    if (url.hostname ? hosts.length : hosts.length !== 1 || !hosts[0].startsWith('/')) {
        throw new Error('POSTGRES_TEST_URL requiere un servidor explícito o un único socket local.');
    }
    return url;
}

function planificarBases(mantenimiento, nombres) {
    const prefijo = `pos_f3_${randomBytes(10).toString('hex')}`;
    return Object.fromEntries(nombres.map((nombre, indice) => {
        const url = new URL(mantenimiento);
        const base = `${prefijo}_${indice}`;
        url.pathname = `/${base}`;
        return [nombre, { base, url: url.toString() }];
    }));
}

async function conBasesPostgres(nombres, ejecutar, opcionesPool = {}) {
    const mantenimiento = urlPruebas();
    const plan = planificarBases(mantenimiento, nombres);
    const ssl = process.env.PG_SSL === 'true' ? { rejectUnauthorized: false } : undefined;
    const admin = new Pool({ connectionString: mantenimiento.toString(), ssl, connectionTimeoutMillis: 5000 });
    const conexiones = ['CONTROL_DATABASE_URL', 'TENANT_DATABASE_URL', 'TENANT_DATABASE_URLS_JSON'];
    const anteriores = conexiones.map((clave) => [clave, process.env[clave]]);
    const creadas = [];
    const pools = {};
    const erroresOperacion = [];
    const erroresLimpieza = [];

    async function limpiar(accion, ejecutarLimpieza) {
        try {
            await ejecutarLimpieza();
        } catch (error) {
            const codigo = /^[A-Z0-9]{5}$/.test(error?.code) ? ` (${error.code})` : '';
            erroresLimpieza.push(new Error(`${accion}${codigo}.`));
        }
    }

    try {
        // Ningún resolver de la aplicación debe heredar destinos del entorno local.
        for (const clave of conexiones) delete process.env[clave];
        const { rows: [destino] } = await admin.query(`
            SELECT current_database() = 'postgres'
                AND to_regclass('public.control_tenants') IS NULL
                AND to_regclass('public.schema_migrations') IS NULL AS mantenimiento
        `);
        if (!destino.mantenimiento) throw new Error('Se requiere una base de mantenimiento separada del POS.');
        for (const [nombre, { base, url }] of Object.entries(plan)) {
            // Solo se eliminan nombres generados por el fixture y creados por esta ejecución.
            if (!/^pos_f3_[a-f0-9]{20}_\d+$/.test(base) || new URL(url).pathname !== `/${base}`) {
                throw new Error('Identificador inválido para una base temporal PostgreSQL.');
            }
            await admin.query(`CREATE DATABASE ${base} TEMPLATE template0`);
            creadas.push(base);
            pools[nombre] = new Pool({ ...opcionesPool, connectionString: url, ssl, connectionTimeoutMillis: 5000 });
            const { rows: [actual] } = await pools[nombre].query('SELECT current_database() AS base');
            if (actual.base !== base) throw new Error('La conexión no corresponde a la base temporal creada.');
        }
        return await ejecutar(pools, plan);
    } catch (error) {
        erroresOperacion.push(error);
        throw error;
    } finally {
        await limpiar('No se pudieron cerrar los pools de la aplicación', cerrarPoolsPostgres);
        await Promise.all(Object.entries(pools).map(([nombre, pool]) =>
            limpiar(`No se pudo cerrar el pool temporal ${nombre}`, () => pool.end())
        ));
        for (const base of creadas.reverse()) {
            await limpiar(`No se pudo eliminar la base temporal ${base}`, async () => {
                try {
                    await admin.query(`DROP DATABASE ${base}`);
                } catch (error) {
                    if (error.code !== '55006') throw error;
                    await admin.query(`DROP DATABASE ${base} WITH (FORCE)`);
                }
            });
        }
        await limpiar('No se pudo cerrar el pool de mantenimiento', () => admin.end());
        for (const [clave, valor] of anteriores) {
            if (valor === undefined) delete process.env[clave];
            else process.env[clave] = valor;
        }
        if (erroresLimpieza.length) {
            const detalle = erroresLimpieza.map(({ message }) => message).join(' ');
            throw new AggregateError([...erroresOperacion, ...erroresLimpieza], `Falló la limpieza de PostgreSQL. ${detalle}`);
        }
    }
}

function contextoOperativo(pool, slug = 'fixture', tenantId = randomUUID()) {
    return { pool, tenantId, tenant: { tenant_id: tenantId, slug } };
}

// El escenario elige el host de destino independientemente de la cookie firmada.
function cabecerasNegocio(slug, token) {
    const host = `${slug}.localhost:${process.env.PORT || 3000}`;
    const headers = new Headers({ host, origin: `http://${host}` });
    if (token) headers.set('cookie', `pos_session=${token}`);
    return headers;
}

function simularPeticionAccion(t, slugInicial) {
    const previas = ['TENANCY_MODE', 'TENANT_HOST_SUFFIX'].map(k => [k, process.env[k]]);
    process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
    process.env.TENANT_HOST_SUFFIX = 'localhost';
    t.after(() => {
        for (const [nombre, valor] of previas) {
            if (valor === undefined) delete process.env[nombre];
            else process.env[nombre] = valor;
        }
    });
    let peticion = cabecerasNegocio(slugInicial);
    t.mock.method(require('next/headers'), 'headers', async () => peticion);
    return (slug, token) => { peticion = cabecerasNegocio(slug, token); };
}

function correrPlaywright(env, args) {
    return new Promise((resolve, reject) => {
        const proceso = spawn(process.execPath, [require.resolve('@playwright/test/cli'), 'test', ...args], {
            env, stdio: 'inherit', windowsHide: true,
        });
        proceso.once('error', reject);
        proceso.once('close', (codigo) => resolve(codigo ?? 1));
    });
}

async function prepararRutasPos(port) {
    // Next compila bajo demanda. Evitar que la primera carga del POS agote
    // los 5 s de /api/health o recargue la página mientras se lee /api/caja.
    const { request } = require('@playwright/test');
    const api = await request.newContext({
        baseURL: `http://127.0.0.1:${port}`,
        extraHTTPHeaders: { host: `cafeteria.localhost:${port}` },
    });
    try {
        for (const ruta of ['/caja/pos', '/api/caja', '/api/health']) {
            const respuesta = await api.get(ruta);
            if (!respuesta.ok()) throw new Error(`Error al preparar ${ruta} para E2E (HTTP ${respuesta.status()}).`);
        }
    } finally {
        await api.dispose();
    }
}

async function conServidorE2E(env, ejecutar) {
    // Las sesiones sintéticas del panel deben usar el mismo entorno que Next.
    const entorno = { ...env, NODE_ENV: 'development' };
    const proceso = fork(__filename, ['--servidor-e2e'], {
        env: { ...entorno, NEXT_TELEMETRY_DISABLED: '1' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
    });
    const cerrado = once(proceso, 'exit');
    try {
        const [port] = await Promise.race([
            once(proceso, 'message', { signal: AbortSignal.timeout(120_000) }),
            cerrado.then(() => { throw new Error('El servidor Next de E2E terminó durante el arranque.'); })
        ]);
        await prepararRutasPos(port);
        return await ejecutar({ ...entorno, POS_E2E_BOUND_PORT: String(port) });
    } finally {
        if (proceso.connected) proceso.disconnect();
        await cerrado;
    }
}

async function iniciarServidorE2E() {
    const hostname = '127.0.0.1';
    const server = createServer();
    const portSolicitado = Number(process.env.POS_E2E_PORT || 0);
    server.listen(portSolicitado, hostname);
    await once(server, 'listening');
    const { port } = server.address();
    Object.assign(process.env, {
        PORT: String(port),
        POS_E2E_BOUND_PORT: String(port),
        PANEL_HABILITADO: 'true',
        PANEL_ORIGEN: `http://panel.localhost:${port}`,
        TRUST_PROXY: 'false',
        ALLOWED_ORIGINS: `*.localhost:${port}`,
    });
    const app = require('next')({ dev: true, hostname, port, httpServer: server });
    await app.prepare();
    // Observar también adquisiciones de conexiones ya abiertas, sin atribuir a la
    // petición el trabajo periódico de los procesadores que recorren los negocios.
    const peticion = new AsyncLocalStorage();
    const conectar = Pool.prototype.connect;
    Pool.prototype.connect = function (...args) {
        const respuesta = peticion.getStore();
        if (respuesta && !respuesta.headersSent && this.options.connectionString !== process.env.CONTROL_DATABASE_URL) {
            respuesta.setHeader('x-e2e-operativa', '1');
        }
        return conectar.apply(this, args);
    };
    const atender = app.getRequestHandler();
    const origenes = new Set(['cafeteria.localhost', 'segunda-cafeteria.localhost', 'panel.localhost', 'ajeno.test']
        .map((host) => `http://${host}:${port}`));
    server.on('request', (req, res) => {
        if (origenes.has(req.headers.origin)) res.setHeader('x-e2e-origen', req.headers.origin);
        return peticion.run(res, () => atender(req, res));
    });
    process.send(port);
}

function prepararPlaywright(args) {
    // El escenario de tickets necesita inicializar otro-negocio desde cero.
    const soloRecuperacion = args.filter(a => !a.startsWith('-')).join(' ') === 'recuperacion-pos.spec.js';
    const negocios = ['cafeteria', 'otro-negocio', 'segunda-cafeteria',
        ...(soloRecuperacion ? [escenarios.recuperacion] : Object.values(escenarios))];
    // Alta e invitaciones necesitan bases vacías fuera del inventario. Cada intento
    // de invitaciones (inicial y dos reintentos de CI) puede dejar la suya migrada.
    // El fixture las elimina una vez cerrados Playwright y el servidor Next.
    const invitaciones = ['invitacion', 'invitacionReintento1', 'invitacionReintento2'];
    return conBasesPostgres(['control', ...negocios, 'altaVacia', ...invitaciones, 'recuperada'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma();
        const env = {
            ...process.env,
            TENANCY_MODE: 'AWS_MULTI_TENANT',
            TENANT_HOST_SUFFIX: 'localhost',
            // El procesador de cierres recorre más de 90 bases en menos de un
            // segundo. Liberar los clientes ociosos durante el recorrido deja
            // conexiones para el POS y el cotejo simultáneo de origen y copia.
            PG_POOL_MAX: '3',
            PG_POOL_IDLE_TIMEOUT_MS: '100',
            TENANT_DATABASE_URL: plan.cafeteria.url,
            TENANT_DATABASE_URLS_JSON: JSON.stringify(Object.fromEntries(
                negocios.map((slug) => [slug, plan[slug].url])
            )),
            SESSION_SECRET: randomBytes(32).toString('hex'),
            PANEL_SESSION_KEY: randomBytes(32).toString('hex'),
            PANEL_TOTP_KEY_V1: randomBytes(32).toString('hex'),
            POS_E2E_CLAVE: `A1${randomBytes(16).toString('hex')}`,
            POS_E2E_PIN: String(randomInt(1000, 10000)),
            SMTP_USER: '',
            SMTP_PASS: '',
        };
        for (const slug of negocios) {
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: plan[slug].base });
            await ejecutarMigracionesEnPool(pools[slug]);
            if (slug === 'cafeteria' || slug === 'segunda-cafeteria') {
                const cafeteria = slug === 'cafeteria';
                await pools[slug].query(
                    'INSERT INTO configuracion_negocio (id, nombre_negocio, configurado) VALUES (1, $1, 1)',
                    [cafeteria ? 'Cafetería de prueba' : 'Segundo negocio de prueba']
                );
                if (cafeteria) env.POS_E2E_TENANT_ID = tenant.tenant_id;
                await ejecutarConContextoTenant(contextoOperativo(pools[slug], slug, tenant.tenant_id), async () => {
                    await crearUsuario('Propietario E2E', env.POS_E2E_CLAVE, 'propietario');
                    await crearUsuario('Cajero E2E', env.POS_E2E_PIN, 'user');
                });
            } else if (slug === 'otro-negocio') {
                env.POS_E2E_OTRO_TENANT_ID = tenant.tenant_id;
            } else {
                await ejecutarConContextoTenant(contextoOperativo(pools[slug], slug, tenant.tenant_id), async () => {
                    await crearUsuario('Propietario E2E', env.POS_E2E_CLAVE, 'propietario');
                    await crearUsuario('Administrador E2E', env.POS_E2E_CLAVE, 'admin');
                    await crearUsuario('Cajero E2E', env.POS_E2E_PIN, 'user');
                });
                await prepararDatosComerciales(pools[slug]);
            }
        }
        const conexiones = JSON.parse(env.TENANT_DATABASE_URLS_JSON);
        conexiones[escenarios.recuperacion] = plan.recuperada.url;
        env.TENANT_DATABASE_URLS_JSON = JSON.stringify(conexiones);
        return conServidorE2E(env, (entorno) => correrPlaywright({
            ...entorno,
            POS_E2E_ORIGEN_RECUPERACION: plan[escenarios.recuperacion].url,
            POS_E2E_BASE_ALTA: plan.altaVacia.base,
            POS_E2E_BASES_INVITACION: JSON.stringify(invitaciones.map(nombre => plan[nombre].base)),
        }, args));
    }, { max: 1, idleTimeoutMillis: 1000 });
}

if (require.main === module) {
    if (process.argv[2] === '--servidor-e2e' && process.send) {
        process.once('disconnect', () => process.exit(0));
        iniciarServidorE2E().catch(() => process.exit(1));
    } else {
        prepararPlaywright(process.argv.slice(2))
            .then((codigo) => { process.exitCode = codigo; })
            .catch((error) => {
                const codigo = /^[A-Z0-9]{5}$/.test(error.code) ? ` (${error.code})` : '';
                console.error(`Falló la preparación o limpieza de Playwright PostgreSQL${codigo}.`);
                process.exitCode = 1;
            });
    }
}

module.exports = {
    urlPruebas, conBasesPostgres, contextoOperativo, cabecerasNegocio, simularPeticionAccion
};
