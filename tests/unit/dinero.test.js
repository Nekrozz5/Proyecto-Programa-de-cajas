const test = require('node:test');
const assert = require('node:assert/strict');
const dinero = require('../../lib/dinero.js');

const {
    bolivianosACentavos,
    redondearBolivianosACentavos,
    centavosABolivianos,
    sumarCentavos,
    restarCentavos,
    proporcionRedondeadaCentavos,
    cocienteYRestoCentavos
} = dinero;

test('CommonJS y la importación ESM por nombre exponen las mismas funciones', async () => {
    const modulo = await import('../../lib/dinero.js');
    for (const nombre of [
        'bolivianosACentavos', 'redondearBolivianosACentavos', 'centavosABolivianos',
        'sumarCentavos', 'restarCentavos', 'proporcionRedondeadaCentavos', 'cocienteYRestoCentavos'
    ]) {
        assert.equal(typeof dinero[nombre], 'function');
        assert.equal(modulo[nombre], dinero[nombre]);
    }
});

test('Bs 0,10 + 0,20 = 0,30', () => {
    const total = sumarCentavos(bolivianosACentavos(0.10), bolivianosACentavos(0.20));
    assert.equal(total, 30);
    assert.equal(centavosABolivianos(total), 0.30);
});

test('Bs 35,90 menos 2,50 dejan un neto de Bs 33,40', () => {
    const neto = restarCentavos(bolivianosACentavos('35.90'), bolivianosACentavos('2.50'));
    assert.equal(neto, 3340);
    assert.equal(centavosABolivianos(neto), 33.40);
});

test('Bs 50 menos 33,40 dejan un vuelto de Bs 16,60', () => {
    const vuelto = restarCentavos(bolivianosACentavos(50), bolivianosACentavos(33.40));
    assert.equal(vuelto, 1660);
    assert.equal(centavosABolivianos(vuelto), 16.60);
});

test('la entrada exacta distingue la coma de pantalla y las magnitudes con signo', () => {
    assert.equal(bolivianosACentavos(' 0001.02000 '), 102);
    assert.equal(bolivianosACentavos(' 35,90 ', { permitirComa: true }), 3590);
    assert.throws(() => bolivianosACentavos('35,90'), TypeError);
    assert.throws(() => bolivianosACentavos('-0.01'), RangeError);
    assert.equal(bolivianosACentavos('-0.01', { permitirNegativos: true }), -1);
    assert.equal(restarCentavos(10, 15), -5);
    assert.equal(sumarCentavos(-5, 5), 0);
    assert.equal(centavosABolivianos(-5), -0.05);
    for (const cero of [0, -0, '0.00', '-0.000']) {
        assert.equal(bolivianosACentavos(cero), 0);
    }
    assert.equal(centavosABolivianos(-0), 0);
});

test('los importes de entrada no admiten fracciones significativas de centavo', () => {
    for (const valor of ['0.004', '0.005', '1.005', 1.005, '1.00000000000000001', 0.1 + 0.2]) {
        assert.throws(() => bolivianosACentavos(valor), RangeError);
    }
    assert.throws(() => bolivianosACentavos('1,005', { permitirComa: true }), RangeError);
});

test('un cálculo decimal se redondea al centavo más próximo con empates lejos de cero', () => {
    assert.equal(redondearBolivianosACentavos('0.0049999999999999999'), 0);
    assert.equal(redondearBolivianosACentavos('0.005'), 1);
    assert.equal(redondearBolivianosACentavos('-0.005'), -1);
    assert.equal(redondearBolivianosACentavos('-0.004'), 0);
    assert.equal(redondearBolivianosACentavos('1.005'), 101);
    assert.equal(redondearBolivianosACentavos('-1.005'), -101);
    assert.equal(redondearBolivianosACentavos('9.999'), 1000);
    assert.throws(() => redondearBolivianosACentavos(1.005), TypeError);
});

test('rechaza ausencias, coerciones, no finitos y decimales incompletos o ambiguos', () => {
    for (const valor of [
        '', '  ', null, undefined, false, true, [], [1], {}, 1n, NaN, Infinity, -Infinity,
        'NaN', 'Infinity', '1e2', '0x10', '2 Bs', '.50', '2.', '+3', '1 000', '1,2,3', '1,000.00', '1.000,00'
    ]) {
        assert.throws(() => bolivianosACentavos(valor, { permitirComa: true }), TypeError);
        assert.throws(() => redondearBolivianosACentavos(valor), TypeError);
    }
});

test('los centavos admitidos sobreviven a la salida en Bs y al transporte JSON del POS', () => {
    for (const [centavos, bs] of [
        [0, 0], [1, 0.01], [-1, -0.01], [29, 0.29], [101, 1.01], [3590, 35.90],
        [7_036_874_417_766_400, 70368744177664], [9_007_199_254_740_990, 90071992547409.90]
    ]) {
        const publico = JSON.parse(JSON.stringify(centavosABolivianos(centavos)));
        assert.equal(publico, bs);
        assert.equal(bolivianosACentavos(publico, { permitirNegativos: true }), centavos);
    }
});

