const { validarFormatoFechaYYYYMMDD, sumarDias } = require('./fechas');
const { situacionPrueba } = require('./prueba');

const calendario = new Intl.DateTimeFormat('es-BO', {
    timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit'
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tipos = ['alta', 'renovar', 'cancelar', 'reactivar'];

function fechaLaPaz(instante) {
    const partes = Object.fromEntries(calendario.formatToParts(instante).map(p => [p.type, p.value]));
    return [partes.year, partes.month, partes.day].join('-');
}

function campos(datos, nombres) {
    return datos !== null && typeof datos === 'object' && !Array.isArray(datos)
        && Object.keys(datos).length === nombres.length && nombres.every(k => Object.hasOwn(datos, k))
        && typeof datos.csrf === 'string';
}

function resumenValido(datos) {
    return campos(datos, ['csrf']);
}

function consultaValida(datos) {
    return campos(datos, ['csrf', 'tenantId']) && typeof datos.tenantId === 'string' && UUID.test(datos.tenantId);
}

function cambioValido(datos) {
    if (datos?.tipo === 'conceder_prueba' || datos?.tipo === 'convertir_prueba') {
        const conceder = datos.tipo === 'conceder_prueba';
        const extras = conceder ? ['duracionDias'] : ['pruebaId', 'revisionPlan'];
        if (!campos(datos, ['csrf', 'tenantId', 'tipo', 'operacionId', 'revisionEsperada', ...extras])
            || datos.revisionEsperada !== 0 || typeof datos.tenantId !== 'string' || !UUID.test(datos.tenantId)
            || typeof datos.operacionId !== 'string' || !UUID.test(datos.operacionId)) return false;
        return conceder
            ? Number.isInteger(datos.duracionDias) && datos.duracionDias >= 1 && datos.duracionDias <= 365
            : typeof datos.pruebaId === 'string' && UUID.test(datos.pruebaId)
                && Number.isInteger(datos.revisionPlan) && datos.revisionPlan > 0 && datos.revisionPlan <= 2147483647;
    }
    if (!campos(datos, ['csrf', 'tenantId', 'tipo', 'efectivaDesde', 'revisionEsperada', 'operacionId'])) return false;
    const { tenantId, tipo, efectivaDesde, revisionEsperada, operacionId } = datos;
    if (typeof tenantId !== 'string' || !UUID.test(tenantId) || typeof operacionId !== 'string' || !UUID.test(operacionId)
        || !tipos.includes(tipo) || !Number.isInteger(revisionEsperada) || revisionEsperada < 0 || revisionEsperada >= 2147483647
        || typeof efectivaDesde !== 'string' || efectivaDesde.length !== 10
        || efectivaDesde < '0001-01-01' || efectivaDesde > '9998-12-31') return false;
    try {
        return validarFormatoFechaYYYYMMDD(efectivaDesde) === efectivaDesde;
    } catch {
        return false;
    }
}

// UTC solo sirve para operar sobre componentes del calendario gregoriano.
// Ninguna fecha civil se interpreta como la hora local del proceso Node.
function mesSiguiente(fecha, ancla) {
    const [anio, mes] = fecha.split('-').map(Number);
    const ultimo = new Date(Date.UTC(anio, mes + 1, 0)).getUTCDate();
    return new Date(Date.UTC(anio, mes, Math.min(ancla, ultimo))).toISOString().slice(0, 10);
}

function finGracia(venceEl) {
    return sumarDias(venceEl, 3);
}

function estadoEn(evento, fecha) {
    if (!evento) return 'sin_registro';
    if (evento.tipo === 'cancelar') return 'cancelada';
    if (fecha < evento.venceEl) return 'vigente';
    return fecha < finGracia(evento.venceEl) ? 'gracia' : 'vencida';
}

function transicion(anterior, { tipo, efectivaDesde }, hoy) {
    if (efectivaDesde < hoy || (anterior && efectivaDesde < anterior.efectivaDesde)) return null;
    const estado = estadoEn(anterior, efectivaDesde);
    if ((tipo === 'alta' && estado === 'sin_registro')
        || (tipo === 'reactivar' && (estado === 'cancelada' || estado === 'vencida'))) {
        const diaAncla = Number(efectivaDesde.slice(-2));
        return { diaAncla, venceEl: mesSiguiente(efectivaDesde, diaAncla) };
    }
    if (estado !== 'vigente' && estado !== 'gracia') return null;
    if (tipo === 'cancelar') return { venceEl: null, diaAncla: null };
    if (tipo !== 'renovar' || anterior.venceEl > '9998-12-31') return null;
    return { diaAncla: anterior.diaAncla, venceEl: mesSiguiente(anterior.venceEl, anterior.diaAncla) };
}

// Recibe revisiones ascendentes. Una programación no desplaza el último
// evento efectivo. Los intervalos terminan justo al comenzar la fecha de corte.
function vigencia(eventos, hoy, prueba = null) {
    if (prueba && !eventos.length && !prueba.conversion) {
        const { estado } = situacionPrueba(prueba, hoy);
        const corte = estado === 'prueba' ? prueba.fin : null;
        return {
            estado, revision: 0, revisionEfectiva: null, venceEl: prueba.fin, finGracia: null,
            proximoVencimiento: corte, programado: null, proximaFecha: corte
        };
    }
    const indice = eventos.findLastIndex(e => e.efectivaDesde <= hoy);
    const actual = eventos[indice];
    const proximaFechaProgramada = eventos[indice + 1]?.efectivaDesde;
    const siguiente = proximaFechaProgramada && eventos.findLast(e => e.efectivaDesde === proximaFechaProgramada);
    const estado = !actual && siguiente ? 'programada' : estadoEn(actual, hoy);
    const venceEl = actual?.venceEl ?? null;
    const fin = venceEl && finGracia(venceEl);
    const corte = estado === 'vigente' ? venceEl : estado === 'gracia' ? fin : null;
    // Un cambio que entra antes o justo en el corte evita ese vencimiento.
    const proximo = eventos.slice(Math.max(0, indice)).find((e, i, lista) =>
        e.venceEl && e.venceEl > hoy && (!lista[i + 1] || e.venceEl < lista[i + 1].efectivaDesde));
    return {
        estado, revision: eventos.at(-1)?.revision ?? 0, revisionEfectiva: actual?.revision ?? null,
        venceEl, finGracia: fin, proximoVencimiento: proximo?.venceEl ?? null,
        programado: siguiente ? { tipo: siguiente.tipo, efectivaDesde: siguiente.efectivaDesde } : null,
        proximaFecha: corte && (!siguiente || corte < siguiente.efectivaDesde) ? corte : siguiente?.efectivaDesde ?? null
    };
}

// Condición adicional a la autorización local y al alcance del plan.
function permiteAperturaYComparacion(estado) {
    return ['sin_registro', 'vigente', 'gracia', 'prueba'].includes(estado);
}

module.exports = {
    fechaLaPaz, resumenValido, consultaValida, cambioValido, transicion, vigencia, permiteAperturaYComparacion
};
