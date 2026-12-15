const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFile, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

test('test:postgres habilita los fixtures históricos aunque el proceso padre esté en producción', async (t) => {
    // La copia descubre únicamente la prueba sintética, sin cargar el entorno local ni abrir conexiones.
    const raiz = await mkdtemp(join(tmpdir(), 'pos-test-postgres-'));
    t.after(() => rm(raiz, { recursive: true, force: true }));
    await mkdir(join(raiz, 'scripts'));
    await mkdir(join(raiz, 'tests/integration'), { recursive: true });
    for (const archivo of ['test-runner.js', 'test-postgres.js']) {
        await copyFile(join(__dirname, '../../scripts', archivo), join(raiz, 'scripts', archivo));
    }
    const migraciones = require.resolve('../../database/migraciones-tenant');
    await writeFile(join(raiz, 'tests/integration/entorno.test.js'), `
        const assert = require('node:assert/strict');
        const { crearEsquemaDePrueba } = require(${JSON.stringify(migraciones)});
        assert.equal(typeof crearEsquemaDePrueba, 'function');
        assert.equal(process.env.NODE_ENV, 'test');
    `);

    const resultado = spawnSync(process.execPath, ['scripts/test-postgres.js'], {
        cwd: raiz,
        env: { NODE_ENV: 'production', POSTGRES_TEST_URL: 'postgresql://ejemplo.invalid/postgres' },
        encoding: 'utf8'
    });
    assert.equal(resultado.status, 0, resultado.stdout + resultado.stderr);
});
