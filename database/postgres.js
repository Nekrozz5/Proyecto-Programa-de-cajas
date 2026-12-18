/**
 * Conexiones PostgreSQL perezosas para el control plane y los tenants.
 *
 * No abre conexiones durante `next build`. Cada URL recibe su propio pool y
 * nunca se construye a partir de datos enviados por el navegador.
 */
const { Pool } = require('pg');
const { readFileSync } = require('node:fs');

// Next puede cargar este módulo desde varios bundles del servidor.
// Todos deben reutilizar los mismos pools dentro del proceso.
const clavePools = Symbol.for('programa-cajas.poolsPostgres');
const pools = globalThis[clavePools] ??= new Map();

function obtenerSslDesdeEntorno() {
    if (process.env.PG_SSL !== 'true') return undefined;
    const caPath = String(process.env.PG_SSL_CA || '').trim();
    if (!caPath) return { rejectUnauthorized: true };
    return {
        rejectUnauthorized: true,
        ca: readFileSync(caPath, 'utf8')
    };
}

function resolverMaxPool(options = {}, env = process.env) {
    if (options.max != null) return Number(options.max);

    const valor = env.PG_POOL_MAX;
    if (valor === undefined || valor === '') {
        return env.NODE_ENV === 'production' ? 3 : 10;
    }

    const max = Number(valor);
    if (!Number.isInteger(max) || max < 1) {
        throw new Error('PG_POOL_MAX debe ser un entero mayor o igual a 1.');
    }
    return max;
}

function obtenerPool(databaseUrl, options = {}) {
    if (!databaseUrl || typeof databaseUrl !== 'string') {
        throw new Error('Se requiere una URL PostgreSQL para abrir la conexión.');
    }

    const clave = databaseUrl;
    if (!pools.has(clave)) {
        const idleTimeoutMillis = Number(options.idleTimeoutMillis || process.env.PG_POOL_IDLE_TIMEOUT_MS || 30_000);
        if (!Number.isInteger(idleTimeoutMillis) || idleTimeoutMillis < 1) {
            throw new Error('El tiempo de inactividad del pool PostgreSQL debe ser un entero positivo en milisegundos.');
        }
        pools.set(clave, new Pool({
            connectionString: databaseUrl,
            max: resolverMaxPool(options),
            idleTimeoutMillis,
            connectionTimeoutMillis: Number(options.connectionTimeoutMillis || 5_000),
            ssl: options.ssl ?? obtenerSslDesdeEntorno()
        }));
    }

    return pools.get(clave);
}

async function cerrarPoolsPostgres() {
    const abiertos = [...pools.values()];
    pools.clear();
    const cierres = await Promise.allSettled(abiertos.map((pool) => pool.end()));
    const fallo = cierres.find(({ status }) => status === 'rejected');
    if (fallo) throw fallo.reason;
}

async function enTransaccionPostgres(pool, ejecutar) {
    const client = await pool.connect();
    let errorRollback;
    try {
        await client.query('BEGIN');
        const resultado = await ejecutar(client);
        await client.query('COMMIT');
        return resultado;
    } catch (error) {
        await client.query('ROLLBACK').catch((errorCierre) => { errorRollback = errorCierre; });
        throw error;
    } finally {
        client.release(errorRollback);
    }
}

module.exports = { obtenerPool, cerrarPoolsPostgres, enTransaccionPostgres, obtenerSslDesdeEntorno, resolverMaxPool };
