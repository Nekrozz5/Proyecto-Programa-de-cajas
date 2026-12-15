const test = require('node:test');
const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const postgres = require('../../database/postgres');
const registry = require('../../server/tenancy/tenant-registry');

test('registra EACCES al crear el directorio sin divulgar el mensaje interno', async (t) => {
    const codigoSalidaAnterior = process.exitCode;
    const bucketAnterior = process.env.BACKUP_S3_BUCKET;
    delete process.env.BACKUP_S3_BUCKET;
    t.after(() => {
        process.exitCode = codigoSalidaAnterior;
        if (bucketAnterior === undefined) delete process.env.BACKUP_S3_BUCKET;
        else process.env.BACKUP_S3_BUCKET = bucketAnterior;
    });

    const tenant = { tenant_id: 'tenant-prueba', slug: 'cafeteria', database_name: 'negocio_cafeteria' };
    const poolTenant = {
        async query() {
            return { rows: [{ nombre: tenant.database_name, control: false, usuarios_ajenos: false }] };
        }
    };
    t.mock.method(postgres, 'obtenerPool', () => ({}));
    t.mock.method(registry, 'obtenerTenantPorSlug', async () => tenant);
    t.mock.method(registry, 'obtenerPoolTenant', async () => poolTenant);
    const detalleInterno = 'detalle interno de prueba';
    const mkdirMock = t.mock.method(fsPromises, 'mkdir', async () => {
        throw Object.assign(new Error(detalleInterno), { code: 'EACCES' });
    });

    const rutaModulo = require.resolve('../../scripts/backup-postgres');
    delete require.cache[rutaModulo];
    t.after(() => { delete require.cache[rutaModulo]; });
    const { ejecutarRespaldos } = require(rutaModulo);
    const errores = [];
    t.mock.method(console, 'error', (linea) => errores.push(JSON.parse(linea)));
    t.mock.method(console, 'log', () => {});

    await ejecutarRespaldos('cafeteria');

    assert.equal(mkdirMock.mock.callCount(), 1);
    assert.equal(errores.length, 1);
    assert.equal(errores[0].codigo, 'EACCES');
    assert.equal(errores[0].motivo, 'Falló el respaldo PostgreSQL.');
    assert.ok(!JSON.stringify(errores[0]).includes(detalleInterno));
});
