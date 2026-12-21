const { cerrarPoolsPostgres } = require('../database/postgres');
const { cabecerasNegocio } = require('./postgres-fixture');
const {
    obtenerContextoTenantDesdeRequest,
    ejecutarConContextoTenant
} = require('../server/tenancy/tenant-context');
const {
    crearDesafioEmparejamiento,
    confirmarEmparejamiento
} = require('../server/tenancy/device-auth');

process.once('message', async ({ accion, slug, administradorId, datos }) => {
    let respuesta;
    try {
        const contexto = await obtenerContextoTenantDesdeRequest({
            method: 'POST', headers: cabecerasNegocio(slug)
        });
        const resultado = await ejecutarConContextoTenant(contexto, () =>
            accion === 'crear'
                ? crearDesafioEmparejamiento(contexto.tenantId, administradorId)
                : confirmarEmparejamiento({ ...datos, tenantId: contexto.tenantId })
        );
        respuesta = { resultado };
    } catch (error) {
        respuesta = { error: error.message };
    }

    await cerrarPoolsPostgres();
    process.send(respuesta, () => process.disconnect());
});
