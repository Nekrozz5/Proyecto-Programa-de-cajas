const crypto = require('node:crypto');
const { Client } = require('pg');
const {
    GetSecretValueCommand,
    PutSecretValueCommand,
    SecretsManagerClient
} = require('@aws-sdk/client-secrets-manager');
const { obtenerPool, cerrarPoolsPostgres, obtenerSslDesdeEntorno } = require('../database/postgres');
const { provisionarTenant } = require('../database/provisionar-tenant');
const { configurarResolverSecretsManagerDesdeEntorno } = require('../server/tenancy/aws-secrets-manager');
const { obtenerPoolTenant } = require('../server/tenancy/tenant-registry');

const SLUG_PERMITIDO = 'cafeteria';
const NOMBRE_ROL = 'programa_cajas_migrator_cafeteria';

function identificadorPostgres(valor) {
    return `"${String(valor).replaceAll('"', '""')}"`;
}

function crearUrlPostgres({ host, port, username, password, database }) {
    const url = new URL('postgresql://localhost');
    url.hostname = host;
    url.port = String(port || 5432);
    url.username = username;
    url.password = password;
    url.pathname = `/${database}`;
    return url.toString();
}

function leerUrlDeSecreto(texto, host, database) {
    try {
        const contenido = JSON.parse(texto);
        const url = new URL(contenido.connectionString);
        if (url.protocol === 'postgresql:' && url.hostname === host && url.pathname === `/${database}` &&
            decodeURIComponent(url.username) === NOMBRE_ROL && url.password) {
            return url.toString();
        }
    } catch {
        // Un secreto inicial o incompleto se reemplaza con una credencial nueva.
    }
    return null;
}

async function obtenerUrlMigracion(secrets, database) {
    const host = String(process.env.RDS_MASTER_HOST || '').trim();
    const username = String(process.env.RDS_MASTER_USERNAME || '').trim();
    const passwordMaster = process.env.RDS_MASTER_PASSWORD;
    const port = Number(process.env.RDS_MASTER_PORT || 5432);
    const secretId = String(process.env.TENANT_MIGRATION_SECRET_ARN || '').trim();
    if (!host || !username || !passwordMaster || !Number.isInteger(port) || !secretId) {
        throw new Error('Configuración de tarea de migración incompleta.');
    }

    let secretoActual;
    try {
        secretoActual = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
    } catch {
        throw new Error('No se pudo leer el secreto dedicado de migración.');
    }
    const textoActual = secretoActual.SecretString || '';
    const urlGuardada = leerUrlDeSecreto(textoActual, host, database);
    if (urlGuardada) return urlGuardada;

    const passwordMigracion = crypto.randomBytes(36).toString('base64url');
    const urlMigracion = crearUrlPostgres({
        host,
        port,
        username: NOMBRE_ROL,
        password: passwordMigracion,
        database
    });
    await secrets.send(new PutSecretValueCommand({
        SecretId: secretId,
        SecretString: JSON.stringify({ connectionString: urlMigracion })
    }));
    return urlMigracion;
}

