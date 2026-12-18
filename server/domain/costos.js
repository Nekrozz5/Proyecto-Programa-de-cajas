/**
 * server/domain/costos.js
 * Funciones puras de cálculo de costos, inventario y prorrateo de descuentos.
 * Regla de negocio: Costo Promedio Ponderado según NIC 2 y prorrateo por restos mayores.
 * Sin dependencias de base de datos ni SQL.
 */

const { bolivianosACentavos, centavosABolivianos, proporcionRedondeadaCentavos } = require('../../lib/dinero');

function redondear2(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return 0;
    return Math.round((num + Number.EPSILON) * 100) / 100;
}

// Cantidades en diezmilésimas, costos de insumos en millonésimas de Bs.
// El producto de ambas escalas contiene 10⁸ unidades por centavo.
const UNIDADES_POR_CENTAVO = 100_000_000n;

function leerEscalado(valor, decimales, campo) {
    const texto = typeof valor === 'string' || Number.isFinite(valor) ? String(valor).trim() : '';
    const partes = /^(-?)(\d+)(?:\.(\d+))?$/.exec(texto);
    if (!partes) throw new TypeError(`${campo} debe ser un número decimal finito.`);
    const [, signo, entero, fraccion = ''] = partes;
    if (/[1-9]/.test(fraccion.slice(decimales))) {
        if (decimales === 0) throw new RangeError(`${campo} debe ser un número entero.`);
        throw new RangeError(`${campo} admite hasta ${decimales} decimales.`);
    }
    const unidades = Number(signo + entero + fraccion.slice(0, decimales).padEnd(decimales, '0'));
    if (!Number.isSafeInteger(unidades)) throw new RangeError(`${campo} excede el rango seguro.`);
    return BigInt(unidades);
}

function desdeEscalado(unidades, decimales, campo) {
    const entero = Number(unidades);
    const valor = entero / 10 ** decimales;
    if (!Number.isSafeInteger(entero) || leerEscalado(valor, decimales, campo) !== unidades) {
        throw new RangeError(`${campo} pierde precisión al expresarse como número.`);
    }
    return valor;
}

// Un entero seguro también debe conservar todos sus dígitos en la salida pública.
function escalar(valor, decimales, campo) {
    const unidades = leerEscalado(valor, decimales, campo);
    desdeEscalado(unidades, decimales, campo);
    return unidades;
}

function dividirRedondeado(dividendo, divisor) {
    if (divisor <= 0n) throw new RangeError('El denominador debe ser positivo.');
    const magnitud = dividendo < 0n ? -dividendo : dividendo;
    const resultado = (magnitud + divisor / 2n) / divisor;
    return dividendo < 0n ? -resultado : resultado;
}

function validarCantidadBase(valor, campo = 'La cantidad', minimo = 0.0001) {
    const cantidad = desdeEscalado(leerEscalado(valor, 4, campo), 4, campo);
    if (cantidad < minimo) throw new RangeError(`${campo} debe ser al menos ${minimo}.`);
    return cantidad;
}

function validarCostoInsumo(valor) {
    const costo = leerEscalado(valor, 6, 'El costo unitario');
    if (costo < 0n) throw new RangeError('El costo unitario no admite negativos.');
    return desdeEscalado(costo, 6, 'El costo unitario');
}

function validarEnvases(valor, permitirCero = false) {
    const envases = leerEscalado(valor, 0, 'La cantidad de envases');
    if (envases < (permitirCero ? 0n : 1n)) throw new RangeError('Cantidad de envases inválida.');
    return Number(envases);
}

function sumarCantidades(a, b) {
    const suma = escalar(a, 4, 'La cantidad') + escalar(b, 4, 'La cantidad');
    return desdeEscalado(suma, 4, 'El saldo');
}

function calcularCantidadBase(envases, factor, sueltos = 0) {
    const cerrados = BigInt(validarEnvases(envases, true));
    const nominal = escalar(factor, 4, 'El contenido nominal');
    const baseSuelta = escalar(sueltos, 4, 'La cantidad suelta');
    if (nominal < 0n || (cerrados > 0n && nominal === 0n) || baseSuelta < 0n) {
        throw new RangeError('Contenido o cantidad suelta inválidos.');
    }
    return desdeEscalado(cerrados * nominal + baseSuelta, 4, 'La cantidad base');
}

function calcularFactorBase(cantidad, envases) {
    const factor = dividirRedondeado(escalar(cantidad, 4, 'La cantidad base'), BigInt(validarEnvases(envases)));
    if (factor <= 0n) throw new RangeError('El contenido real por envase debe ser al menos 0.0001.');
    return desdeEscalado(factor, 4, 'El contenido real por envase');
}

