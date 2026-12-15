const test = require('node:test');
const assert = require('node:assert/strict');
const { prorratearDescuentoTicket } = require('../../server/domain/costos');
const { centavos } = require('../helpers/validaciones-simulador');

const casos = [
    {
        nombre: 'residuo de un centavo en tres líneas',
        subtotales: [0.10, 0.10, 0.10], bruto: 0.30, descuento: 0.01, neto: 0.29,
        descuentosEsperados: [0, 0, 0.01], netosEsperados: [0.10, 0.10, 0.09]
    },
    {
        nombre: 'precios decimales',
        subtotales: [0.29, 0.71], bruto: 1, descuento: 0.10, neto: 0.90,
        descuentosEsperados: [0.03, 0.07], netosEsperados: [0.26, 0.64]
    },
    {
        nombre: 'una sola línea',
        subtotales: [1.23], bruto: 1.23, descuento: 0.23, neto: 1,
        descuentosEsperados: [0.23], netosEsperados: [1]
    },
    {
        nombre: 'descuento igual al bruto',
        subtotales: [0.01, 0.02], bruto: 0.03, descuento: 0.03, neto: 0,
        descuentosEsperados: [0.01, 0.02], netosEsperados: [0, 0]
    },
    {
        nombre: 'descuento cero',
        subtotales: [0.25, 0.75], bruto: 1, descuento: 0, neto: 1,
        descuentosEsperados: [0, 0], netosEsperados: [0.25, 0.75]
    },
    {
        nombre: 'ticket mixto del simulador',
        subtotales: [24, 18], bruto: 42, descuento: 12, neto: 30,
        descuentosEsperados: [6.86, 5.14], netosEsperados: [17.14, 12.86]
    },
    {
        nombre: 'caracterización histórica del residuo negativo en la última línea',
        subtotales: [0.02, 0.02, 0.02, 0.01], bruto: 0.07, descuento: 0.02, neto: 0.05,
        descuentosEsperados: [0.01, 0.01, 0.01, -0.01], netosEsperados: [0.01, 0.01, 0.01, 0.02]
    }
];

for (const caso of casos) {
    test(`prorrateo: ${caso.nombre}`, () => {
        const lineas = caso.subtotales.map((subtotal, id) => ({ id, subtotal }));
        const resultado = prorratearDescuentoTicket({
            subtotalBruto: caso.bruto,
            descuentoTotal: caso.descuento,
            montoNeto: caso.neto,
            lineas
        });

        assert.deepEqual(resultado.map((linea) => linea.descuento_prorrateado), caso.descuentosEsperados);
        assert.deepEqual(resultado.map((linea) => linea.ingreso_neto), caso.netosEsperados);
        assert.equal(resultado.reduce((suma, linea) => suma + centavos(linea.descuento_prorrateado), 0), centavos(caso.descuento));
        assert.equal(resultado.reduce((suma, linea) => suma + centavos(linea.ingreso_neto), 0), centavos(caso.neto));
        assert.deepEqual(resultado.map((linea) => Object.keys(linea)), lineas.map(() => ['id', 'subtotal', 'descuento_prorrateado', 'ingreso_neto']));
        assert.deepEqual(lineas, caso.subtotales.map((subtotal, id) => ({ id, subtotal })));
    });
}
