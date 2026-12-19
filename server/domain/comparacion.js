const { validarFormatoFechaYYYYMMDD } = require('./fechas');
const {
    bolivianosACentavos, centavosABolivianos, restarCentavos, proporcionRedondeadaCentavos
} = require('../../lib/dinero');

const ZONA = 'America/La_Paz';
const DIA_MS = 86_400_000;
const CANALES = ['local', 'mototaxi', 'pedidos_ya', 'yango'];
const calendario = new Intl.DateTimeFormat('en', {
    timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit'
});

function invalido(mensaje) {
    return Object.assign(new Error(mensaje), { status: 400 });
}

function diaCalendario(fecha) {
    if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha) || fecha.startsWith('0000')) {
        throw invalido('Las fechas deben tener formato YYYY-MM-DD y ser fechas válidas.');
    }
    try {
        validarFormatoFechaYYYYMMDD(fecha);
    } catch {
        throw invalido('Las fechas deben tener formato YYYY-MM-DD y ser fechas válidas.');
    }
    // UTC se usa únicamente como calendario para sumar/restar días, sin depender del huso del proceso.
    return Date.parse(`${fecha}T00:00:00Z`);
}

function intervalo(periodo, hoy) {
    const inicio = diaCalendario(periodo?.desde);
    const fin = diaCalendario(periodo?.hastaExclusivo);
    if (fin <= inicio) throw invalido('El fin exclusivo debe ser posterior al inicio del periodo.');
    return {
        desde: periodo.desde,
        hastaExclusivo: periodo.hastaExclusivo,
        dias: (fin - inicio) / DIA_MS,
        incompleto: periodo.hastaExclusivo > hoy
    };
}

function prepararComparacion(datos, ahora = new Date()) {
    const partes = Object.fromEntries(calendario.formatToParts(ahora).map(({ type, value }) => [type, value]));
    const hoy = `${partes.year}-${partes.month}-${partes.day}`;
    const actual = intervalo(datos?.actual, hoy);
    const modo = datos?.base == null ? 'anterior' : 'elegido';
    const inicioAnterior = new Date(diaCalendario(actual.desde) - actual.dias * DIA_MS).toISOString().split('T')[0];
    const base = intervalo(datos?.base ?? { desde: inicioAnterior, hastaExclusivo: actual.desde }, hoy);

    const cajaFisicaId = datos?.cajaFisicaId ?? null;
    const canal = datos?.canal ?? null;
    if (cajaFisicaId !== null && (!Number.isSafeInteger(cajaFisicaId) || cajaFisicaId <= 0)) {
        throw invalido('La caja física debe ser un identificador entero positivo.');
    }
    if (canal !== null && !CANALES.includes(canal)) throw invalido('Canal de venta inválido.');

    return { zonaHoraria: ZONA, corte: ahora.toISOString(), modo, actual, base, filtros: { cajaFisicaId, canal } };
}

function metricas(fila) {
    const ventas = bolivianosACentavos(fila.ventas);
    const devoluciones = bolivianosACentavos(fila.devoluciones);
    const cantidadTickets = Number(fila.tickets);
    if (!Number.isSafeInteger(cantidadTickets) || cantidadTickets < 0) throw new Error('Cantidad de tickets fuera de rango.');
    const netas = restarCentavos(ventas, devoluciones);
    const promedio = cantidadTickets ? proporcionRedondeadaCentavos(ventas, 1, cantidadTickets) : 0;
    return { ventas, devoluciones, netas, cantidadTickets, promedio };
}

function publicar({ ventas, devoluciones, netas, cantidadTickets, promedio }) {
    return {
        ventasTotales: centavosABolivianos(ventas),
        totalDevoluciones: centavosABolivianos(devoluciones),
        ventasNetas: centavosABolivianos(netas),
        cantidadTickets,
        ticketPromedio: centavosABolivianos(promedio)
    };
}

function variacion(actual, base, monetaria = true) {
    const diferencia = restarCentavos(actual, base);
    return {
        absoluta: monetaria ? centavosABolivianos(diferencia) : diferencia,
        // La magnitud de una base negativa conserva el sentido del cambio de ventas netas.
        porcentual: base === 0 ? null : proporcionRedondeadaCentavos(diferencia, 10000, Math.abs(base)) / 100
    };
}

function resumirComparacion(consulta, filas) {
    const actual = metricas(filas.actual);
    const base = metricas(filas.base);
    return {
        ...consulta,
        actual: { ...consulta.actual, ...publicar(actual) },
        base: { ...consulta.base, ...publicar(base) },
        distintaDuracion: consulta.actual.dias !== consulta.base.dias,
        variaciones: {
            ventasTotales: variacion(actual.ventas, base.ventas),
            ventasNetas: variacion(actual.netas, base.netas),
            cantidadTickets: variacion(actual.cantidadTickets, base.cantidadTickets, false),
            ticketPromedio: variacion(actual.promedio, base.promedio)
        }
    };
}

module.exports = { prepararComparacion, resumirComparacion };
