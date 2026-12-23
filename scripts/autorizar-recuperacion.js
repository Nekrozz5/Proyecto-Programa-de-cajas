// Herramienta de mantenimiento sin acceso web. Solo cambia el registro de
// un negocio suspendido. El origen vigente se obtiene siempre del control.
const { isDeepStrictEqual } = require('node:util');
const { obtenerPool, cerrarPoolsPostgres, enTransaccionPostgres } = require('../database/postgres');
const { validarSlug } = require('../server/tenancy/tenant-registry');
const { inventarioParaReapertura } = require('./recovery-snapshot');

class ErrorRecuperacion extends Error {}

function exigir(condicion, mensaje) {
    if (!condicion) throw new ErrorRecuperacion(mensaje);
}

function validarBase(nombre) {
    exigir(/^[a-z_][a-z0-9_]{0,62}$/.test(nombre) &&
        !['postgres', 'template0', 'template1'].includes(nombre), 'Base operativa no válida.');
}

async function examinar(clientes, nombre, oid, tenant) {
    const url = new URL(process.env.CONTROL_DATABASE_URL);
    url.pathname = '/' + nombre;
    url.searchParams.delete('database');
    url.searchParams.delete('dbname');
    const cliente = await obtenerPool(url.href).connect();
    clientes.push(cliente);
    await cliente.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await cliente.query("SET LOCAL lock_timeout = '5s'");
    await cliente.query('SET LOCAL search_path = pg_catalog');
    const { rowCount } = await cliente.query(`
        SELECT FROM pg_catalog.pg_database WHERE datname = current_database()
            AND datname = $1 AND oid = $2 AND to_regclass('public.control_tenants') IS NULL
    `, [nombre, oid]);
    exigir(rowCount === 1, 'La conexión no corresponde a la base autorizada.');
    const inventario = await inventarioParaReapertura(cliente);
    exigir(inventario.version === 'v' + tenant.schema_version, 'Historial operativo incompatible.');
    const { rows: [usuarios] } = await cliente.query(`
        SELECT count(*) > 0 AND bool_and(tenant_id IS NOT DISTINCT FROM $1) AS propios
        FROM public.usuarios
    `, [tenant.tenant_id]);
    exigir(usuarios.propios, 'Identidad del negocio incompatible.');
    return inventario;
}

async function autorizarRecuperacion(args) {
    const [negocio, destino, opcion] = args;
    exigir(args.length === 2 || (args.length === 3 && opcion === '--apply'),
        'Uso permitido con slug, base de destino y opcionalmente --apply.');
    const slug = validarSlug(negocio);
    validarBase(destino);
    const clientes = [];
    try {
        return await enTransaccionPostgres(obtenerPool(process.env.CONTROL_DATABASE_URL), async control => {
            await control.query("SET LOCAL lock_timeout = '5s'");
            const { rows: [tenant] } = await control.query(`
                SELECT t.tenant_id, t.database_name, t.base_oid, t.schema_version, d.oid AS destino
                FROM public.control_tenants t
                JOIN pg_catalog.pg_database o ON o.oid = t.base_oid AND o.datname = t.database_name
                JOIN pg_catalog.pg_database d ON d.datname = $2::text AND d.oid <> o.oid
                WHERE t.slug = $1 AND t.estado = 'suspendido' AND t.schema_version > 0
                  AND t.registro_oid = 'public.control_tenants'::regclass::oid
                  AND current_database() NOT IN (o.datname, d.datname)
                  AND NOT EXISTS (SELECT FROM public.control_tenants x
                      WHERE x.database_name = d.datname OR x.base_oid = d.oid)
                FOR UPDATE OF t NOWAIT
            `, [slug, destino]);
            exigir(tenant, 'Se requieren control vigente, origen suspendido y destino independiente sin asignar.');
            validarBase(tenant.database_name);
            const origen = await examinar(clientes, tenant.database_name, tenant.base_oid, tenant);
            const copia = await examinar(clientes, destino, tenant.destino, tenant);
            exigir(isDeepStrictEqual(origen, copia), 'Hay diferencias de datos, estructura o secuencias. Recuperación bloqueada.');
            if (opcion === '--apply') {
                // Conservar el estado suspendido hasta verificar el enrutamiento y los dispositivos.
                const { rowCount } = await control.query(`
                    UPDATE public.control_tenants SET database_name = $2, base_oid = $3,
                        generacion_acceso = gen_random_uuid(), ultimo_backup_exitoso = NULL,
                        actualizado_en = clock_timestamp()
                    WHERE tenant_id = $1 AND estado = 'suspendido'
                `, [tenant.tenant_id, destino, tenant.destino]);
                exigir(rowCount === 1, 'No se pudo confirmar el cambio.');
            }
            return { coincide: true, version: origen.version, aplicado: opcion === '--apply', estado: 'suspendido' };
        });
    } finally {
        // Conservar los bloqueos de ambas bases hasta el COMMIT o ROLLBACK del control.
        for (const cliente of clientes) {
            try {
                await cliente.query('ROLLBACK');
                cliente.release();
            } catch (error) {
                cliente.release(error);
            }
        }
    }
}

if (require.main === module) {
    autorizarRecuperacion(process.argv.slice(2))
        .then(resultado => console.log(JSON.stringify(resultado)))
        .finally(cerrarPoolsPostgres)
        .catch(error => {
            console.error(error instanceof ErrorRecuperacion ? error.message : 'No se pudo verificar la recuperación.');
            process.exitCode = 1;
        });
}

module.exports = { autorizarRecuperacion };
