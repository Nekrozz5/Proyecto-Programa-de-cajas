const { errorAviso } = require('./avisos');

const PREFIJO_ANOMALIA = 'anomalia:v1:';
const HORA_MS = 3_600_000;
const ORIGENES = ['anulacion', 'descuento'];
const REGLAS_PROPUESTAS = Object.freeze({
    anulacionesMinimas: 3, descuentoMinimoPuntosBase: 2000, ventasMinimasDescuento: 4
});

function ultimaHoraCerrada(ahora) {
    if (!Number.isFinite(ahora)) throw new RangeError('Reloj de avisos inválido.');
    return new Date((Math.floor(ahora / HORA_MS) - 1) * HORA_MS).toISOString();
}

// Cada regla conserva su propio inicio al editar los umbrales. Una reactivación
// omite las horas de la pausa y nunca hace retroceder el avance confirmado.
function iniciosReglas(activas, anteriores, ahora) {
    if (!activas || Object.getPrototypeOf(activas) !== Object.prototype ||
        Object.keys(activas).length !== ORIGENES.length ||
        ORIGENES.some(origen => !Object.hasOwn(activas, origen) || typeof activas[origen] !== 'boolean')) {
        throw errorAviso(400, 'Indica qué reglas de avisos quieres activar.');
    }
    const ultima = ultimaHoraCerrada(ahora);
    return Object.fromEntries(ORIGENES.map(origen =>
        [origen, activas[origen] ? anteriores[origen] ?? ultima : null]));
}

function siguienteHoraAnomalias(inicios, completadas, ahora) {
    const limite = Date.parse(ultimaHoraCerrada(ahora));
    const pendientes = ORIGENES.filter(origen => inicios[origen]).map(origen => {
        const anterior = completadas[origen];
        const inicio = Date.parse(inicios[origen]);
        return { origen, hora: anterior ? Math.max(inicio, Date.parse(anterior) + HORA_MS) : inicio };
    });
    const hora = Math.min(...pendientes.map(pendiente => pendiente.hora));
    if (hora > limite) return null;
    return {
        periodo: validarPeriodoAnomalias(new Date(hora).toISOString(), ahora),
        origenes: pendientes.filter(pendiente => pendiente.hora === hora).map(pendiente => pendiente.origen)
    };
}

function validarPeriodoAnomalias(desde, ahora = Date.now()) {
    const inicio = typeof desde === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(desde)
        ? Date.parse(desde) : NaN;
    if (!Number.isFinite(inicio) || desde.startsWith('0000') ||
        new Date(inicio).toISOString() !== desde || inicio + HORA_MS > ahora) {
        throw errorAviso(400, 'Indica el inicio UTC de una hora completa que ya terminó.');
    }
    return { desde, hasta: new Date(inicio + HORA_MS).toISOString() };
}

function validarReglasAnomalias(reglas) {
    const campos = {
        anulacionesMinimas: 2_147_483_647,
        descuentoMinimoPuntosBase: 10_000,
        ventasMinimasDescuento: 2_147_483_647
    };
    if (!reglas || Object.getPrototypeOf(reglas) !== Object.prototype ||
        Object.keys(reglas).length !== Object.keys(campos).length ||
        Object.entries(campos).some(([clave, maximo]) => !Object.hasOwn(reglas, clave) ||
            !Number.isInteger(reglas[clave]) || reglas[clave] < 1 || reglas[clave] > maximo)) {
        throw errorAviso(400, 'La configuración de las reglas de avisos es inválida.');
    }
    return reglas;
}

function evaluarIndicadores(periodo, reglas, totales) {
    const { ventasPeriodo, anuladas, anuladasFueraDeCohorte, ventasEvaluables, descuentosSobreUmbral } = totales;
    const { anulacionesMinimas, descuentoMinimoPuntosBase, ventasMinimasDescuento } = reglas;
    return {
        anulacion: {
            periodo, valorObservado: anuladas,
            umbral: { casosMinimos: anulacionesMinimas },
            base: { muestra: ventasPeriodo + anuladasFueraDeCohorte, ventasPeriodo, anuladasFueraDeCohorte },
            cumple: anuladas >= anulacionesMinimas
        },
        descuento: {
            periodo, valorObservado: descuentosSobreUmbral,
            umbral: { casosMinimos: 1, descuentoMinimoPuntosBase, muestraMinima: ventasMinimasDescuento },
            base: { muestra: ventasEvaluables, ventasPeriodo, ventasNoEvaluables: ventasPeriodo - ventasEvaluables },
            cumple: ventasEvaluables >= ventasMinimasDescuento && descuentosSobreUmbral > 0
        }
    };
}

function validarMotivoRevision(motivo) {
    const limpio = typeof motivo === 'string' ? motivo.trim() : '';
    if (limpio.length < 3 || limpio.length > 500 || /[\u0000-\u001f\u007f]/.test(limpio)) {
        throw errorAviso(400, 'El motivo de revisión debe tener de 3 a 500 caracteres en una sola línea.');
    }
    return limpio;
}

module.exports = {
    REGLAS_PROPUESTAS, ultimaHoraCerrada, iniciosReglas, siguienteHoraAnomalias,
    PREFIJO_ANOMALIA, HORA_MS, validarPeriodoAnomalias, validarReglasAnomalias,
    evaluarIndicadores, validarMotivoRevision
};
