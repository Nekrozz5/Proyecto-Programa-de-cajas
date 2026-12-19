const { validarFormatoFechaYYYYMMDD } = require('./fechas');
const {
    bolivianosACentavos, centavosABolivianos, restarCentavos, proporcionRedondeadaCentavos
} = require('../../lib/dinero');

const EDITORES_METAS = ['admin', 'propietario'];

function invalido(mensaje) {
    throw Object.assign(new Error(mensaje), { status: 400 });
}

function periodoMeta(tipo, fecha) {
    if (tipo !== 'diaria' && tipo !== 'mensual') invalido('Tipo de meta inválido.');
    if (typeof fecha !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(fecha)) {
        invalido('Se requiere una fecha local YYYY-MM-DD.');
    }
    try {
        validarFormatoFechaYYYYMMDD(fecha);
    } catch {
        invalido('La fecha de la meta no existe.');
    }
    const desde = tipo === 'diaria' ? fecha : fecha.slice(0, 8) + '01';
    // UTC solo para sumar unidades civiles sin depender del huso del proceso.
    const fin = new Date(desde + 'T00:00:00Z');
    if (tipo === 'diaria') fin.setUTCDate(fin.getUTCDate() + 1);
    else fin.setUTCMonth(fin.getUTCMonth() + 1);
    if (fin.getUTCFullYear() > 9999) invalido('Fin del periodo fuera de rango.');
    return { tipo, desde, hastaExclusivo: fin.toISOString().slice(0, 10) };
}

function objetivoCentavos(objetivo) {
    let centavos;
    try {
        centavos = bolivianosACentavos(objetivo);
    } catch {
        invalido('Importe de meta inválido. Usa bolivianos con centavos exactos.');
    }
    if (centavos === 0) invalido('La meta debe ser mayor que cero.');
    return centavos;
}

function validarCampos(datos, campos) {
    if (!datos || typeof datos !== 'object' || Object.getPrototypeOf(datos) !== Object.prototype
        || Object.keys(datos).some(campo => !campos.includes(campo))) {
        invalido('Parámetros de metas inválidos.');
    }
}

const calendario = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit'
});

function prepararConsulta(datos, ahora) {
    validarCampos(datos, ['fecha']);
    const hoy = calendario.format(ahora);
    const fecha = datos.fecha === undefined ? hoy : datos.fecha;
    function periodo(tipo) {
        const limites = periodoMeta(tipo, fecha);
        const estado = hoy < limites.desde ? 'futuro'
            : hoy >= limites.hastaExclusivo ? 'cerrado' : 'en_curso';
        return { ...limites, estado };
    }
    return { fecha, diaria: periodo('diaria'), mensual: periodo('mensual') };
}

function prepararCambio(datos) {
    validarCampos(datos, ['tipo', 'fecha', 'objetivo', 'versionEsperada', 'clave']);
    const { tipo, fecha, objetivo, versionEsperada, clave } = datos;
    if (!Number.isInteger(versionEsperada) || versionEsperada < 0 || versionEsperada >= 2147483647) {
        invalido('Versión esperada inválida.');
    }
    if (typeof clave !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clave)) {
        invalido('Se requiere una clave UUID v4 para guardar.');
    }
    return {
        ...periodoMeta(tipo, fecha), centavos: objetivoCentavos(objetivo),
        versionEsperada, clave: clave.toLowerCase()
    };
}

function calcularAvance(ventasNetas, objetivo) {
    const ventas = bolivianosACentavos(ventasNetas, { permitirNegativos: true });
    if (objetivo === null) return { porcentaje: null, falta: null, excedente: null };
    const meta = objetivoCentavos(objetivo);
    const diferencia = restarCentavos(ventas, meta);
    return {
        porcentaje: proporcionRedondeadaCentavos(ventas, 10000, meta) / 100,
        falta: centavosABolivianos(Math.max(0, -diferencia)),
        excedente: centavosABolivianos(Math.max(0, diferencia))
    };
}

module.exports = { EDITORES_METAS, periodoMeta, objetivoCentavos, prepararConsulta, prepararCambio, calcularAvance };