function valorarCantidad(cantidad, costoUnitario) {
    const base = escalar(cantidad, 4, 'La cantidad');
    const costo = escalar(costoUnitario, 6, 'El costo unitario');
    if (costo < 0n) throw new RangeError('El costo unitario no admite negativos.');
    return centavosABolivianos(Number(dividirRedondeado(base * costo, UNIDADES_POR_CENTAVO)));
}

// Se retira la cantidad original al precio corregido, sin redondear primero el precio por gramo.
function valorarReversoCompra(cantidadOriginal, cantidadNueva, costoNuevo) {
    const original = Number(escalar(cantidadOriginal, 4, 'La cantidad original'));
    const nueva = Number(escalar(cantidadNueva, 4, 'La cantidad corregida'));
    if (original <= 0) throw new RangeError('La cantidad original debe ser positiva.');
    return centavosABolivianos(proporcionRedondeadaCentavos(-bolivianosACentavos(costoNuevo), original, nueva));
}

/**
 * El stock físico conserva su signo. Solo ponderan las existencias positivas.
 * @param {Object} params
 * @param {number|string} [params.stockActual=0] Saldo físico en unidad base.
 * @param {number|string} [params.costoActual=0] CPP anterior en Bs por unidad.
 * @param {number|string} params.cantidadComprada Cantidad positiva en unidad base.
 * @param {number|string} params.costoTotalCompra Importe no negativo en Bs.
 * @param {4|6} [params.decimales=4] Usar 6 para insumos.
 * @returns {{ stockAnterior: number, nuevoStock: number, costoUnitarioCompra: number, costoPromedioResultante: number }}
 */
function calcularCostoPromedioPonderado({
    stockActual = 0,
    costoActual = 0,
    cantidadComprada,
    costoTotalCompra,
    decimales = 4
}) {
    const importe = BigInt(bolivianosACentavos(costoTotalCompra)) * UNIDADES_POR_CENTAVO;
    return promediarEntrada(stockActual, costoActual, cantidadComprada, importe, decimales);
}

function promediarEntrada(stockActual, costoActual, cantidadComprada, importe, decimales) {
    if (decimales !== 4 && decimales !== 6) throw new RangeError('El CPP requiere 4 o 6 decimales.');
    const stock = leerEscalado(stockActual, 4, 'El stock anterior');
    const ponderable = stock > 0n ? stock : 0n;
    const costo = escalar(costoActual, 6, 'El CPP anterior');
    if (costo < 0n) throw new RangeError('El CPP anterior no admite negativos.');
    const cantidad = escalar(cantidadComprada, 4, 'La cantidad comprada');
    if (cantidad <= 0n) throw new RangeError('La cantidad comprada debe ser mayor a 0 para calcular el CPP.');
    const divisorEscala = decimales === 6 ? 1n : 100n;
    const unitario = dividirRedondeado(importe, cantidad * divisorEscala);
    const cpp = dividirRedondeado(ponderable * costo + importe, (ponderable + cantidad) * divisorEscala);

    return {
        stockAnterior: desdeEscalado(stock, 4, 'El stock anterior'),
        nuevoStock: desdeEscalado(stock + cantidad, 4, 'El stock resultante'),
        costoUnitarioCompra: desdeEscalado(unitario, decimales, 'El costo de compra'),
        costoPromedioResultante: desdeEscalado(cpp, decimales, 'El CPP resultante')
    };
}

// El CPP usa la suma exacta de cantidad × CPP, incluso cuando hay fracciones
// de centavo. Solo los importes de Kardex se liquidan en centavos por lote.
function valorarProduccion(componentes, rendimientoReal, stockActual, costoActual) {
    let total = 0n;
    const cuotas = componentes.map(({ insumoId, cantidad, cpp }) => {
        const valor = escalar(validarCantidadBase(cantidad), 4, 'La cantidad')
            * escalar(validarCostoInsumo(cpp), 6, 'El CPP del componente');
        total += valor;
        return { insumoId, centavos: valor / UNIDADES_POR_CENTAVO, resto: valor % UNIDADES_POR_CENTAVO };
    });
    const centavos = dividirRedondeado(total, UNIDADES_POR_CENTAVO);
    const pendientes = centavos - cuotas.reduce((suma, c) => suma + c.centavos, 0n);
    const orden = [...cuotas].sort((a, b) => Number(b.resto - a.resto) || a.insumoId - b.insumoId);
    for (let i = 0; i < pendientes; i++) orden[i].centavos++;

    const entrada = promediarEntrada(stockActual, costoActual, rendimientoReal, total, 6);
    return {
        importes: cuotas.map(c => centavosABolivianos(Number(c.centavos))),
        costoTotal: centavosABolivianos(Number(centavos)),
        costoUnitario: entrada.costoUnitarioCompra,
        cppResultante: entrada.costoPromedioResultante,
        stockResultante: entrada.nuevoStock
    };
}