test('cada terminación de dos dígitos es reversible hasta el cambio de precisión en 2⁴⁶ Bs', () => {
    for (const [unidades, base] of [['0', 0], ['70368744177663', 7_036_874_417_766_300]]) {
        for (let i = 0; i < 100; i++) {
            const decimal = unidades + '.' + String(i).padStart(2, '0');
            assert.equal(bolivianosACentavos(decimal), base + i);
            assert.equal(centavosABolivianos(base + i), Number(decimal));
        }
    }
    assert.throws(() => bolivianosACentavos('70368744177664.01'), RangeError);
    assert.equal(bolivianosACentavos('70368744177664.02'), 7_036_874_417_766_402);
});

test('un entero seguro también se rechaza si pierde centavos al pasar por Bs', () => {
    // En este intervalo, .90 y .91 se serializan como el mismo Number.
    assert.equal(bolivianosACentavos('90071992547409.90'), 9_007_199_254_740_990);
    assert.throws(() => bolivianosACentavos('90071992547409.91'), RangeError);
    assert.throws(() => centavosABolivianos(Number.MAX_SAFE_INTEGER), RangeError);
    assert.throws(() => sumarCentavos(9_007_199_254_740_990, 1), RangeError);
    assert.throws(() => restarCentavos(Number.MAX_SAFE_INTEGER, 1), RangeError);
    assert.throws(() => redondearBolivianosACentavos('90071992547409.905'), RangeError);
});

test('controla el rango de operandos y resultados aun si hay cancelación', () => {
    const grande = 9_000_000_000_000_000;
    assert.throws(() => bolivianosACentavos('90071992547409.92'), RangeError);
    assert.throws(() => bolivianosACentavos('9'.repeat(500)), RangeError);
    assert.throws(() => sumarCentavos(grande, grande), RangeError);
    assert.throws(() => restarCentavos(-grande, grande), RangeError);
    assert.throws(() => proporcionRedondeadaCentavos(grande, 2, 1), RangeError);
    assert.throws(() => cocienteYRestoCentavos(grande, 2, 1), RangeError);
    for (const invalido of [1.5, '1', null, NaN, Infinity, -Infinity, 2 ** 53]) {
        assert.throws(() => centavosABolivianos(invalido), RangeError);
        assert.throws(() => sumarCentavos(invalido, -1), RangeError);
        assert.throws(() => restarCentavos(1, invalido), RangeError);
        assert.throws(() => proporcionRedondeadaCentavos(0, invalido, 1), RangeError);
        assert.throws(() => cocienteYRestoCentavos(0, 1, invalido), RangeError);
    }
});

test('la proporción redondea una vez y conserva el signo del importe', () => {
    assert.equal(proporcionRedondeadaCentavos(4, 15, 100), 1);
    assert.equal(proporcionRedondeadaCentavos(10, 15, 100), 2);
    assert.equal(proporcionRedondeadaCentavos(-10, 15, 100), -2);
    assert.equal(proporcionRedondeadaCentavos(-1, 1, 3), 0);
    assert.equal(proporcionRedondeadaCentavos(1, 0, 1), 0);
    for (const operar of [proporcionRedondeadaCentavos, cocienteYRestoCentavos]) {
        assert.throws(() => operar(1, 1, 0), RangeError);
        assert.throws(() => operar(1, 1, -1), RangeError);
        assert.throws(() => operar(1, -1, 2), RangeError);
    }
});

test('la cuota de descuento conserva el cociente en centavos y el resto sin redondear', () => {
    assert.deepEqual(cocienteYRestoCentavos(2, 2, 7), { cociente: 0, resto: 4 });
    assert.deepEqual(cocienteYRestoCentavos(10, 71, 100), { cociente: 7, resto: 10 });
    assert.deepEqual(cocienteYRestoCentavos(3, 0, 3), { cociente: 0, resto: 0 });
    assert.throws(() => cocienteYRestoCentavos(-1, 1, 2), RangeError);
});

test('el producto puede superar el rango seguro y conservar hasta la última unidad del resto', () => {
    const n = 4_000_000_000_000_000;
    // (n - 1)² = n × (n - 2) + 1.
    assert.deepEqual(cocienteYRestoCentavos(n - 1, n - 1, n), {
        cociente: 3_999_999_999_999_998, resto: 1
    });
    // La fracción queda a 1/n de medio centavo, por debajo del empate.
    assert.equal(proporcionRedondeadaCentavos(n - 1, 2_000_000_000_000_001, n), 2_000_000_000_000_000);
});
