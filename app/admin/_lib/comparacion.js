const DIA_MS = 86_400_000;

function hoyBolivia(ahora = new Date()) {
    const partes = Object.fromEntries(new Intl.DateTimeFormat('en', {
        timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(ahora).map(({ type, value }) => [type, value]));
    return `${partes.year}-${partes.month}-${partes.day}`;
}

function desplazarDia(fecha, dias) {
    const instante = Date.parse(`${fecha}T00:00:00Z`);
    if (!Number.isFinite(instante) || new Date(instante).toISOString().slice(0, 10) !== fecha) {
        throw new Error('Selecciona fechas válidas.');
    }
    const resultado = new Date(instante + dias * DIA_MS).toISOString().split('T')[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(resultado) || resultado.startsWith('0000')) {
        throw new Error('La fecha queda fuera del calendario admitido.');
    }
    return resultado;
}

function construirSolicitud({ desde, hasta, modo, baseDesde, baseHasta, cajaFisicaId, canal }) {
    return {
        actual: { desde, hastaExclusivo: desplazarDia(hasta, 1) },
        base: modo === 'elegido' ? { desde: baseDesde, hastaExclusivo: desplazarDia(baseHasta, 1) } : null,
        cajaFisicaId: cajaFisicaId === '' ? null : Number(cajaFisicaId),
        canal: canal || null
    };
}

module.exports = { hoyBolivia, desplazarDia, construirSolicitud };
