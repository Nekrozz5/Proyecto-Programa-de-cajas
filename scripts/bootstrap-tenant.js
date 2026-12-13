const { obtenerPool, cerrarPoolsPostgres } = require('../database/postgres');
const { ejecutarMigracionesControl } = require('../database/migraciones-control');
const { provisionarTenant } = require('../database/provisionar-tenant');
const { crearTenant, validarSlug } = require('../server/tenancy/tenant-registry');
const { configurarResolverSecretsManagerDesdeEntorno } = require('../server/tenancy/aws-secrets-manager');

class ErrorBootstrap extends Error {}

async function prepararRegistroTenant({ slug, nombre, databaseName }) {
    const urlControl = process.env.CONTROL_DATABASE_URL;
    const urlMantenimiento = new URL(urlControl);
    urlMantenimiento.pathname = '/postgres';
    const mantenimiento = await obtenerPool(urlMantenimiento.toString()).connect();

    try {
        // El bloqueo de sesión permite ejecutar CREATE DATABASE fuera de una transacción.
        await mantenimiento.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`bootstrap-tenant:${databaseName}`]);
        const base = await mantenimiento.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
        if (!base.rowCount) await mantenimiento.query(`CREATE DATABASE "${databaseName}"`);

        const control = obtenerPool(urlControl);
        const registro = await control.query('SELECT 1 FROM control_tenants WHERE slug = $1', [slug]);
        if (!registro.rowCount) {
            await crearTenant({ nombre, slug, databaseName, databaseSecretRef: `programa-cajas/dev/tenants/${slug}` });
        }
    } finally {
        mantenimiento.release(true);
    }
}

async function bootstrapTenant(slugEntrada, nombreEntrada) {
    let etapa = 'validar el slug. Uso: node scripts/bootstrap-tenant.js <slug> [nombre]';
    try {
        const slug = validarSlug(slugEntrada);
        const nombre = nombreEntrada ?? slug;

        etapa = 'migrar el control plane.';
        await ejecutarMigracionesControl();

        const databaseName = `negocio_${slug.replaceAll('-', '_')}`;
        if (!/^[a-z_][a-z0-9_]*$/.test(databaseName) || databaseName.length > 63) {
            throw new ErrorBootstrap('El nombre de la base operativa debe ser un identificador PostgreSQL de hasta 63 caracteres.');
        }

        etapa = 'crear la base operativa o registrar el tenant.';
        await prepararRegistroTenant({ slug, nombre, databaseName });

        etapa = 'configurar Secrets Manager. Comprueba AWS_REGION o AWS_DEFAULT_REGION.';
        if (!configurarResolverSecretsManagerDesdeEntorno()) {
            throw new ErrorBootstrap('TENANT_SECRETS_PROVIDER debe ser "aws".');
        }

        etapa = 'aprovisionar el tenant.';
        return await provisionarTenant(slug, { databaseUrlMigracion: process.env.TENANT_MIGRATION_DATABASE_URL });
    } catch (error) {
        // Los errores de PostgreSQL y del proveedor pueden incluir datos de conexión.
        if (error instanceof ErrorBootstrap) throw error;
        throw new ErrorBootstrap(`No se pudo ${etapa}`);
    }
}

function informarError(error) {
    console.error(error.message);
    process.exitCode = 1;
}

bootstrapTenant(process.argv[2], process.argv[3])
    .then((version) => console.log(`Versión de esquema: ${version}`))
    .catch(informarError)
    .finally(async () => {
        try {
            await cerrarPoolsPostgres();
        } catch {
            informarError(new ErrorBootstrap('No se pudieron cerrar las conexiones PostgreSQL.'));
        }
    });
