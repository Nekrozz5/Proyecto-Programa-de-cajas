/**
 * Importes del POS en Bs y aritmética en centavos enteros (Number).
 * Los BigInt de productos y divisiones quedan dentro de este módulo.
 */

function enteroSeguro(valor) {
    if (!Number.isSafeInteger(valor)) {
        throw new RangeError('Se requiere un entero dentro del rango seguro.');
    }
    return valor === 0 ? 0 : valor;
}

// Lee todo el decimal antes de convertir. Solo se pasan dígitos enteros a Number.
function leerDecimal(texto, redondear = false) {
    const partes = /^(-?)(\d+)(?:\.(\d+))?$/.exec(texto);
    if (!partes) throw new TypeError('Se requiere un importe decimal en bolivianos.');

    const [, signo, unidades, fraccion = ''] = partes;
    if (!redondear && /[1-9]/.test(fraccion.slice(2))) {
        throw new RangeError('El importe contiene fracciones de centavo.');
    }

    const digitos = unidades + fraccion.slice(0, 2).padEnd(2, '0');
    const magnitud = enteroSeguro(Number(digitos));
    // El tercer dígito determina el redondeo de la magnitud, incluso en un empate.
    const ajuste = redondear && fraccion.length > 2 && fraccion[2] >= '5' ? 1 : 0;
    return enteroSeguro((signo === '-' ? -1 : 1) * (magnitud + ajuste));
}

function validarCentavos(centavos) {
    const valor = enteroSeguro(centavos);
    // El formato público en Bs puede confundir dos centavos enteros seguros.
    if (leerDecimal(String(valor / 100)) !== valor) {
        throw new RangeError('El importe pierde centavos al expresarlo en bolivianos.');
    }
    return valor;
}

/** Bs exactos (texto o Number heredado) → centavos. La coma se habilita en pantalla. */
function bolivianosACentavos(valor, { permitirNegativos = false, permitirComa = false } = {}) {
    if (typeof valor !== 'string' && !Number.isFinite(valor)) {
        throw new TypeError('Se requiere un decimal o un número finito en bolivianos.');
    }
    const texto = String(valor).trim();
    const centavos = leerDecimal(permitirComa === true ? texto.replace(',', '.') : texto);
    if (centavos < 0 && permitirNegativos !== true) {
        throw new RangeError('El importe no admite negativos.');
    }
    return validarCentavos(centavos);
}

/** Resultado calculado en Bs (texto decimal con signo) → centavos, empates lejos de cero. */
function redondearBolivianosACentavos(texto) {
    if (typeof texto !== 'string') throw new TypeError('Se requiere el texto decimal del cálculo.');
    return validarCentavos(leerDecimal(texto.trim(), true));
}

/** Centavos con signo → Bs numéricos reversibles para el POS. */
function centavosABolivianos(centavos) {
    return validarCentavos(centavos) / 100;
}

/** Ambos operandos y el resultado son centavos con signo. */
function sumarCentavos(a, b) {
    return validarCentavos(validarCentavos(a) + validarCentavos(b));
}

function restarCentavos(a, b) {
    return validarCentavos(validarCentavos(a) - validarCentavos(b));
}

function dividirProporcion(centavos, numerador, denominador) {
    const importe = BigInt(validarCentavos(centavos));
    const factor = BigInt(enteroSeguro(numerador));
    const divisor = BigInt(enteroSeguro(denominador));
    if (factor < 0n || divisor <= 0n) {
        throw new RangeError('La proporción requiere numerador no negativo y denominador positivo.');
    }
    const producto = importe * factor;
    return { cociente: producto / divisor, resto: producto % divisor, divisor };
}

/** Centavos con signo × fracción de enteros. Redondea una vez, con empates lejos de cero. */
function proporcionRedondeadaCentavos(centavos, numerador, denominador) {
    const { cociente, resto, divisor } = dividirProporcion(centavos, numerador, denominador);
    const magnitudResto = resto < 0n ? -resto : resto;
    const signo = resto < 0n ? -1n : 1n;
    const ajuste = magnitudResto * 2n >= divisor ? signo : 0n;
    return validarCentavos(Number(cociente + ajuste));
}

/**
 * Cuota no negativa en centavos × numerador / denominador.
 * Devuelve centavos enteros y el numerador de la fracción pendiente (resto / denominador).
 */
function cocienteYRestoCentavos(centavos, numerador, denominador) {
    const { cociente, resto } = dividirProporcion(centavos, numerador, denominador);
    if (centavos < 0) throw new RangeError('La cuota no admite importes negativos.');
    return { cociente: validarCentavos(Number(cociente)), resto: enteroSeguro(Number(resto)) };
}

module.exports = {
    bolivianosACentavos,
    redondearBolivianosACentavos,
    centavosABolivianos,
    sumarCentavos,
    restarCentavos,
    proporcionRedondeadaCentavos,
    cocienteYRestoCentavos
};
