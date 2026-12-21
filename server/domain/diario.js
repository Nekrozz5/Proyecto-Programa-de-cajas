const { validarFormatoFechaYYYYMMDD } = require('./fechas');
const { bolivianosACentavos, restarCentavos } = require('../../lib/dinero');

const zona = 'America/La_Paz';
const medios = ['efectivo', 'qr', 'pedidos_ya', 'yango'];
const formatoLocal = new Intl.DateTimeFormat('en-CA', {
    timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function errorDiario(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function calendarioDiario(ahora) {
    const { year, month, day, hour, minute } = Object.fromEntries(
        formatoLocal.formatToParts(ahora).map(({ type, value }) => [type, value])
    );
    const hoy = year + '-' + month + '-' + day;
    const ayer = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) - 1));
    return { hoy, ayer: ayer.toISOString().slice(0, 10), hora: hour + ':' + minute, zona };
}

function fechaCerrada(fecha, calendario) {
    try {
        if (typeof fecha !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(fecha)) throw new Error();
        validarFormatoFechaYYYYMMDD(fecha);
    } catch {
        throw errorDiario('Fecha inválida. Usa AAAA-MM-DD.');
    }
    if (fecha >= calendario.hoy) throw errorDiario('El día local aún no ha terminado.');
    return fecha;
}

function validarProgramacion(datos) {
    if (typeof datos?.activo !== 'boolean' || typeof datos.hora !== 'string'
        || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(datos.hora)
        || Object.keys(datos).some(k => !['activo', 'hora'].includes(k))) {
        throw errorDiario('Indica activación y hora local HH:mm.');
    }
    return { activo: datos.activo, hora: datos.hora };
}

// Cada fila agrupa cabeceras de una sola clase, con los pagos ya agrupados por movimiento.
function resumirDia(filas) {
    const resumen = {
        tickets: 0, turnos: 0, cobradas: 0, devoluciones: 0, netas: 0, sinConciliar: 0,
        medios: Object.fromEntries(medios.map(m => [m, { cobradas: 0, devoluciones: 0, netas: 0 }]))
    };
    try {
        for (const fila of filas) {
            if (fila.impreciso) throw new RangeError();
            const campo = fila.devolucion ? 'devoluciones' : 'cobradas';
            if (!fila.devolucion) resumen.tickets = fila.cantidad;
            resumen.turnos = fila.turnos;
            resumen.sinConciliar += fila.sin_conciliar;
            resumen[campo] = bolivianosACentavos(fila.total);
            for (const medio of medios) resumen.medios[medio][campo] = bolivianosACentavos(fila[medio]);
        }
        for (const grupo of [resumen, ...Object.values(resumen.medios)]) {
            grupo.netas = restarCentavos(grupo.cobradas, grupo.devoluciones);
        }
        return resumen;
    } catch {
        throw errorDiario('El día contiene importes fuera del rango o de la precisión admitida.', 409);
    }
}

// El transporte siempre recibe un solo buzón, incluso con registros históricos.
function esBuzonIndividual(email) {
    return typeof email === 'string' && /^[a-z0-9._%+'-]+@[a-z0-9.-]+$/i.test(email);
}

function resultadoEntrega(email, info, error) {
    if (error) {
        if (error.code === 'EAUTH' || error.code === 'EDNS' || error.code === 'ECONNREFUSED'
            || (error.responseCode >= 400 && error.responseCode < 600)) return 'fallido';
        return 'incierto';
    }
    const contiene = lista => Array.isArray(lista) && lista.some(e => String(e).toLowerCase() === email);
    const aceptado = contiene(info?.accepted);
    const rechazado = contiene(info?.rejected);
    if (aceptado === rechazado) return 'incierto';
    return aceptado ? 'enviado' : 'fallido';
}

function textoResumen(r) {
    const bs = n => (n < 0 ? '-' : '') + Math.trunc(Math.abs(n) / 100) + ',' + String(Math.abs(n) % 100).padStart(2, '0');
    const importes = g => [g.cobradas, g.devoluciones, g.netas].map(bs).join(' / ');
    return [
        'Todas las cajas y canales · America/La_Paz',
        'Tickets: ' + r.tickets + ' · Turnos con movimientos comerciales: ' + r.turnos,
        'Cobradas / devoluciones / netas (Bs)',
        'Total: ' + importes(r),
        ...medios.map(m => m + ': ' + importes(r.medios[m])),
        ...(r.sinConciliar ? ['Pagos sin conciliar con la cabecera: ' + r.sinConciliar] : [])
    ].join('\n');
}

module.exports = {
    calendarioDiario, fechaCerrada, validarProgramacion, resumirDia, esBuzonIndividual,
    resultadoEntrega, textoResumen, errorDiario
};
