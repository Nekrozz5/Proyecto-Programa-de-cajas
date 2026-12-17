const test = require('node:test');
const assert = require('node:assert/strict');
const { prorratearDescuentoTicket } = require('../../server/domain/costos');
const { centavos } = require('../helpers/validaciones-simulador');

const casos = [
    {
        nombre: 'tres restos iguales, el menor id recibe el centavo',
        subtotales: [0.10, 0.10, 0.10], bruto: 0.30, descuento: 0.01, neto: 0.29,
        descuentosEsperados: [0.01, 0, 0], netosEsperados: [0.09, 0.10, 0.10]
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
        nombre: 'dos centavos entre tres restos de 4/7 sin descuento negativo en la última línea',
        subtotales: [0.02, 0.02, 0.02, 0.01], bruto: 0.07, descuento: 0.02, neto: 0.05,
        descuentosEsperados: [0.01, 0.01, 0, 0], netosEsperados: [0.01, 0.01, 0.02, 0.01]
    },
    {
        nombre: 'el ingreso de la última línea no excede sus 500 centavos',
        subtotales: [10, 10, 10, 5], bruto: 35, descuento: 0.02, neto: 34.98,
        descuentosEsperados: [0.01, 0.01, 0, 0], netosEsperados: [9.99, 9.99, 10, 5]
    },
    {
        nombre: 'las líneas sin importe quedan fuera del reparto',
        subtotales: [0, 0.01, 0.02, 0], bruto: 0.03, descuento: 0.01, neto: 0.02,
        descuentosEsperados: [0, 0, 0.01, 0], netosEsperados: [0, 0.01, 0.01, 0]
    },
    {
        nombre: 'bruto cero',
        subtotales: [0, 0], bruto: 0, descuento: 0, neto: 0,
        descuentosEsperados: [0, 0], netosEsperados: [0, 0]
    },
    {
        nombre: 'ticket vacío',
        subtotales: [], bruto: 0, descuento: 0, neto: 0,
        descuentosEsperados: [], netosEsperados: []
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

test('prorrateo: desempata por detalle numérico aunque el producto se repita y conserva el orden de entrada', () => {
    const lineas = Object.freeze(['10', '2', '15'].map((detalle_id, id) =>
        Object.freeze({ detalle_id, id, producto_id: 8, subtotal: '0.1000', costo_unitario: 0.0425 })));
    const resultado = prorratearDescuentoTicket({
        subtotalBruto: '0.30', descuentoTotal: '0.01', montoNeto: '0.29', lineas
    });
    assert.deepEqual(resultado, lineas.map((linea) => ({
        ...linea, subtotal: 0.10,
        descuento_prorrateado: linea.detalle_id === '2' ? 0.01 : 0,
        ingreso_neto: linea.detalle_id === '2' ? 0.09 : 0.10
    })));
});

test('prorrateo: acepta líneas sin identificadores y en empate respeta su posición', () => {
    const resultado = prorratearDescuentoTicket({
        subtotalBruto: 2, descuentoTotal: 0.01, montoNeto: 1.99, lineas: [{ subtotal: 1 }, { subtotal: 1 }]
    });
    assert.deepEqual(resultado.map((l) => l.descuento_prorrateado), [0.01, 0]);
});

test('prorrateo: conserva la diferencia de un id entre dos claves decimales grandes', () => {
    const resultado = prorratearDescuentoTicket({
        subtotalBruto: 2, descuentoTotal: 0.01, montoNeto: 1.99,
        lineas: [{ id: '9007199254740993', subtotal: 1 }, { id: '9007199254740992', subtotal: 1 }]
    });
    assert.deepEqual(resultado.map((l) => l.descuento_prorrateado), [0, 0.01]);
});

test('prorrateo: distingue restos separados por dos unidades con productos fuera del rango seguro', () => {
    // D = B − 1. Los restos B − s son 2 000 000 000 000 001 y 1 999 999 999 999 999.
    const resultado = prorratearDescuentoTicket({
        subtotalBruto: '40000000000000', descuentoTotal: '39999999999999.99', montoNeto: '0.01',
        lineas: [{ id: 2, subtotal: '19999999999999.99' }, { id: 1, subtotal: '20000000000000.01' }]
    });
    assert.deepEqual(resultado.map((l) => centavos(l.descuento_prorrateado)), [1_999_999_999_999_999, 2_000_000_000_000_000]);
    assert.deepEqual(resultado.map((l) => centavos(l.ingreso_neto)), [0, 1]);
});

test('prorrateo: el piso provisional puede perder precisión en Bs aunque el reparto final sea exacto', () => {
    // Neto de 25 c con pesos 15/16 y 1/16. El primer descuento pasa de …976 a …977 c.
    // Ambos enteros se leerían como 74999999999999.77 Bs si se convirtieran antes de repartir.
    const resultado = prorratearDescuentoTicket({
        subtotalBruto: '80000000000000', descuentoTotal: '79999999999999.75', montoNeto: '0.25',
        lineas: [{ subtotal: '75000000000000' }, { subtotal: '5000000000000' }]
    });
    assert.deepEqual(resultado.map((l) => centavos(l.descuento_prorrateado)), [7_499_999_999_999_977, 499_999_999_999_998]);
    assert.deepEqual(resultado.map((l) => centavos(l.ingreso_neto)), [23, 2]);
});

test('prorrateo: un histórico incoherente queda sin distribuir en lugar de forzar la conciliación', () => {
    const ticket = {
        subtotalBruto: 0.07, descuentoTotal: 0.02, montoNeto: 0.05,
        lineas: [0.02, 0.02, 0.02, 0.01].map((subtotal, id) => ({ id, subtotal }))
    };
    for (const cambios of [
        { montoNeto: 0.06 }, { subtotalBruto: 0.08, montoNeto: 0.06 },
        { subtotalBruto: 0.06, montoNeto: 0.04 }, { subtotalBruto: 0, descuentoTotal: 0, montoNeto: 0 },
        { descuentoTotal: -0.01, montoNeto: 0.08 }, { descuentoTotal: 0.08, montoNeto: -0.01 },
        { lineas: [] }, { lineas: [{ subtotal: 0.08 }, { subtotal: -0.01 }] },
        { lineas: [{ subtotal: null }, { subtotal: 0.07 }] }, { lineas: [{ subtotal: '0.070000000000000001' }] },
        { lineas: [{ id: 3, subtotal: 0.03 }, { id: '3', subtotal: 0.04 }] },
        { lineas: [{ detalle_id: 1, subtotal: 0.03 }, { subtotal: 0.04 }] },
        { montoNeto: null }, { descuentoTotal: NaN }, { subtotalBruto: '90071992547409.92' }
    ]) {
        assert.deepEqual(prorratearDescuentoTicket({ ...ticket, ...cambios }), [], JSON.stringify(cambios));
    }
});

// Oráculo para tickets pequeños. Cada centavo va a la línea más alejada por debajo
// de su cuota ideal. Se comparan distancias escaladas por el bruto, sin dividir ni ordenar.
function descontarCentavoACentavo(subtotales, ids, descuento) {
    const bruto = subtotales.reduce((suma, s) => suma + s, 0);
    const asignados = subtotales.map(() => 0);
    const distancia = (i) => descuento * subtotales[i] - bruto * asignados[i];
    for (let c = 0; c < descuento; c++) {
        let elegido = 0;
        for (let i = 1; i < subtotales.length; i++) {
            if (distancia(i) > distancia(elegido)
                || (distancia(i) === distancia(elegido) && ids[i] < ids[elegido])) elegido = i;
        }
        asignados[elegido]++;
    }
    return asignados;
}

test('prorrateo: 500 tickets reproducibles conservan límites, sumas y asignación por detalle al reordenar', () => {
    let semilla = 0x5eed03;
    function aleatorio(limite) {
        semilla = (Math.imul(semilla, 1664525) + 1013904223) >>> 0;
        return Math.floor(semilla * limite / 2 ** 32);
    }

    for (let caso = 0; caso < 500; caso++) {
        const subtotales = Array.from({ length: 1 + aleatorio(8) }, () => aleatorio(51));
        const ids = subtotales.map((_, i) => 30 - 3 * i);
        const bruto = subtotales.reduce((suma, s) => suma + s, 0);
        const descuento = aleatorio(bruto + 1);
        const esperados = descontarCentavoACentavo(subtotales, ids, descuento);
        const lineas = subtotales.map((s, i) => ({ detalle_id: ids[i], producto_id: i % 2, subtotal: s / 100 }));
        const ticket = { subtotalBruto: bruto / 100, descuentoTotal: descuento / 100, montoNeto: (bruto - descuento) / 100 };
        const resultado = prorratearDescuentoTicket({ ...ticket, lineas });
        const mensaje = `semilla 0x5eed03, caso ${caso}`;
        assert.deepEqual(resultado.map((l) => l.detalle_id), ids, mensaje);
        let sumaDescuentos = 0;
        let sumaNetos = 0;
        for (const [i, linea] of resultado.entries()) {
            const d = centavos(linea.descuento_prorrateado);
            const n = centavos(linea.ingreso_neto);
            assert.equal(d, esperados[i], mensaje);
            assert.ok(d >= 0 && d <= subtotales[i], mensaje);
            assert.ok(n >= 0 && n <= subtotales[i], mensaje);
            assert.equal(n, subtotales[i] - d, mensaje);
            sumaDescuentos += d;
            sumaNetos += n;
        }
        assert.equal(sumaDescuentos, descuento, mensaje);
        assert.equal(sumaNetos, bruto - descuento, mensaje);
        const inverso = prorratearDescuentoTicket({ ...ticket, lineas: [...lineas].reverse() });
        assert.deepEqual(inverso.reverse(), resultado, mensaje);
    }
});
