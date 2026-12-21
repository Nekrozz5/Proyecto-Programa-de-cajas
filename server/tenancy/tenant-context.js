/**
 * Resolución de tenant exclusivamente en servidor.
 *
 * AWS_MULTI_TENANT deriva el slug del host validado por el servidor y consulta
 * el registro central; nunca usa tenant_id enviado en JSON por el cliente.
 */
const { obtenerTenantPorSlug } = require('./tenant-registry');
const { ErrorEntrada, exigirEntradaNegocio, obtenerSlugDesdeHost } = require('./host-plataforma');
const { AsyncLocalStorage } = require('async_hooks');

const almacenamientoTenant = new AsyncLocalStorage();

async function obtenerContextoTenantDesdeRequest(request) {
    const { slug } = exigirEntradaNegocio(request);
    let tenant;
    try {
        tenant = await obtenerTenantPorSlug(slug);
    } catch {
        throw new ErrorEntrada(503, 'Servicio no disponible.');
    }
    if (!tenant) throw new ErrorEntrada(404, 'Negocio no encontrado o inactivo.');
    return { tenantId: tenant.tenant_id, tenant };
}

function tenantDelPayload(payload) {
    const tenantId = String(payload && (payload.tenantId || payload.tenant_id) || '').trim();
    if (!tenantId) return null;
    return tenantId;
}

function validarContextoTenant(contexto) {
    if (!contexto?.tenantId || contexto.tenantId !== contexto.tenant?.tenant_id) {
        throw new Error('Contexto de tenant obligatorio para acceder a PostgreSQL.');
    }
    return contexto;
}

function ejecutarConContextoTenant(contexto, fn) {
    validarContextoTenant(contexto);
    return almacenamientoTenant.run(contexto, fn);
}

function obtenerContextoTenantActual() {
    return almacenamientoTenant.getStore() || null;
}

function exigirContextoTenant() {
    return validarContextoTenant(obtenerContextoTenantActual());
}

module.exports = {
    obtenerSlugDesdeHost,
    obtenerContextoTenantDesdeRequest,
    tenantDelPayload,
    ejecutarConContextoTenant,
    obtenerContextoTenantActual,
    exigirContextoTenant
};
