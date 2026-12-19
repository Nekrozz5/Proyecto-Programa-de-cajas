const { validarFormatoFechaYYYYMMDD } = require('./fechas');

const VENTANA_VENCIMIENTOS = 30;
const MILISEGUNDOS_DIA = 86_400_000;
const calendarioBolivia = new Intl.DateTimeFormat('en', {
    timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit'
});

function diaLocalVencimientos(ahora) {
    const partes = calendarioBolivia.formatToParts(ahora);
    const { year, month, day } = Object.fromEntries(partes.map(({ type, value }) => [type, value]));
    return `${year.padStart(4, '0')}-${month}-${day}`;
}

function normalizarFechaVencimiento(fecha) {
    try {
        const normalizada = validarFormatoFechaYYYYMMDD(fecha);
        return normalizada?.startsWith('0000-') ? null : normalizada;
    } catch {
        return null;
    }
}

// Ambas fechas son días de calendario. UTC solo representa esos días para poder restarlos.
function calcularDiasHastaVencimiento(fecha, diaLocal) {
    if (!fecha) return null;
    return (Date.parse(fecha) - Date.parse(diaLocal)) / MILISEGUNDOS_DIA;
}

function clasificarVencimiento(diasRestantes, ventanaDias) {
    if (diasRestantes === null || diasRestantes > ventanaDias) return null;
    if (diasRestantes < 0) return 'vencido';
    return diasRestantes === 0 ? 'hoy' : 'proximo';
}

function validarVentanaVencimientos(ventanaDias) {
    if (!Number.isInteger(ventanaDias) || ventanaDias < 0 || ventanaDias > 365) {
        throw Object.assign(new Error('La ventana de vencimientos debe ser un entero entre 0 y 365.'), { status: 400 });
    }
}

module.exports = {
    VENTANA_VENCIMIENTOS, diaLocalVencimientos, normalizarFechaVencimiento,
    calcularDiasHastaVencimiento, clasificarVencimiento, validarVentanaVencimientos
};
