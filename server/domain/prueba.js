const { sumarDias } = require('./fechas');

function finPrueba(inicio, duracionDias) {
    return sumarDias(inicio, duracionDias);
}

function situacionPrueba(prueba, hoy) {
    const { inicio, fin, duracionDias, conversion } = prueba;
    const convertida = !!conversion;
    const vigente = !convertida && inicio <= hoy && hoy < fin;
    // Las dos fechas son civiles. Restar medianoches UTC evita depender del huso del proceso.
    const diasRestantes = vigente ? (Date.parse(fin) - Date.parse(hoy)) / 86400000 : 0;
    return { inicio, fin, duracionDias, diasRestantes, estado: convertida ? 'convertida' : vigente ? 'prueba' : 'vencida' };
}

module.exports = { finPrueba, situacionPrueba };
