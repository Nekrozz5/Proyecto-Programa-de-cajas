'use strict';

const { Client, Pool } = require('pg');
const { readFileSync } = require('node:fs');
const { checkServerIdentity } = require('node:tls');
const { randomBytes, pbkdf2Sync, createHmac, createHash } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
const { ejecutarMigracionesEnPool } = require('./database/migraciones-tenant');

const [mode, host, id, arn] = process.argv.slice(1);
const slug = 'verificacion-rds';
const db = 'negocio_verificacion_rds';
const role = 'tenant_verificacion_rds_app';
const secret = 'programa-cajas/dev/tenants/verificacion-rds';
const env = process.env;
let step = 'destino';

function need(test) { if (!test) throw new Error(); }

function config(database, user, password) {
    return {
        host, port: 5432, database, user, password,
        ssl: {
            ca: readFileSync(env.PG_SSL_CA, 'utf8'),
            rejectUnauthorized: true,
            checkServerIdentity: (_, cert) => checkServerIdentity(host, cert)
        },
        enableChannelBinding: true,
        application_name: 'alta_verificacion_rds',
        connectionTimeoutMillis: 5000,
        statement_timeout: 20000,
        lock_timeout: 5000
    };
}

async function row(client, sql, values) {
    return (await client.query(sql, values)).rows[0];
}

async function session(client, expected) {
    const result = await row(client, `SELECT current_database()=$1 AND current_user=$2
        AND session_user=$2 AND inet_server_port()=5432
        AND current_setting('server_version_num')::int BETWEEN 160000 AND 169999
        AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS ok`,
    [expected.database, expected.user]);
    need(result?.ok === true);
}

async function withClient(expected, work) {
    const client = new Client(expected);
    try {
        await client.connect();
        await session(client, expected);
        return await work(client);
    } finally {
        await client.end().catch(() => {});
    }
}

function controlConfig() {
    const url = new URL(env.CONTROL_DATABASE_URL);
    need(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === host &&
        (!url.port || url.port === '5432') && url.pathname === '/control_plane' &&
        url.username && url.password);
    return config('control_plane', decodeURIComponent(url.username), decodeURIComponent(url.password));
}

async function registroDisponible(control) {
    const existing = await row(control, `SELECT
        count(*) FILTER (WHERE slug='cafeteria' AND estado='activo'
            AND database_name<>$2)::int AS cafeteria,
        count(*) FILTER (WHERE slug=$1 OR database_name=$2 OR tenant_id=$3
            OR database_secret_ref=$4 OR database_secret_ref LIKE $5)::int AS conflictos
        FROM public.control_tenants`,
    [slug, db, id, secret, 'arn:aws:secretsmanager:%:secret:' + secret + '-%']);
    need(existing?.cafeteria === 1 && existing.conflictos === 0);
    const grants = await row(control, `SELECT has_table_privilege(current_user,'public.control_tenants','INSERT')
        AND has_table_privilege(current_user,'public.control_tenants','UPDATE') AS ok`);
    need(grants?.ok === true);
}

async function catalogoDisponible(admin) {
    const result = await row(admin, `SELECT
        NOT EXISTS (SELECT 1 FROM pg_database WHERE datname=$1) AND
        NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$2) AND
        EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND
            (rolsuper OR (rolcreatedb AND rolcreaterole))) AS ok`, [db, role]);
    need(result?.ok === true);
}

async function candidata(api) {
    const response = await api.send(new GetSecretValueCommand({ SecretId: arn, VersionStage: 'AWSCURRENT' }));
    need(response.ARN === arn && response.Name === secret && response.VersionId === id &&
        response.VersionStages?.length === 1 && response.VersionStages[0] === 'AWSCURRENT');
    const fields = JSON.parse(response.SecretString);
    const url = new URL(fields.connectionString);
    const password = url.password;
    need(Object.keys(fields).length === 1 && /^[A-Za-z0-9_-]{43}$/.test(password) &&
        fields.connectionString === 'postgresql://' + role + ':' + password + '@' + host + ':5432/' + db);
    return password;
}

function scram(password) {
    const salt = randomBytes(16);
    const key = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
    const hmac = label => createHmac('sha256', key).update(label).digest();
    const stored = createHash('sha256').update(hmac('Client Key')).digest('base64');
    return 'SCRAM-SHA-256$4096:' + salt.toString('base64') + '$' + stored + ':' + hmac('Server Key').toString('base64');
}

async function prepararBase(admin, password) {
    step = 'crear_base';
    await admin.query('CREATE DATABASE negocio_verificacion_rds TEMPLATE template0');
    step = 'cerrar_public';
    await admin.query('REVOKE ALL ON DATABASE negocio_verificacion_rds FROM PUBLIC');

    step = 'crear_rol';
    await admin.query('BEGIN');
    try {
        await admin.query("SET LOCAL createrole_self_grant = ''");
        await admin.query(`CREATE ROLE tenant_verificacion_rds_app LOGIN NOINHERIT NOCREATEDB
            NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${scram(password)}'`);
        await admin.query('GRANT CONNECT ON DATABASE negocio_verificacion_rds TO tenant_verificacion_rds_app');
        await admin.query('COMMIT');
    } catch (error) {
        await admin.query('ROLLBACK').catch(() => {});
        throw error;
    }
}

