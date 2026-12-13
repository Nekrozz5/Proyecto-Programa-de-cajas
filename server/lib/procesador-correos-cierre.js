const { ejecutarConContextoTenant } = require('../tenancy/tenant-context');
const { listarTenantsActivos } = require('../tenancy/tenant-registry');
const {
    reservarCorreoCierre, renovarReservaCorreoCierre, confirmarCorreoCierre, reprogramarCorreoCierre
} = require('../repositories/correos-cierre.repo');
const { enviarNotificacionCierreCaja } = require('./mailer');

async function procesarCorreo(trabajo) {
    const comprobarReserva = () => renovarReservaCorreoCierre(trabajo);
    const renovacion = setInterval(() => {
        comprobarReserva().catch(() => {
            console.warn(`[Correo de cierre] Error al renovar reserva de ${trabajo.message_id}`);
        });
    }, 30_000);
    renovacion.unref();

    try {
        const resultado = await enviarNotificacionCierreCaja(trabajo.caja_id, { trabajo, comprobarReserva });
        if (resultado.enviado) {
            await confirmarCorreoCierre(trabajo);
        } else if (resultado.motivo !== 'reserva_perdida') {
            await reprogramarCorreoCierre(trabajo, resultado.motivo || 'error_envio', resultado.rechazados);
        }
    } finally {
        clearInterval(renovacion);
    }
}

async function procesarCorreosCierrePendientes() {
    for (const tenant of await listarTenantsActivos()) {
        try {
            await ejecutarConContextoTenant({ tenantId: tenant.tenant_id, tenant }, async () => {
                for (let procesados = 0; procesados < 5; procesados += 1) {
                    const trabajo = await reservarCorreoCierre();
                    if (!trabajo) break;
                    await procesarCorreo(trabajo);
                }
            });
        } catch (error) {
            console.error(`[Correo de cierre] Error al procesar el negocio ${tenant.slug} (${error.code || error.name})`);
        }
    }
}

const claveProcesador = Symbol.for('programa-cajas.procesadorCorreosCierre');

function iniciarProcesadorCorreosCierre() {
    if (globalThis[claveProcesador]) return;
    globalThis[claveProcesador] = true;

    async function ciclo() {
        try {
            await procesarCorreosCierrePendientes();
        } catch (error) {
            console.error(`[Correo de cierre] Error al consultar negocios activos (${error.code || error.name})`);
        } finally {
            setTimeout(ciclo, 10_000).unref();
        }
    }

    setTimeout(ciclo, 0).unref();
}

module.exports = { iniciarProcesadorCorreosCierre, procesarCorreosCierrePendientes };
