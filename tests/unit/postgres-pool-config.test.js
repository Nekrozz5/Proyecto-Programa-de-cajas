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