async function inicializar(expected) {
    const pool = new Pool({ ...expected, max: 1 });
    try {
        return await ejecutarMigracionesEnPool(pool, async client => {
            await session(client, expected);
            const historia = await row(client, 'SELECT max(version) AS version FROM public.schema_migrations');
            need(historia?.version === 9);
            const hash = await bcrypt.hash(randomBytes(32).toString('base64url'), 10);
            await client.query(`INSERT INTO public.configuracion_negocio (id,nombre_negocio,modalidad_nombre)
                VALUES (1,'Verificación RDS','Venta Directa No Perecedera')`);
            await client.query("INSERT INTO public.cajas_fisicas (nombre,activa) VALUES ('Caja de verificación',1)");
            await client.query(`INSERT INTO public.usuarios
                (tenant_id,nombre,nombre_usuario,pin_o_password,rol,activo)
                VALUES ($1,'Cuenta técnica de verificación','developer',$2,'developer',1)`, [id, hash]);
            await client.query('GRANT USAGE ON SCHEMA public TO tenant_verificacion_rds_app');
            await client.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tenant_verificacion_rds_app');
            await client.query('REVOKE INSERT, UPDATE, DELETE ON public.schema_migrations FROM tenant_verificacion_rds_app');
            await client.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO tenant_verificacion_rds_app');
        });
    } finally {
        await pool.end();
    }
}

async function publicarRegistro(control, version) {
    await control.query('BEGIN');
    try {
        await control.query('LOCK TABLE public.control_tenants IN SHARE ROW EXCLUSIVE MODE');
        await registroDisponible(control);
        const grant = await row(control, `SELECT NOT has_table_privilege($1,'public.control_tenants','SELECT') AS ok`, [role]);
        need(grant?.ok === true);
        const result = await control.query(`INSERT INTO public.control_tenants
            (tenant_id,nombre,slug,database_name,database_secret_ref,estado,schema_version)
            VALUES ($1,'Verificación RDS',$2,$3,$4,'activo',$5)`, [id, slug, db, secret, version]);
        need(result.rowCount === 1);
        await control.query('COMMIT');
    } catch (error) {
        await control.query('ROLLBACK').catch(() => {});
        throw error;
    }
}

async function main() {
    need(['preflight', 'alta'].includes(mode) && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) &&
        /^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host) &&
        (mode === 'preflight' ? arn === '' :
            /^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/tenants\/verificacion-rds-[A-Za-z0-9]{6}$/.test(arn)) &&
        env.RDS_MASTER_HOST === host && env.RDS_MASTER_PORT === '5432' &&
        env.RDS_MASTER_USERNAME === 'posadmin' && env.RDS_MASTER_PASSWORD && env.PG_SSL_CA);
    const maestro = database => config(database, env.RDS_MASTER_USERNAME, env.RDS_MASTER_PASSWORD);
    const api = new SecretsManagerClient({ region: 'us-east-2', maxAttempts: 3 });
    try {
        step = 'sesion_maestra';
        await withClient(maestro('postgres'), async admin => {
            step = 'bloqueo_sonda';
            need((await row(admin, "SELECT pg_try_advisory_lock(hashtextextended('bootstrap-tenant:negocio_verificacion_rds',0)) AS ok"))?.ok === true);
            step = 'registro_control';
            await withClient(controlConfig(), async control => {
                await registroDisponible(control);
                step = 'catalogo';
                await catalogoDisponible(admin);
                if (mode === 'preflight') {
                    console.log('preflight_sonda_ok');
                    return;
                }
                step = 'leer_credencial_sonda';
                const password = await candidata(api);
                await prepararBase(admin, password);
                step = 'migrar_y_sembrar';
                const expected = maestro(db);
                // Acreditar el destino por TLS antes de que la librería escriba DDL.
                await withClient(expected, async () => {});
                const version = await inicializar(expected);
                need(version === 9);
                step = 'autenticar_sonda';
                await withClient(config(db, role, password), async app => {
                    await app.query('BEGIN READ ONLY');
                    const evidence = await row(app, `SELECT
                        EXISTS (SELECT 1 FROM public.cajas_fisicas WHERE activa=1) AS caja,
                        EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id=$1 AND activo=1) AS usuario`, [id]);
                    need(evidence?.caja === true && evidence.usuario === true);
                });
                console.log('sonda_tls_caja_usuario_ok');
                step = 'revalidar_credencial_sonda';
                need(await candidata(api) === password);
                step = 'publicar_registro';
                await publicarRegistro(control, version);
                console.log('alta_sonda_ok');
            });
        });
    } finally {
        api.destroy();
    }
}

const watchdog = setTimeout(() => {
    console.log('detener_sonda tiempo_agotado_' + step);
    process.exit(1);
}, 180000);
main().catch(() => {
    console.log('detener_sonda ' + step);
    process.exitCode = 1;
}).finally(() => clearTimeout(watchdog));
