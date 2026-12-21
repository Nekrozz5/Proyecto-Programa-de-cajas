// Valida fechas de calendario y devuelve YYYY-MM-DD; el valor vacío representa ausencia de fecha.
function validarFormatoFechaYYYYMMDD(fechaStr) {
    if (!fechaStr) return null;
    let limpia = String(fechaStr).trim();
    if (!limpia) return null;

    if (/^\d{4}-\d{2}-\d{2}T/.test(limpia)) {
        limpia = limpia.split('T')[0];
    }

    const match = limpia.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) throw new Error(`Formato de fecha inválido: "${fechaStr}". Debe ser YYYY-MM-DD.`);

    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10);
    const day = parseInt(match[3], 10);
    if (month < 1 || month > 12) throw new Error(`Fecha inválida: mes ${month} fuera de rango (01-12).`);
    const diasPorMes = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (day < 1 || day > diasPorMes[month - 1]) {
        throw new Error(`Fecha inválida: el día ${day} no es válido para el mes ${month} del año ${year}.`);
    }
    return limpia;
}

// Opera sobre componentes civiles YYYY-MM-DD ya validados.
function sumarDias(fecha, dias) {
    const valor = new Date(fecha + 'T00:00:00Z');
    valor.setUTCDate(valor.getUTCDate() + dias);
    return valor.toISOString().slice(0, 10);
}

module.exports = { validarFormatoFechaYYYYMMDD, sumarDias };
