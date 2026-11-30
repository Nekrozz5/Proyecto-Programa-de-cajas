const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: esperar } = require('node:timers/promises');
const { obtenerPool, resolverMaxPool } = require('../database/postgres');
const { conBasesPostgres } = require('./postgres-fixture');

test('resolverMaxPool aplica la precedencia y los valores por entorno', () => {
    assert.equal(resolverMaxPool({}, { NODE_ENV: 'production' }), 3);
    assert.equal(resolverMaxPool({}, { NODE_ENV: 'development' }), 10);
    assert.equal(resolverMaxPool({}, {}), 10);
    assert.equal(resolverMaxPool({}, { NODE_ENV: 'production', PG_POOL_MAX: '4' }), 4);
    assert.equal(resolverMaxPool({}, { NODE_ENV: 'production', PG_POOL_MAX: '' }), 3);
    assert.equal(resolverMaxPool({}, { NODE_ENV: 'development', PG_POOL_MAX: '' }), 10);
    assert.equal(resolverMaxPool({ max: 5 }, { PG_POOL_MAX: '3' }), 5);
    assert.equal(resolverMaxPool({ max: 5 }, { PG_POOL_MAX: 'abc' }), 5);
});

test('resolverMaxPool rechaza un PG_POOL_MAX inválido', () => {
    for (const valor of ['0', '-1', '2.5', 'abc']) {
        assert.throws(() => resolverMaxPool({}, { PG_POOL_MAX: valor }), /PG_POOL_MAX.*entero/);
    }
});

test('cuatro pools de tenant respetan sus límites y liberan sus conexiones inactivas', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async () => {
    const anterior = process.env.PG_POOL_MAX;
    process.env.PG_POOL_MAX = '3';

    try {
        await conBasesPostgres(['tenant1', 'tenant2', 'tenant3', 'tenant4'], async (poolsFixture, plan) => {
            const tenants = Object.entries(plan).map(([nombre, { url }]) => ({
                nombre,
                url,
                pool: obtenerPool(url, { idleTimeoutMillis: 200, ssl: poolsFixture[nombre].options.ssl }),
                maxConexiones: 0
            }));
            let maxTotal = 0;

            function muestrear() {
                let total = 0;
                for (const tenant of tenants) {
                    const conexiones = tenant.pool.totalCount;
                    tenant.maxConexiones = Math.max(tenant.maxConexiones, conexiones);
                    total += conexiones;
                }
                maxTotal = Math.max(maxTotal, total);
            }

            const consultas = tenants.flatMap(({ pool }) =>
                Array.from({ length: 8 }, () => pool.query('SELECT pg_sleep(0.2)'))
            );
            muestrear();
            const intervalo = setInterval(muestrear, 20);
            try {
                const resultados = await Promise.allSettled(consultas);
                for (const resultado of resultados) {
                    if (resultado.status === 'rejected') throw resultado.reason;
                }
                muestrear();
            } finally {
                clearInterval(intervalo);
            }

            for (const { nombre, maxConexiones } of tenants) {
                assert.equal(maxConexiones, 3, `${nombre} debe alcanzar el límite de 3 sin superarlo`);
            }
            assert.ok(maxTotal <= 12, `Los pools alcanzaron ${maxTotal} conexiones en conjunto`);

            const plazo = performance.now() + 5_000;
            while (tenants.some(({ pool }) => pool.totalCount > 0) && performance.now() < plazo) {
                await esperar(25);
            }
            for (const { nombre, url, pool } of tenants) {
                assert.equal(pool.totalCount, 0, `${nombre} debe liberar todas sus conexiones inactivas`);
                assert.equal(obtenerPool(url), pool, `${nombre} debe conservar el mismo pool`);
            }
        });
    } finally {
        if (anterior === undefined) delete process.env.PG_POOL_MAX;
        else process.env.PG_POOL_MAX = anterior;
    }
});
