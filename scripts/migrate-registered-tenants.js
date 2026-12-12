const { obtenerPool, cerrarPoolsPostgres, obtenerSslDesdeEntorno } = require('../database/postgres');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { configurarResolverSecretsManagerDesdeEntorno } = require('../server/tenancy/aws-secrets-manager');
const { obtenerPoolTenant, validarSlug } = require('../server/tenancy/tenant-registry');

function masterUrl(database) {
    const host = process.env.RDS_MASTER_HOST;
    const username = process.env.RDS_MASTER_USERNAME;
    const password = process.env.RDS_MASTER_PASSWORD;
    const port = Number(process.env.RDS_MASTER_PORT || 5432);
    if (!host || !username || !password || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Faltan las credenciales de migración de RDS.');
    }
    const url = new URL('postgresql://localhost');
    url.hostname = host;
    url.port = String(port);
    url.username = username;
    url.password = password;
    url.pathname = `/${database}`;
    return url.toString();
}

async function migrarTenant(tenant, respaldoDesde) {
    const slug = validarSlug(tenant.slug);
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(tenant.database_name || '') || tenant.database_name === 'postgres' ||
        tenant.database_name === new URL(process.env.CONTROL_DATABASE_URL).pathname.slice(1) ||
        tenant.database_name === 'template0' || tenant.database_name === 'template1') {
        throw new Error('La base operativa registrada no es válida.');
    }
    if (!tenant.ultimo_backup_exitoso || new Date(tenant.ultimo_backup_exitoso) < respaldoDesde) {
        throw new Error('El negocio no tiene un respaldo confirmado después del inicio de esta operación.');
    }
    const appPool = await obtenerPoolTenant(tenant);
    const { rows: [app] } = await appPool.query(`
        SELECT current_database() AS database_name, current_user AS role_name,
               to_regclass('public.control_tenants') IS NOT NULL AS is_control,
               EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id <> $1) AS foreign_users
    `, [tenant.tenant_id]);
    if (app.database_name !== tenant.database_name || app.is_control || app.foreign_users) {
        throw new Error('La conexión de aplicación no corresponde a la base registrada.');
    }
    const migratorPool = obtenerPool(masterUrl(tenant.database_name), { max: 2, ssl: obtenerSslDesdeEntorno() });
    {
        const { rows: [master] } = await migratorPool.query('SELECT current_database() AS database_name, current_user AS role_name');
        if (master.database_name !== tenant.database_name || master.role_name === app.role_name) {
            throw new Error('La conexión de migración no corresponde a la base registrada.');
        }
        const version = await ejecutarMigracionesEnPool(migratorPool);
        // Los objetos creados por el rol de migración deben quedar utilizables por la aplicación.
        await migratorPool.query(`DO $grant$
            DECLARE item RECORD;
            BEGIN
                FOR item IN
                    SELECT c.relname, c.relkind FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public' AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                      AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
                LOOP
                    IF item.relkind = 'S' THEN
                        EXECUTE format('GRANT ALL ON SEQUENCE public.%I TO %I', item.relname, $1);
                    ELSE
                        EXECUTE format('GRANT ALL ON TABLE public.%I TO %I', item.relname, $1);
                    END IF;
                END LOOP;
            END $grant$`.replaceAll('$1', `'${app.role_name.replaceAll("'", "''")}'`));
        await migratorPool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO "${app.role_name.replaceAll('"', '""')}"`);
        await migratorPool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO "${app.role_name.replaceAll('"', '""')}"`);
        const { rows: [versionRow] } = await appPool.query(`
            SELECT max(version) AS version, count(*) FILTER (WHERE version = $1) AS copies
            FROM schema_migrations
        `, [version]);
        const { rows: [access] } = await appPool.query(`
            SELECT has_table_privilege(current_user, 'public.eventos_auditoria', 'SELECT')
                   AND has_table_privilege(current_user, 'public.eventos_auditoria', 'INSERT') AS audit,
                   has_sequence_privilege(current_user, 'public.recibos_internos_seq', 'USAGE') AS receipts
        `);
        if (Number(versionRow.version) !== version || Number(versionRow.copies) !== 1 || !access.audit || !access.receipts) {
            throw new Error('La verificación de esquema o permisos de aplicación falló.');
        }
        return version;
    }
}

async function main() {
    const [selector, cutoffRaw] = process.argv.slice(2);
    const respaldoDesde = new Date(cutoffRaw);
    if (!selector || !cutoffRaw || Number.isNaN(respaldoDesde.getTime())) {
        throw new Error('Uso: migrate-registered-tenants.js <slug|--all> <inicio-respaldo-ISO>');
    }
    if (!configurarResolverSecretsManagerDesdeEntorno()) throw new Error('El proveedor de secretos AWS no está activo.');
    const control = obtenerPool(process.env.CONTROL_DATABASE_URL);
    const { rows: tenants } = await control.query(`
        SELECT tenant_id, slug, database_name, database_secret_ref, estado, schema_version, ultimo_backup_exitoso
        FROM control_tenants
        WHERE (estado IN ('activo', 'suspendido') OR schema_version > 0)
          AND ($1::text = '--all' OR slug = $1)
        ORDER BY slug
    `, [selector === '--all' ? selector : validarSlug(selector)]);
    if (!tenants.length) throw new Error('No se encontraron negocios registrados para migrar.');
    for (const tenant of tenants) {
        const version = await migrarTenant(tenant, respaldoDesde);
        const actualizado = await control.query(`UPDATE control_tenants SET schema_version = $2,
            actualizado_en = CASE WHEN schema_version IS DISTINCT FROM $2 THEN CURRENT_TIMESTAMP ELSE actualizado_en END
            WHERE tenant_id = $1 AND estado = $3`, [tenant.tenant_id, version, tenant.estado]);
        if (actualizado.rowCount !== 1) throw new Error(`Cambió el registro de ${tenant.slug} durante la migración.`);
        const { rows: [registro] } = await control.query(
            'SELECT schema_version, estado FROM control_tenants WHERE tenant_id = $1', [tenant.tenant_id]
        );
        if (registro.schema_version !== version || registro.estado !== tenant.estado) {
            throw new Error(`No se pudo confirmar la versión de ${tenant.slug} en el registro central.`);
        }
        console.log(JSON.stringify({ negocio: tenant.slug, version, estado: registro.estado, resultado: 'ok' }));
    }
    console.log(JSON.stringify({ total: tenants.length, migrados: tenants.length }));
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`Migración detenida: ${error.message}`);
        process.exitCode = 1;
    }).finally(cerrarPoolsPostgres);
}

module.exports = { migrarTenant };
