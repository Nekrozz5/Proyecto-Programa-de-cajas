const test = require('node:test');
const assert = require('node:assert/strict');
const {
    calcularCostoPromedioPonderado, calcularCantidadBase, calcularFactorBase,
    sumarCantidades, valorarCantidad, valorarReversoCompra
} = require('../../server/domain/costos');

test('CPP por gramo conserva los dos lotes intactos y su importe en Bs', () => {
    const primero = calcularCostoPromedioPonderado({
        cantidadComprada: '1000.0000', costoTotalCompra: '7.500', decimales: 6
    });
    assert.deepEqual(primero, {
        stockAnterior: 0, nuevoStock: 1000, costoUnitarioCompra: 0.007500, costoPromedioResultante: 0.007500
    });
    assert.deepEqual(calcularCostoPromedioPonderado({
        stockActual: 1000, costoActual: '0.007500', cantidadComprada: 1000, costoTotalCompra: 8.50, decimales: 6
    }), {
        stockAnterior: 1000, nuevoStock: 2000, costoUnitarioCompra: 0.008500, costoPromedioResultante: 0.008000
    });
});

test('solo se ponderan existencias positivas y el saldo físico puede seguir en déficit', () => {
    for (const [stock, saldo] of [[0, 3], [-2, 1], [-3, 0], [-4, -1]]) {
        assert.deepEqual(calcularCostoPromedioPonderado({
            stockActual: stock, costoActual: 7, cantidadComprada: 3, costoTotalCompra: 6, decimales: 6
        }), { stockAnterior: stock, nuevoStock: saldo, costoUnitarioCompra: 2, costoPromedioResultante: 2 });
    }
    assert.equal(calcularCostoPromedioPonderado({
        stockActual: 1, costoActual: 1, cantidadComprada: 1, costoTotalCompra: 0, decimales: 6
    }).costoPromedioResultante, 0.5);
});

test('el promedio usa el total sin reconstruirlo desde el unitario redondeado', () => {
    // 0,01 / 15 = 0,000666… mientras que 14 × 0,000714 / 15 = 0,0006664.
    const lote = calcularCostoPromedioPonderado({
        stockActual: 1, costoActual: 0, cantidadComprada: 14, costoTotalCompra: 0.01, decimales: 6
    });
    assert.equal(lote.costoUnitarioCompra, 0.000714);
    assert.equal(lote.costoPromedioResultante, 0.000667);
    assert.equal(calcularCostoPromedioPonderado({
        cantidadComprada: 20000, costoTotalCompra: 0.01, decimales: 6
    }).costoPromedioResultante, 0.000001);
    assert.equal(calcularCostoPromedioPonderado({
        cantidadComprada: 170, costoTotalCompra: 45
    }).costoPromedioResultante, 0.2647);
});

test('factor a cuatro decimales, conteo fraccionario y redondeo de importes con signo', () => {
    assert.equal(calcularFactorBase('1000.0001', 3), 333.3334);
    assert.equal(calcularFactorBase('4.0001', 2), 2.0001);
    assert.equal(calcularCantidadBase(6, '333.3333', '0.0001'), 1999.9999);
    assert.equal(sumarCantidades('1999.3750', '0.0001'), 1999.3751);
    assert.equal(valorarCantidad('0.6250', '0.008000'), 0.01);
    assert.equal(valorarCantidad('-0.6250', '0.008000'), -0.01);
    assert.equal(valorarCantidad(-0.0001, 0.000001), 0);
    assert.equal(valorarReversoCompra(2, 4, 0.01), -0.01);
    assert.equal(valorarReversoCompra(20000, 20000, 0.01), -0.01);
});

test('productos grandes admiten resultados reversibles y se rechazan desbordamientos', () => {
    const compra = calcularCostoPromedioPonderado({
        stockActual: '1000000000.1234', costoActual: '0.123456',
        cantidadComprada: 1000000000, costoTotalCompra: '123456789.01', decimales: 6
    });
    assert.equal(compra.costoPromedioResultante, 0.123456);
    assert.equal(compra.nuevoStock, 2000000000.1234);
    assert.equal(valorarCantidad(1000000000, '0.123456'), 123456000);
    assert.throws(() => sumarCantidades('900719925474.0991', 0.0001), RangeError);
    assert.throws(() => calcularCantidadBase(1000000000, 1000), RangeError);
    assert.throws(() => valorarCantidad(1, '9007199254.740989'), RangeError);
    assert.throws(() => valorarCantidad(1000000000, 1000000000), RangeError);
});

test('se rechazan datos ambiguos, escalas excesivas, envases fraccionarios y divisores inválidos', () => {
    const compra = { cantidadComprada: 1, costoTotalCompra: 1, decimales: 6 };
    for (const cantidadComprada of [0, -1, null, '', true, [], Infinity, NaN, '1e2', '1.00000000000000001']) {
        assert.throws(() => calcularCostoPromedioPonderado({ ...compra, cantidadComprada }));
    }
    for (const costoTotalCompra of [null, -1, '1.005', '1.00000000000000001']) {
        assert.throws(() => calcularCostoPromedioPonderado({ ...compra, costoTotalCompra }));
    }
    for (const datos of [{ costoActual: -1 }, { costoActual: '0.0000001' }, { stockActual: '0.00001' }]) {
        assert.throws(() => calcularCostoPromedioPonderado({ ...compra, ...datos }));
    }
    assert.throws(() => calcularFactorBase(1, 0));
    assert.throws(() => calcularFactorBase('0.0001', 3));
    assert.throws(() => calcularCantidadBase('1.00000000000000001', 1));
    assert.throws(() => valorarReversoCompra(1, 0, 2));
});
