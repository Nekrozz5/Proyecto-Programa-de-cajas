const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { promisify } = require('node:util');
const { jwtVerify } = require('jose');

const { conBasesPostgres } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearUsuarioEnTenant } = require('../../server/repositories/auth.repo');
const { crearTokenSesion, verificarTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { crearTenant } = require('../../server/tenancy/tenant-registry');

const ejecutarProceso = promisify(execFile);
const secretoSesion = randomBytes(32).toString('hex');

function pruebaSesion(nombre, ejecutar) {
    test(nombre, { timeout: 60_000 }, () => conBasesPostgres(['control', 'operativa'], async ({ operativa }, plan) => {
        const slug = 'sesiones-prueba';
        process.env.SESSION_SECRET = secretoSesion;
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ [slug]: plan.operativa.url });
        await ejecutarMigracionesControl();
        await ejecutarMigracionesEnPool(operativa);

        const { tenant_id: tenantId } = await crearTenant({ nombre: 'Sesiones de prueba', slug, databaseName: plan.operativa.base });
        const nombreUsuario = 'Admin de prueba';
        const rol = 'admin';
        const clave = `A1${randomBytes(16).toString('hex')}`;
        const id = Number(await crearUsuarioEnTenant(operativa, tenantId, nombreUsuario, 'admin-prueba', clave, rol));
        const token = await crearTokenSesion({ id, nombre: nombreUsuario, rol, tenantId });
        const { payload } = await jwtVerify(token, Buffer.from(secretoSesion), { algorithms: ['HS256'] });
        assert.ok(payload.sid);

        await ejecutar({ operativa, token, payload });
    }));
}

async function estadoSesion(pool, { tenantId, sid, id }) {
    const { rows } = await pool.query(`
        SELECT expira_en <= CURRENT_TIMESTAMP AS expirada, revocada_en IS NOT NULL AS revocada
        FROM sesiones_admin
        WHERE tenant_id = $1 AND sesion_id = $2 AND usuario_id = $3
    `, [tenantId, sid, id]);
    return rows[0];
}

pruebaSesion('acepta un JWT con registro administrativo activo', async ({ operativa, token, payload }) => {
    assert.deepEqual(await estadoSesion(operativa, payload), { expirada: false, revocada: false });
    assert.deepEqual(await verificarTokenSesion(token), payload);
});

pruebaSesion('rechaza un JWT válido sin registro administrativo', async ({ operativa, token, payload }) => {
    const eliminado = await operativa.query('DELETE FROM sesiones_admin WHERE sesion_id = $1', [payload.sid]);
    assert.equal(eliminado.rowCount, 1);
    assert.equal(await estadoSesion(operativa, payload), undefined);
    assert.equal(await verificarTokenSesion(token), null);
});

pruebaSesion('rechaza un registro administrativo expirado con el JWT todavía vigente', async ({ operativa, token, payload }) => {
    const actualizado = await operativa.query(`
        UPDATE sesiones_admin SET expira_en = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE sesion_id = $1
    `, [payload.sid]);
    assert.equal(actualizado.rowCount, 1);
    assert.deepEqual(await estadoSesion(operativa, payload), { expirada: true, revocada: false });
    assert.ok(payload.exp > Math.floor(Date.now() / 1000));
    assert.equal(await verificarTokenSesion(token), null);
});

pruebaSesion('rechaza un registro administrativo revocado antes de expirar', async ({ operativa, token, payload }) => {
    await revocarSesionesAdministrativas(payload.tenantId, payload.id);
    assert.deepEqual(await estadoSesion(operativa, payload), { expirada: false, revocada: true });
    assert.equal(await verificarTokenSesion(token), null);
});

pruebaSesion('otro proceso verifica la sesión administrativa con el mismo secreto y bases', async ({ token, payload }) => {
    const verificarEnOtroProceso = `
        const { cerrarPoolsPostgres } = require('./database/postgres');
        const { verificarTokenSesion } = require('./server/lib/sesion');

        (async () => {
            try {
                const payload = await verificarTokenSesion(process.env.TOKEN_SESION_PRUEBA);
                process.stdout.write(JSON.stringify(payload));
            } finally {
                await cerrarPoolsPostgres();
            }
        })().catch(() => { process.exitCode = 1; });
    `;
    const { stdout } = await ejecutarProceso(process.execPath, ['-e', verificarEnOtroProceso], {
        cwd: path.resolve(__dirname, '../..'),
        env: {
            NODE_ENV: 'test',
            PG_SSL: process.env.PG_SSL,
            PG_SSL_CA: process.env.PG_SSL_CA,
            SESSION_SECRET: secretoSesion,
            CONTROL_DATABASE_URL: process.env.CONTROL_DATABASE_URL,
            TENANT_DATABASE_URLS_JSON: process.env.TENANT_DATABASE_URLS_JSON,
            TOKEN_SESION_PRUEBA: token
        },
        timeout: 15_000
    });
    assert.deepEqual(JSON.parse(stdout), payload);
});
