const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdtemp, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { conBasesPostgres } = require('../postgres-fixture');
const { scripts } = require('../../package.json');

test('migrate:control carga la conexión local y respeta la inyectada sin revelar valores', async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'pos-control-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await symlink(join(__dirname, '../../database'), join(cwd, 'database'), 'dir');
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: { 'migrate:control': scripts['migrate:control'] } }));
    const ejecutar = (extra = {}) => promisify(execFile)('npm', ['run', 'migrate:control'], {
        cwd, env: { PATH: process.env.PATH, HOME: cwd, npm_config_offline: 'true',
            PG_SSL: process.env.PG_SSL, PG_SSL_CA: process.env.PG_SSL_CA, ...extra }
    });
    await conBasesPostgres(['control'], async ({ control }, plan) => {
        const archivo = join(cwd, '.env.local');
        await writeFile(archivo, `CONTROL_DATABASE_URL='${plan.control.url}'\n`, { mode: 0o600 });
        await ejecutar();
        const { rows } = await control.query("SELECT to_regclass('public.control_tenants') IS NOT NULL AS instalada");
        assert.equal(rows[0].instalada, true);
        await writeFile(archivo, 'CONTROL_DATABASE_URL=postgresql://[valor-privado\n');
        await ejecutar({ CONTROL_DATABASE_URL: plan.control.url });
        await assert.rejects(ejecutar(), error => error.code === 1 &&
            /CONTROL_DATABASE_URL/.test(error.stderr) && !error.stderr.includes('valor-privado'));
        await rm(archivo);
        await assert.rejects(ejecutar(), error => error.code === 1 && /Falta CONTROL_DATABASE_URL/.test(error.stderr));
    });
});
