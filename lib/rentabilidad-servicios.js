const { bolivianosACentavos, centavosABolivianos } = require('./dinero');

const MARGEN_INICIAL = '30';
const ESCALA_UNIDADES = 10000n;
const CIEN_POR_CIENTO = 10000n;

function validarMargen(valor = MARGEN_INICIAL) {
    try {
        const puntos = bolivianosACentavos(valor, { permitirComa: true });
        if (puntos < 10000) return puntos / 100;
    } catch {}
    throw Object.assign(new Error('El margen debe estar entre 0 y 99,99 %, con hasta dos decimales.'), { status: 400 });
}

function cantidadEscalada(valor) {
    const partes = /^(\d+)(?:[.,](\d{1,4}))?$/.exec(String(valor).trim());
    const entero = partes && Number(partes[1] + (partes[2] || '').padEnd(4, '0'));
    if (!Number.isSafeInteger(entero) || entero <= 0) throw new Error('Ingresa unidades positivas con hasta cuatro decimales.');
    return BigInt(entero);
}

function techo(n, d) {
    const resultado = Number((n + d - 1n) / d);
    if (!Number.isSafeInteger(resultado)) throw new Error('El resultado excede el rango de cálculo.');
    return resultado;
}

// Los importes de la línea son totales, no precios unitarios. Se conserva la
// fracción exacta al calcular el mínimo necesario para cumplir el margen.
function analizarProducto({ ingreso, cmv, cantidad = 1 }, { previsto, unidades }, margen) {
    const objetivo = BigInt(bolivianosACentavos(validarMargen(margen)));
    const producto = cantidadEscalada(cantidad);
    const gastos = BigInt(bolivianosACentavos(previsto));
    // Sin servicios no hace falta conocer el volumen para estimar el precio.
    const volumen = gastos === 0n ? ESCALA_UNIDADES : cantidadEscalada(unidades);
    const ventas = BigInt(bolivianosACentavos(ingreso, { permitirNegativos: true }));
    const costo = BigInt(bolivianosACentavos(cmv, { permitirNegativos: true }));
    const bruto = ventas - costo;
    const costoCompleto = costo * volumen + gastos * producto;
    const ajustada = ventas * volumen - costoCompleto;
    const unitario = n => Number(n * ESCALA_UNIDADES) / Number(100n * volumen * producto);
    return {
        serviciosUnidad: unitario(gastos * producto),
        costoTotal: unitario(costoCompleto),
        ganancia: unitario(ajustada),
        margenBruto: ventas > 0n ? Number(bruto * 100n) / Number(ventas) : null,
        margen: ventas > 0n ? Number(ajustada * 100n) / Number(ventas * volumen) : null,
        precioSugerido: costo < 0n ? null : centavosABolivianos(techo(
            costoCompleto * ESCALA_UNIDADES * CIEN_POR_CIENTO, producto * volumen * (CIEN_POR_CIENTO - objetivo)
        )),
        // Si solo se vende este producto, cada unidad aporta precio menos CMV.
        equilibrio: gastos === 0n ? 0 : bruto > 0n ? techo(gastos * producto, bruto * ESCALA_UNIDADES) : null
    };
}

module.exports = { MARGEN_INICIAL, validarMargen, analizarProducto };