async function prepararRolMigracion({ database, tenantPool, masterClient, secrets }) {
    const { rows: [{ appRole, databaseActual }] } = await tenantPool.query(
        'SELECT current_user AS "appRole", current_database() AS "databaseActual"'
    );
    if (databaseActual !== database || appRole === NOMBRE_ROL) {
        throw new Error('La conexión del tenant no coincide con el destino esperado.');
    }
    const urlMigracion = await obtenerUrlMigracion(secrets, database);
    const secreto = await secrets.send(new GetSecretValueCommand({
        SecretId: process.env.TENANT_MIGRATION_SECRET_ARN
    }));
    const migratorPassword = decodeURIComponent(new URL(JSON.parse(secreto.SecretString).connectionString).password);

    await masterClient.query('BEGIN');
    try {
        const { rows: [{ existe }] } = await masterClient.query(
            'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS existe', [NOMBRE_ROL]
        );
        const { rows: [{ ddl }] } = await masterClient.query(
            `SELECT format($fmt$${existe ? 'ALTER ROLE %I LOGIN INHERIT PASSWORD %L' : 'CREATE ROLE %I LOGIN INHERIT PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'}$fmt$, $1::text, $2::text) AS ddl`,
            [NOMBRE_ROL, migratorPassword]
        );
        await masterClient.query(ddl);
        await masterClient.query(`GRANT ${identificadorPostgres(appRole)} TO ${identificadorPostgres(NOMBRE_ROL)}`);
        await masterClient.query(`GRANT CONNECT ON DATABASE ${identificadorPostgres(database)} TO ${identificadorPostgres(NOMBRE_ROL)}`);
        await masterClient.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${identificadorPostgres(NOMBRE_ROL)}`);
        await masterClient.query(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO ${identificadorPostgres(appRole)}`);
        await masterClient.query(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO ${identificadorPostgres(appRole)}`);
        await masterClient.query('COMMIT');
    } catch (error) {
        await masterClient.query('ROLLBACK').catch(() => {});
        throw error;
    }

    // PostgreSQL solo permite cambiar los privilegios por defecto del propio
    // rol (o de un rol miembro); configúralos conectado como el migrador.
    const migratorClient = new Client({ connectionString: urlMigracion, ssl: obtenerSslDesdeEntorno() });
    await migratorClient.connect();
    try {
        await migratorClient.query(
            `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${identificadorPostgres(appRole)}`
        );
        await migratorClient.query(
            `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${identificadorPostgres(appRole)}`
        );
    } finally {
        await migratorClient.end().catch(() => {});
    }
    return urlMigracion;
}

async function main() {
    const slug = String(process.argv[2] || '').trim().toLowerCase();
    if (slug !== SLUG_PERMITIDO) throw new Error('Esta tarea solo está autorizada para el tenant cafeteria.');
    if (!configurarResolverSecretsManagerDesdeEntorno()) throw new Error('El proveedor de secretos AWS no está activo.');

    const control = obtenerPool(process.env.CONTROL_DATABASE_URL);
    const { rows } = await control.query(
        `SELECT tenant_id, slug, database_name, database_secret_ref, base_oid, generacion_acceso
         FROM control_tenants WHERE slug = $1 AND estado IN ('activo', 'error')
           AND registro_oid = 'control_tenants'::regclass::oid`, [slug]
    );
    const tenant = rows[0];
    if (!tenant || tenant.database_name !== 'negocio_cafeteria') {
        throw new Error('El tenant o la base de destino no coincide con cafeteria.');
    }

    const tenantPool = await obtenerPoolTenant(tenant);
    const tenantConexion = await tenantPool.query('SELECT current_database() AS nombre');
    if (tenantConexion.rows[0]?.nombre !== tenant.database_name) {
        throw new Error('La conexión del tenant no apunta a la base esperada.');
    }

    const masterUrl = crearUrlPostgres({
        host: process.env.RDS_MASTER_HOST,
        port: process.env.RDS_MASTER_PORT || 5432,
        username: process.env.RDS_MASTER_USERNAME,
        password: process.env.RDS_MASTER_PASSWORD,
        database: tenant.database_name
    });
    const masterClient = new Client({ connectionString: masterUrl, ssl: obtenerSslDesdeEntorno() });
    const secrets = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-2' });
    try {
        await masterClient.connect();
        const urlMigracion = await prepararRolMigracion({
            database: tenant.database_name,
            tenantPool,
            masterClient,
            secrets
        });
        const version = await provisionarTenant(slug, { databaseUrlMigracion: urlMigracion });
        console.log(`Migración de ${slug} completada. Versión de esquema: ${version}. Rol dedicado: ${NOMBRE_ROL}.`);
    } finally {
        await masterClient.end().catch(() => {});
        secrets.destroy();
        await cerrarPoolsPostgres();
    }
}

main().catch((error) => {
    const mensaje = String(error?.message || 'Error desconocido');
    const codigo = /^[0-9A-Z]{5}$/.test(error?.code || '') ? ` (${error.code})` : '';
    console.error(`No se completó la migración dedicada${codigo}: ${mensaje.includes('permiso') ? mensaje : 'error interno; revisa el estado del tenant antes de reintentar.'}`);
    process.exitCode = 1;
});
