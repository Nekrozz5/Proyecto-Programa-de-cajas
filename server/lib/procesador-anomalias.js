const { ejecutarConContextoTenant } = require('../tenancy/tenant-context');
const { listarTenantsActivos } = require('../tenancy/tenant-registry');
const { procesarHoraPendiente } = require('../repositories/anomalias.repo');

const HORAS_POR_NEGOCIO = 12;
const INTERVALO_MS = 5 * 60_000;
const claveProcesador = Symbol.for('programa-cajas.procesadorAnomalias');

// Un solo corte de reloj para todo el ciclo. Cada hora confirma por separado.
async function procesarAnomaliasPendientes({ reloj = Date.now, listar = listarTenantsActivos } = {}) {
    const ahora = Number(reloj());
    const resumen = { horas: 0, creados: 0, fallidos: 0 };
    for (const tenant of await listar()) {
        try {
            await ejecutarConContextoTenant({ tenantId: tenant.tenant_id, tenant }, async () => {
                for (let i = 0; i < HORAS_POR_NEGOCIO; i++) {
                    const resultado = await procesarHoraPendiente(ahora);
                    if (!resultado) break;
                    resumen.horas++;
                    resumen.creados += resultado.creados;
                }
            });
        } catch {
            resumen.fallidos++;
            console.error('[Avisos horarios] Quedó un negocio pendiente para el siguiente ciclo.');
        }
    }
    return resumen;
}

function iniciarProcesadorAnomalias({ reloj, listar, programar = setTimeout } = {}) {
    if (process.env.NEXT_PHASE === 'phase-production-build' || globalThis[claveProcesador]) return;
    const prueba = process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT || process.env.POS_E2E_BOUND_PORT;
    if (prueba && (!reloj || programar === setTimeout)) return;
    const ahora = reloj ?? Date.now;
    globalThis[claveProcesador] = true;

    async function ciclo() {
        const inicio = Number(ahora());
        try {
            await procesarAnomaliasPendientes({ reloj: () => inicio, listar });
        } catch {
            console.error('[Avisos horarios] No se pudieron consultar los negocios activos.');
        } finally {
            // Contar desde el inicio sin solapar ciclos ni acumular su duración.
            const duracion = Math.max(0, Number(ahora()) - inicio);
            programar(ciclo, Math.max(0, INTERVALO_MS - duracion)).unref();
        }
    }

    programar(ciclo, 0).unref();
}

module.exports = { iniciarProcesadorAnomalias, procesarAnomaliasPendientes };
