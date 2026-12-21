const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { S3Client } = require('@aws-sdk/client-s3');
const { conBasesPostgres } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { listarTenantsParaMantenimiento } = require('../../server/tenancy/tenant-registry');
const { ejecutarRespaldos } = require('../../scripts/backup-postgres');

async function registrar(control, slug, estado, version, base) {
    await control.query(`
        INSERT INTO control_tenants (tenant_id, nombre, slug, database_name, estado, schema_version)
        VALUES (gen_random_uuid(), $1, $1, $2, $3, $4)
    `, [slug, base, estado, version]);
}

test('los scripts omiten el archivo retirado y exigen respaldo para el que aún existe', async () => {
    await conBasesPostgres(['control', 'archivo'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await registrar(control, 'retirado', 'archivado', 11, plan.control.base + '_ausente');
        const env = {
            NODE_ENV: 'test', CONTROL_DATABASE_URL: plan.control.url,
            TENANT_SECRETS_PROVIDER: 'aws', AWS_REGION: 'us-east-2',
            BACKUP_S3_BUCKET: 'prueba-sin-acceso', AWS_EC2_METADATA_DISABLED: 'true'
        };
        function comprobarBloqueo(args, mensaje) {
            const salida = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 10000 });
            assert.equal(salida.status, 1);
            assert.match(salida.stderr, mensaje);
        }
        const migrar = selector => ['scripts/migrate-registered-tenants.js', selector, new Date().toISOString()];
        comprobarBloqueo(['scripts/backup-postgres.js', '--all'], /no contiene bases operativas/);
        comprobarBloqueo(migrar('--all'), /No se encontraron negocios/);

        await registrar(control, 'archivo', 'archivado', 11, plan.archivo.base);
        comprobarBloqueo(migrar('retirado'), /No se encontraron negocios/);
        comprobarBloqueo(migrar('archivo'), /no tiene un respaldo confirmado/);
        comprobarBloqueo(migrar('--all'), /no tiene un respaldo confirmado/);
    });
});

test('los inventarios global e individual conservan las bases pendientes y los estados con versión', async () => {
    await conBasesPostgres(['control', 'archivo'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await registrar(control, 'archivo', 'archivado', 11, plan.archivo.base);
        for (const [slug, estado, version] of [
            ['retirado', 'archivado', 11], ['activo', 'activo', 0], ['suspendido', 'suspendido', 0],
            ['en-curso', 'migrando', 24], ['fallido', 'error', 24], ['sin-alta', 'error', 0]
        ]) {
            await registrar(control, slug, estado, version, plan.control.base + '_' + slug);
        }
        const todos = await listarTenantsParaMantenimiento('--all');
        assert.deepEqual(todos.map(t => t.slug), ['activo', 'archivo', 'en-curso', 'fallido', 'suspendido']);
        assert.deepEqual(await listarTenantsParaMantenimiento('retirado'), []);
        assert.deepEqual(await listarTenantsParaMantenimiento('archivo'), [todos[1]]);
        assert.deepEqual(await listarTenantsParaMantenimiento('activo'), [todos[0]]);
    });
});

test('el respaldo conjunto conserva el historial retirado y exige la copia de un archivo existente', async t => {
    const anterior = process.env;
    const codigo = process.exitCode;
    const directorio = await mkdtemp(join(tmpdir(), 'pos-copias-'));
    t.after(async () => {
        process.env = anterior;
        process.exitCode = codigo;
        await rm(directorio, { recursive: true, force: true });
    });
    process.env = {
        PATH: anterior.PATH, NODE_ENV: 'test', POSTGRES_TEST_URL: anterior.POSTGRES_TEST_URL,
        BACKUP_DIR: directorio, BACKUP_S3_BUCKET: 'prueba-local', AWS_REGION: 'us-east-2',
        AWS_EC2_METADATA_DISABLED: 'true'
    };
    const subidas = [];
    t.mock.method(S3Client.prototype, 'send', async ({ input }) => {
        const bloques = [];
        for await (const bloque of input.Body) bloques.push(bloque);
        assert.equal(Buffer.concat(bloques).subarray(0, 5).toString(), 'PGDMP');
        subidas.push(input.Key.split('/')[0]);
        return { ChecksumSHA256: input.ChecksumSHA256, VersionId: 'version-prueba' };
    });
    const salidas = [];
    t.mock.method(console, 'log', linea => salidas.push(JSON.parse(linea)));
    const errores = [];
    t.mock.method(console, 'error', linea => errores.push(JSON.parse(linea)));

    await conBasesPostgres(['control', 'activo', 'archivo'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const mapa = {};
        for (const slug of ['activo', 'archivo']) {
            await registrar(pools.control, slug, slug === 'activo' ? 'activo' : 'archivado', 24, plan[slug].base);
            await pools[slug].query('CREATE TABLE usuarios (tenant_id UUID)');
            mapa[slug] = plan[slug].url;
        }
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify(mapa);
        await registrar(pools.control, 'retirado', 'archivado', 11, plan.control.base + '_ausente');
        await ejecutarRespaldos('--all');
        assert.deepEqual(errores, []);
        assert.deepEqual(subidas, ['activo', 'archivo']);
        assert.equal(salidas.at(-1).total, 2);
        assert.equal(salidas.at(-1).exitosos, 2);
        assert.deepEqual((await pools.control.query(`
            SELECT estado, schema_version, ultimo_backup_exitoso FROM control_tenants WHERE slug = 'retirado'
        `)).rows, [{ estado: 'archivado', schema_version: 11, ultimo_backup_exitoso: null }]);

        // Una conexión perdida o una base no archivada ausente deben bloquear la migración.
        await registrar(pools.control, 'suspendido', 'suspendido', 24, plan.control.base + '_suspendido');
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ activo: mapa.activo });
        await ejecutarRespaldos('--all');
        assert.deepEqual(errores.map(e => e.tenant), ['archivo', 'suspendido']);
        assert.equal(salidas.at(-1).fallidos, 2);
        assert.equal(process.exitCode, 1);
    });
});
