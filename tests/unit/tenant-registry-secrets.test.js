const test = require('node:test');
const assert = require('node:assert/strict');

const {
    configurarResolverSecretoTenant,
    obtenerPoolTenant
} = require('../../server/tenancy/tenant-registry');
const { cerrarPoolsPostgres } = require('../../database/postgres');

const TENANT = {
    tenant_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    slug: 'cafeteria',
    database_secret_ref: 'tenant/cafeteria/database'
};

test('un tenant con referencia de secreto usa el resolver configurado y verifica la base', async t => {
    const tenant = { ...TENANT, database_name: 'cafeteria', base_oid: 1, generacion_acceso: 'primera' };
    const query = t.mock.method(require('pg').Pool.prototype, 'query', async () => ({
        rows: [{ oid: 1, datname: 'cafeteria' }]
    }));
    let argumentos;
    configurarResolverSecretoTenant(async (...valores) => {
        argumentos = valores;
        return 'postgresql://usuario:clave@localhost:5432/cafeteria'; // gitleaks:allow
    });

    try {
        const pool = await obtenerPoolTenant(tenant);
        assert.ok(pool);
        assert.deepEqual(argumentos, [TENANT.database_secret_ref, tenant]);
        assert.equal(query.mock.callCount(), 1);
        await assert.rejects(obtenerPoolTenant({ ...tenant, base_oid: 2 }), { status: 503 });
        await assert.rejects(obtenerPoolTenant(TENANT), { status: 503 });
    } finally {
        configurarResolverSecretoTenant(null);
        await cerrarPoolsPostgres();
    }
});

test('un tenant con referencia de secreto falla si no existe resolver cloud', async () => {
    const mapaPrevio = process.env.TENANT_DATABASE_URLS_JSON;
    configurarResolverSecretoTenant(null);
    delete process.env.TENANT_DATABASE_URLS_JSON;

    try {
        await assert.rejects(
            obtenerPoolTenant(TENANT),
            /requiere un resolver de secretos configurado/
        );
    } finally {
        if (mapaPrevio === undefined) delete process.env.TENANT_DATABASE_URLS_JSON;
        else process.env.TENANT_DATABASE_URLS_JSON = mapaPrevio;
    }
});

