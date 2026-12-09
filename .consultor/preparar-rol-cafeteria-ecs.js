'use strict';

const { Client } = require('pg');
const { readFileSync } = require('node:fs');
const { checkServerIdentity } = require('node:tls');
const { GetSecretValueCommand, SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');

const [host, secretArn, expectedVersion] = process.argv.slice(1);
const role = 'tenant_cafeteria_app';
const database = 'negocio_cafeteria';
let step = 'entorno';
const report = (event, fields = {}) => console.log(JSON.stringify({ evento: event, ...fields }));
const need = (condition) => { if (!condition) throw new Error('Comprobación fallida'); };

function connection(user, password, ca) {
    return new Client({ host, port: 5432, database, user, password,
        ssl: { ca, rejectUnauthorized: true,
            checkServerIdentity: (_, cert) => checkServerIdentity(host, cert) },
        connectionTimeoutMillis: 5000, query_timeout: 15000,
        statement_timeout: 15000, lock_timeout: 5000,
        application_name: 'preparar_rol_cafeteria' });
}

async function main() {
    need(process.env.AWS_REGION === 'us-east-2' && process.env.PG_SSL === 'true' &&
        process.env.RDS_MASTER_HOST === host && process.env.RDS_MASTER_USERNAME === 'posadmin' &&
        process.env.RDS_MASTER_PASSWORD &&
        /^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host) &&
        /^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/tenants\/cafeteria-[A-Za-z0-9]{6}$/.test(secretArn) &&
        /^[0-9a-f-]{36}$/.test(expectedVersion));
    const ca = readFileSync(process.env.PG_SSL_CA, 'utf8');
    const secrets = new SecretsManagerClient({ region: 'us-east-2', maxAttempts: 2 });
    let master, app;
    try {
        step = 'candidata';
        const response = await secrets.send(new GetSecretValueCommand({
            SecretId: secretArn, VersionStage: 'AWSPENDING'
        }));
        need(response.ARN === secretArn && response.VersionId === expectedVersion &&
            response.VersionStages?.includes('AWSPENDING'));
        const body = JSON.parse(response.SecretString);
        need(Object.keys(body).length === 1 && typeof body.connectionString === 'string');
        const url = new URL(body.connectionString);
        need(url.protocol === 'postgresql:' && url.hostname === host && url.port === '5432' &&
            url.pathname === '/' + database && decodeURIComponent(url.username) === role &&
            /^[A-Za-z0-9_-]{43}$/.test(decodeURIComponent(url.password)) &&
            !url.hash && !url.search);
        const password = decodeURIComponent(url.password);

        step = 'catalogo';
        master = connection('posadmin', process.env.RDS_MASTER_PASSWORD, ca);
        await master.connect();
        const { rows: [identity] } = await master.query(`SELECT current_database()=$1 AS base,
            current_user='posadmin' AND session_user=current_user AS rol,
            (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls`, [database]);
        need(identity.base && identity.rol && identity.tls);
        const { rows: [owner] } = await master.query(`SELECT pg_get_userbyid(datdba)='posadmin' AS ok
            FROM pg_database WHERE datname=$1`, [database]);
        need(owner?.ok === true);
        const { rows: [existing] } = await master.query(
            'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$1) AS ok', [role]);

        step = 'rol_y_permisos';
        await master.query('BEGIN');
        try {
            const ddlTemplate = existing.ok
                ? 'ALTER ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L'
                : 'CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L';
            step = 'formatear_ddl_rol';
            const { rows: [formatted] } = await master.query('SELECT format($1::text,$2::text,$3::text) AS ddl',
                [ddlTemplate, role, password]);
            step = 'alterar_rol';
            await master.query(formatted.ddl);
            step = 'grant_connect';
            await master.query('GRANT CONNECT ON DATABASE negocio_cafeteria TO tenant_cafeteria_app');
            step = 'grant_schema';
            await master.query('GRANT USAGE ON SCHEMA public TO tenant_cafeteria_app');
            step = 'grant_tablas';
            await master.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tenant_cafeteria_app');
            step = 'grant_secuencias';
            await master.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO tenant_cafeteria_app');
            step = 'grant_default_tablas';
            await master.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO tenant_cafeteria_app');
            step = 'grant_default_secuencias';
            await master.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO tenant_cafeteria_app');
            step = 'commit_rol';
            await master.query('COMMIT');
        } catch (error) {
            await master.query('ROLLBACK').catch(() => {});
            throw error;
        }

        step = 'probar_rol';
        app = connection(role, password, ca);
        await app.connect();
        const { rows: [proof] } = await app.query(`SELECT current_database()=$1 AS base,
            current_user=$2 AND session_user=current_user AS rol,
            (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,
            EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolcanlogin
                AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) AS minimo,
            has_database_privilege(current_user,current_database(),'CONNECT') AS connect,
            has_schema_privilege(current_user,'public','USAGE') AS schema,
            has_table_privilege(current_user,'public.cajas_fisicas','SELECT,INSERT') AS cajas,
            has_table_privilege(current_user,'public.usuarios','SELECT') AS usuarios,
            has_table_privilege(current_user,'public.schema_migrations','SELECT') AS migraciones,
            to_regclass('public.control_tenants') IS NULL AS aislado`, [database, role]);
        need(Object.values(proof).every(Boolean));
        report('rol_cafeteria_preparado', { version: expectedVersion,
            permisos: Object.fromEntries(Object.entries(proof).map(([key, value]) => [key, Boolean(value)])) });
    } finally {
        await app?.end().catch(() => {});
        await master?.end().catch(() => {});
        secrets.destroy();
    }
}

main().catch((error) => {
    report('rol_cafeteria_pendiente', { paso: step,
        codigo: /^[0-9A-Z]{5}$/.test(error?.code || '') ? error.code : 'SIN_CODIGO' });
    process.exitCode = 1;
});
