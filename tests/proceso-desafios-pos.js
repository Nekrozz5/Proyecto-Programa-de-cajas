const { cerrarPoolsPostgres } = require('../database/postgres');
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
            headers: new Headers({ host: `${slug}.localhost` })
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
