const { listarTenantsActivos } = require('../tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../tenancy/tenant-context');
const {
    prepararDiario, vistaPrevia, recuperarEnvios, reservarEnvio, iniciarEnvio, finalizarEnvio
} = require('../repositories/diario.repo');
const { enviarReporteDiario } = require('./mailer');
const { calendarioDiario, fechaCerrada } = require('../domain/diario');

const INTERVALO_MS = 5 * 60_000;
const claveProcesador = Symbol.for('programa-cajas.procesadorReporteDiario');

async function procesarDiario({ reloj = () => new Date(), fecha, comprobar = false } = {}) {
    if (comprobar) return vistaPrevia(fecha, reloj());
    const ahora = reloj();
    if (fecha !== undefined) fechaCerrada(fecha, calendarioDiario(ahora));
    const recuperados = await recuperarEnvios(ahora, fecha);
    const resultado = await prepararDiario(ahora, fecha);
    const estados = { incierto: recuperados.changes };
    if (resultado !== 'inactivo') {
        for (let i = 0; i < 50; i++) {
            const trabajo = await reservarEnvio(reloj(), fecha);
            if (!trabajo) break;
            const estado = await enviarReporteDiario(trabajo, () => iniciarEnvio(trabajo, reloj()));
            if (estado && await finalizarEnvio(trabajo, estado, reloj())) {
                estados[estado] = (estados[estado] || 0) + 1;
            }
        }
    }
    return { resultado, estados };
}

function registrarResultado(_slug, salida) {
    if (!salida) {
        console.error('[Diario] No se pudo procesar un negocio.');
        return;
    }
    if (salida.estados?.incierto) console.warn('[Diario] Hay envíos inciertos pendientes de conciliación.');
    if (salida.estados?.fallido) console.warn('[Diario] Hay envíos pendientes de reintento.');
}

async function procesarNegociosDiario({ listar = listarTenantsActivos, slug, informar = registrarResultado, ...opciones } = {}) {
    const negocios = (await listar()).filter(t => slug === undefined || t.slug === slug);
    if (slug !== undefined && !negocios.length) throw new Error('Negocio no disponible');
    for (const tenant of negocios) {
        let salida;
        try {
            salida = await ejecutarConContextoTenant({ tenantId: tenant.tenant_id, tenant },
                () => procesarDiario(opciones));
        } catch {
            salida = null;
        }
        informar(tenant.slug, salida);
    }
}

function iniciarProcesadorReporteDiario({
    modo = process.env.REPORTE_DIARIO_MODO, reloj = () => new Date(), programar = setTimeout, listar
} = {}) {
    if (modo !== 'interno' || process.env.NEXT_PHASE === 'phase-production-build' || globalThis[claveProcesador]) return;
    const prueba = process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT || process.env.POS_E2E_BOUND_PORT;
    if (prueba && programar === setTimeout) return;
    globalThis[claveProcesador] = true;
    if (programar === setTimeout) console.info('[Diario] Programador interno iniciado.');

    async function ciclo() {
        try {
            await procesarNegociosDiario({ reloj, listar });
        } catch {
            console.error('[Diario] No se pudieron consultar los negocios activos.');
        } finally {
            // Sin solapar barridos. A las 06:59 el siguiente corte es a las 07:00.
            const fin = reloj();
            const { hora } = calendarioDiario(fin);
            let demora = INTERVALO_MS - Number(fin) % INTERVALO_MS;
            // Sin este último corte, de 23:56 a 23:59 «ayer» cambiaría antes de atenderlo.
            if (hora >= '23:55' && hora < '23:59') demora -= 60_000;
            programar(ciclo, demora).unref();
        }
    }

    programar(ciclo, 0).unref();
}

module.exports = { procesarDiario, procesarNegociosDiario, iniciarProcesadorReporteDiario };
