const test = require('node:test');
const assert = require('node:assert/strict');
const { resolverMaxPool } = require('../../database/postgres');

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

test('distintas instancias del módulo reutilizan y cierran el mismo pool por URL', async () => {
    const ruta = require.resolve('../../database/postgres');
    const instancia = require(ruta);
    delete require.cache[ruta];
    const segundaInstancia = require(ruta);
    const url = 'postgresql://localhost/pos_prueba_pool';

    try {
        const pool = instancia.obtenerPool(url, { ssl: false });
        assert.ok(segundaInstancia.obtenerPool(url) === pool);
        await segundaInstancia.cerrarPoolsPostgres();
        assert.ok(instancia.obtenerPool(url, { ssl: false }) !== pool);
    } finally {
        await instancia.cerrarPoolsPostgres();
        await segundaInstancia.cerrarPoolsPostgres();
    }
});

test('el tiempo de inactividad se puede reducir para clústeres de pruebas', async () => {
    const { obtenerPool, cerrarPoolsPostgres } = require('../../database/postgres');
    const anterior = process.env.PG_POOL_IDLE_TIMEOUT_MS;
    const url = 'postgresql://localhost/pos_prueba_inactividad';

    try {
        delete process.env.PG_POOL_IDLE_TIMEOUT_MS;
        assert.equal(obtenerPool(url, { ssl: false }).options.idleTimeoutMillis, 30_000);
        await cerrarPoolsPostgres();
        process.env.PG_POOL_IDLE_TIMEOUT_MS = '1000';
        assert.equal(obtenerPool(url, { ssl: false }).options.idleTimeoutMillis, 1000);
        await cerrarPoolsPostgres();
        assert.equal(obtenerPool(url, { ssl: false, idleTimeoutMillis: 200 }).options.idleTimeoutMillis, 200);
        process.env.PG_POOL_IDLE_TIMEOUT_MS = 'abc';
        assert.throws(() => obtenerPool(url + '_invalida', { ssl: false }), /entero positivo/);
    } finally {
        await cerrarPoolsPostgres();
        if (anterior === undefined) delete process.env.PG_POOL_IDLE_TIMEOUT_MS;
        else process.env.PG_POOL_IDLE_TIMEOUT_MS = anterior;
    }
});
