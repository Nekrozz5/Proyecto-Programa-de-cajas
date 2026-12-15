const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { PREFIJO, descifrarPasswordSmtp } = require('../../server/lib/cifrado-smtp');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { verificarUsuarioEnTenant } = require('../../server/repositories/auth.repo');
const { verificarIntegridadKardexInsumos } = require('../../server/repositories/inventario.repo');

const ejecutarProceso = promisify(execFile);
const raiz = path.resolve(__dirname, '../..');
const cafeteria = path.join(raiz, 'scripts/seed_cafeteria.js');
const migrarControl = path.join(raiz, 'database/migraciones-control.js');
const provisionarTenant = path.join(raiz, 'database/provisionar-tenant.js');
const inicioDemo = `
    const { sembrarDemo } = require(${JSON.stringify(path.join(raiz, 'scripts/seed_demo.js'))});
    const { cerrarPoolsPostgres } = require(${JSON.stringify(path.join(raiz, 'database/postgres.js'))});
    sembrarDemo({ databaseName: process.argv[1] })
        .finally(cerrarPoolsPostgres)
        .catch((error) => {
            console.error(error.message);
            process.exitCode = 1;
        });
`;

async function conEntornoSemilla(t, plan) {
    const cwd = await mkdtemp(path.join(tmpdir(), 'pos-seed-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const password = `A1${randomBytes(16).toString('hex')}`;
    const pin = String(randomInt(1000, 10000));
    const archivo = path.join(cwd, '.env.local');
    const mapa = { otro: 'postgresql://ejemplo.invalid/otro' };
    const contenido = `# Configuración sintética\nTENANT_DATABASE_URLS_JSON=${JSON.stringify(mapa)}\n`;
    await writeFile(archivo, contenido, { mode: 0o600 });
    const env = {
        NODE_ENV: 'test',
        PG_SSL: process.env.PG_SSL,
        PG_SSL_CA: process.env.PG_SSL_CA,
        CONTROL_DATABASE_URL: plan.control.url,
        DEMO_SEED_PASSWORD: password,
        DEMO_SEED_PIN: pin,
        CAFETERIA_SEED_PASSWORD: password,
        CAFETERIA_SEED_PIN: pin
    };
    const ejecutar = (args, variables) => ejecutarProceso(process.execPath, ['--env-file=.env.local', ...args], {
        cwd, env: { ...env, ...variables }, timeout: 30_000
    });
    return { ejecutar, archivo, contenido, mapa, password, pin };
}

test('seed identifica que falta SMTP_ENCRYPTION_KEY antes de consultar el registro', { timeout: 60_000 }, async (t) => {
    await conBasesPostgres(['control'], async (_pools, plan) => {
        const { ejecutar } = await conEntornoSemilla(t, plan);
        await assert.rejects(ejecutar([cafeteria]), {
            code: 1,
            stderr: /SMTP_ENCRYPTION_KEY es obligatoria/
        });
    });
});

test('demo rechaza una configuración incompleta sin registrar el tenant ni escribir el resolver', { timeout: 60_000 }, async (t) => {
    await conBasesPostgres(['control', 'operativa'], async ({ control, operativa }, plan) => {
        const { ejecutar, archivo, contenido } = await conEntornoSemilla(t, plan);
        await ejecutar([migrarControl]);
        const comando = ['-e', inicioDemo, plan.operativa.base];
        const clave = randomBytes(32).toString('hex');
        const casos = [
            [{ CONTROL_DATABASE_URL: '' }, /CONTROL_DATABASE_URL debe indicar una URL PostgreSQL/],
            [{}, /SMTP_ENCRYPTION_KEY es obligatoria/],
            [{ SMTP_ENCRYPTION_KEY: clave.slice(0, 8) }, /SMTP_ENCRYPTION_KEY debe contener exactamente 32 bytes/],
            [{ SMTP_ENCRYPTION_KEY: clave, TENANT_DATABASE_URLS_JSON: '[]' }, /TENANT_DATABASE_URLS_JSON debe contener un mapa/],
            [{ SMTP_ENCRYPTION_KEY: clave, DEMO_SEED_PIN: '' }, /DEMO_SEED_PIN/],
            [{ SMTP_ENCRYPTION_KEY: clave, DEVELOPER_PASSWORD: clave.slice(0, 4) }, /DEVELOPER_PASSWORD es demasiado corta/]
        ];
        for (const [variables, stderr] of casos) {
            await assert.rejects(ejecutar(comando, variables), { code: 1, stderr });
        }
        assert.equal((await control.query('SELECT slug FROM control_tenants')).rowCount, 0);
        const { rows: [esquema] } = await operativa.query("SELECT to_regclass('schema_migrations') AS tabla");
        assert.equal(esquema.tabla, null);
        assert.equal(await readFile(archivo, 'utf8'), contenido);
    });
});

test('seed carga cafeteria tras el aprovisionamiento manual con sus propias variables', { timeout: 60_000 }, async (t) => {
    await conBasesPostgres(['control', 'operativa'], async ({ control, operativa }, plan) => {
        const { ejecutar, archivo, contenido, password, pin } = await conEntornoSemilla(t, plan);
        await ejecutar([migrarControl]);
        const tenantId = randomUUID();
        await control.query(`
            INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
            VALUES ($1, 'Cafetería de prueba', 'cafeteria', $2)
        `, [tenantId, plan.operativa.base]);
        const variables = {
            TENANT_DATABASE_URLS_JSON: JSON.stringify({ cafeteria: plan.operativa.url }),
            SMTP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
            DEMO_SEED_PASSWORD: '',
            DEMO_SEED_PIN: ''
        };
        await ejecutar([provisionarTenant, 'cafeteria'], variables);
        const { stdout } = await ejecutar([cafeteria], variables);
        assert.match(stdout, /Semilla integral de cafeteria confirmada en PostgreSQL/);
        assert.equal((await verificarUsuarioEnTenant(operativa, tenantId, 'carlos', password))?.rol, 'propietario');
        assert.equal((await verificarUsuarioEnTenant(operativa, tenantId, 'lucia', pin))?.rol, 'user');
        assert.equal(await readFile(archivo, 'utf8'), contenido);
    });
});

test('demo carga el esquema y los datos iniciales y rechaza un segundo sembrado', { timeout: 60_000 }, async (t) => {
    await conBasesPostgres(['control', 'operativa'], async ({ control, operativa }, plan) => {
        const { ejecutar, archivo, mapa, password, pin } = await conEntornoSemilla(t, plan);
        await ejecutar([migrarControl]);
        const comando = ['-e', inicioDemo, plan.operativa.base];
        const smtp = randomBytes(32).toString('hex');
        const variables = { SMTP_ENCRYPTION_KEY: smtp };
        const { stdout } = await ejecutar(comando, variables);
        assert.match(stdout, /Base demo cargada/);

        const { rows: [tenant] } = await control.query(`
            SELECT tenant_id, estado, database_name, schema_version FROM control_tenants WHERE slug = 'demo'
        `);
        const { rows: [esquema] } = await operativa.query('SELECT MAX(version) AS version FROM schema_migrations');
        assert.ok(esquema.version > 0);
        assert.equal(tenant.schema_version, esquema.version);
        assert.equal(tenant.estado, 'activo');
        assert.equal(tenant.database_name, plan.operativa.base);
        const { rows: [negocio] } = await operativa.query('SELECT configurado FROM configuracion_negocio WHERE id = 1');
        assert.equal(negocio.configurado, 1);

        const consultaUsuarios = `
            SELECT nombre_usuario, rol FROM usuarios WHERE tenant_id = $1 AND activo = 1 ORDER BY nombre_usuario
        `;
        const { rows: usuarios } = await operativa.query(consultaUsuarios, [tenant.tenant_id]);
        assert.deepEqual(usuarios, [
            { nombre_usuario: 'carlos', rol: 'propietario' },
            { nombre_usuario: 'developer', rol: 'developer' },
            { nombre_usuario: 'lucia', rol: 'user' },
            { nombre_usuario: 'marcos', rol: 'user' },
            { nombre_usuario: 'sofia', rol: 'admin' }
        ]);
        for (const [nombre, clave, rol] of [['carlos', password, 'propietario'], ['lucia', pin, 'user']]) {
            const usuario = await verificarUsuarioEnTenant(operativa, tenant.tenant_id, nombre, clave);
            assert.equal(usuario?.rol, rol);
        }

        const consultaSmtp = 'SELECT password, activo FROM configuracion_smtp WHERE id = 1';
        const { rows: [configuracionSmtp] } = await operativa.query(consultaSmtp);
        assert.ok(configuracionSmtp.password.startsWith(PREFIJO));
        assert.equal(configuracionSmtp.activo, 0);
        const claveAnterior = process.env.SMTP_ENCRYPTION_KEY;
        try {
            process.env.SMTP_ENCRYPTION_KEY = smtp;
            assert.match(descifrarPasswordSmtp(configuracionSmtp.password), /^[0-9a-f]{48}$/);
        } finally {
            if (claveAnterior === undefined) delete process.env.SMTP_ENCRYPTION_KEY;
            else process.env.SMTP_ENCRYPTION_KEY = claveAnterior;
        }

        const contexto = contextoOperativo(operativa, 'demo', tenant.tenant_id);
        const kardex = await ejecutarConContextoTenant(contexto, verificarIntegridadKardexInsumos);
        assert.ok(kardex.detalles.some(({ cantidadMovimientos }) => cantidadMovimientos > 0));
        assert.equal(kardex.integridadOk, true);
        assert.equal(kardex.totalDescuadres, 0);

        const resolver = await readFile(archivo, 'utf8');
        assert.equal(resolver, `# Configuración sintética\nTENANT_DATABASE_URLS_JSON=${JSON.stringify({
            ...mapa, demo: plan.operativa.url
        })}\n`);
        await assert.rejects(ejecutar(comando, variables), {
            code: 1,
            stderr: /La semilla requiere un tenant piloto vacío y sin configurar/
        });
        assert.deepEqual((await operativa.query(consultaUsuarios, [tenant.tenant_id])).rows, usuarios);
        assert.deepEqual((await operativa.query(consultaSmtp)).rows, [configuracionSmtp]);
        assert.deepEqual(await ejecutarConContextoTenant(contexto, verificarIntegridadKardexInsumos), kardex);
        assert.equal(await readFile(archivo, 'utf8'), resolver);
    });
});