/**
 * Prorratea el descuento total de un ticket entre cada una de sus líneas de detalle.
 * En centavos, cada línea recibe el piso de su cuota y hasta un centavo adicional.
 * Los empates se resuelven por detalle_id (o id) ascendente, sin reordenar la salida.
 * Un ticket vacío, incoherente o sin representación exacta en Bs devuelve [].
 *
 * @param {Object} params
 * @param {number|string} params.subtotalBruto - Suma de subtotales brutos del ticket
 * @param {number|string} params.descuentoTotal - Descuento global otorgado en la venta
 * @param {number|string} params.montoNeto - Monto total neto cobrado al cliente
 * @param {Array<Object>} params.lineas - Arreglo de líneas con { subtotal, ... }
 * @returns {Array<Object>} Líneas enriquecidas con { subtotal, descuento_prorrateado, ingreso_neto }
 */
function prorratearDescuentoTicket({
    subtotalBruto,
    descuentoTotal = 0,
    montoNeto,
    lineas = []
}) {
    if (!Array.isArray(lineas) || !lineas.length) return [];

    let bruto, descuento, subtotales;
    try {
        bruto = bolivianosACentavos(subtotalBruto);
        descuento = bolivianosACentavos(descuentoTotal);
        if (descuento > bruto || bruto - descuento !== bolivianosACentavos(montoNeto)) return [];
        subtotales = Array.from(lineas, (l) => bolivianosACentavos(l?.subtotal));
    } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return [];
        throw error;
    }

    // El contrato también admite líneas sin IDs. Solo en ese caso decide la posición.
    const sinIds = lineas.every((l) => l?.detalle_id == null && l?.id == null);
    const ids = new Set();
    const cuotas = [];
    let brutoPendiente = bruto;
    let descuentoPendiente = descuento;
    for (const [i, subtotal] of subtotales.entries()) {
        if (subtotal > brutoPendiente) return [];
        brutoPendiente -= subtotal;

        const clave = sinIds ? i : lineas[i].detalle_id ?? lineas[i].id;
        if (!Number.isSafeInteger(clave) && !(typeof clave === 'string' && /^\d+$/.test(clave))) return [];
        const id = BigInt(clave);
        if (ids.has(id)) return [];
        ids.add(id);

        let asignado = 0;
        let resto = 0;
        if (descuento === bruto) {
            asignado = subtotal;
        } else if (descuento > 0 && subtotal > 0) {
            // El piso y el resto caben en enteros seguros, el producto puede excederlos.
            // El piso aún puede subir un centavo. Solo el importe final debe ser reversible en Bs.
            const producto = BigInt(descuento) * BigInt(subtotal);
            const divisor = BigInt(bruto);
            asignado = Number(producto / divisor);
            resto = Number(producto % divisor);
        }
        descuentoPendiente -= asignado;
        cuotas.push({ id, subtotal, asignado, resto });
    }
    if (brutoPendiente !== 0) return [];

    if (descuentoPendiente > 0) {
        const candidatos = cuotas.filter((c) => c.resto > 0)
            .sort((a, b) => b.resto - a.resto || Number(a.id - b.id));
        for (let i = 0; i < descuentoPendiente; i++) candidatos[i].asignado++;
    }

    try {
        return cuotas.map(({ subtotal, asignado }, i) => ({
            ...lineas[i],
            subtotal: centavosABolivianos(subtotal),
            descuento_prorrateado: centavosABolivianos(asignado),
            ingreso_neto: centavosABolivianos(subtotal - asignado)
        }));
    } catch (error) {
        if (error instanceof RangeError) return [];
        throw error;
    }
}

module.exports = {
    redondear2,
    validarCantidadBase,
    validarCostoInsumo,
    validarEnvases,
    sumarCantidades,
    calcularCantidadBase,
    calcularFactorBase,
    valorarCantidad,
    valorarReversoCompra,
    valorarProduccion,
    calcularCostoPromedioPonderado,
    prorratearDescuentoTicket
};
