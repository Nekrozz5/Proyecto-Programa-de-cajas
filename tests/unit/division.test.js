const test = require('node:test');
const assert = require('node:assert/strict');
const { solicitudDivision, distribuirCuenta, planificarParte } = require('../../server/domain/division');

const ref = {
    tenantIdEsperado: 'fixture', cajaId: 1, apertura: 0, version: 1,
    mesaId: '00000000-0000-4000-8000-000000000001',
    cuentaId: '00000000-0000-4000-8000-000000000002'
};
const iguales = { modo: 'iguales', personas: 3 };
const repartir = (lineas, bruto, plan = iguales, admin = false) =>
    distribuirCuenta(lineas, bruto, solicitudDivision({ ...ref, plan }).plan, admin);

test('reparte Bs 100 en orden fijo con cantidad y saldo exactos', () => {
    const partes = repartir([{ cantidad: 1, subtotal: '100.00' }], 10000);
    assert.deepEqual(partes.map(p => p.netoCentavos), [3333, 3333, 3334]);
    assert.deepEqual(partes.map(p => p.lineas.map(l => l.cantidad)), [[0.3333], [0.3333], [0.3334]]);
});

test('asigna el descuento por restos de línea y conserva los centavos entre personas', () => {
    const lineas = Object.freeze([0.02, 0.02, 0.02, 0.01].map(subtotal => Object.freeze({ cantidad: 3, subtotal })));
    const partes = repartir(lineas, 7, { ...iguales, descuentoTotal: '0.02', motivoDescuento: 'Promoción' }, true);
    assert.deepEqual(partes.map(p => p.netoCentavos), [1, 2, 2]);
    assert.deepEqual(partes.map(p => p.descuentoCentavos), [0, 1, 1]);
    assert.deepEqual(partes.map(p => p.lineas.map(l => l.descuentoCentavos)), [[0, 0, 0, 0], [0, 1, 0, 0], [1, 0, 0, 0]]);
});

test('asigna por posición de línea y cantidad, incluso para un mismo producto', () => {
    const lineas = [{ productoId: 1, cantidad: 2, subtotal: 10.02 }, { productoId: 1, cantidad: 1, subtotal: 5 }];
    const partes = repartir(lineas, 1502, {
        modo: 'por_lineas', partes: [
            [{ linea: 2, cantidad: 1 }, { linea: 1, cantidad: '0.75' }],
            [{ linea: 1, cantidad: '1.25' }]
        ],
        descuentoTotal: 0.03, motivoDescuento: 'Promoción'
    });
    assert.deepEqual(partes.map(p => p.lineas.map(l => [l.linea, l.cantidad, l.brutoCentavos, l.descuentoCentavos, l.netoCentavos])),
        [[[1, 0.75, 376, 1, 375], [2, 1, 500, 1, 499]], [[1, 1.25, 626, 1, 625]]]);
    assert.deepEqual(partes.map(p => p.netoCentavos), [874, 625]);
});

test('rechaza centavos, fracciones, cantidades, campos y límites inválidos', () => {
    const lineas = [{ cantidad: 1, subtotal: 1 }];
    const manual = cantidades => ({
        modo: 'por_lineas', partes: cantidades.map(cantidad => [{ linea: 1, cantidad }])
    });
    for (const [plan, status] of [
        [manual([0.2, 0.9]), 422], [manual([0.2, 0.7]), 422],
        [manual(['0.20001', 0.8]), 400], [{ ...iguales, personas: 51 }, 400],
        [{ ...iguales, descuentoTotal: '0.151', motivoDescuento: 'Promoción' }, 400],
        [{ ...iguales, descuentoTotal: '0.16', motivoDescuento: 'Promoción' }, 422]
    ]) {
        assert.throws(() => repartir(lineas, 100, plan), { status });
    }
    assert.throws(() => repartir([{ cantidad: 1, subtotal: 0.02 }], 2), { status: 422 });
    assert.throws(() => repartir([{ cantidad: 0.0001, subtotal: 1 }], 100), { status: 422 });
    assert.throws(() => repartir([{ cantidad: 1, subtotal: 1.01 }], 100), { status: 409 });
    assert.throws(() => solicitudDivision({ ...ref, pago: {
        metodoPago: 'qr', claveVenta: ref.cuentaId, tipoComprobante: 'factura'
    }, parte: 1 }, true), { status: 400 });
});

test('el consumo y los componentes se reparten con tramos acumulados de cuatro decimales', () => {
    const partes = repartir([{ cantidad: 1, subtotal: 100 }], 10000);
    const planVenta = {
        itemsProcesados: [{ cantidad: 1, componentesDetalleCombo: [{ cantidadTotal: 0.001 }] }],
        consumosDetalle: [{ insumos: { 1: 0.0002, 2: 0.0001 }, cupo: true }],
        consumoAcumuladoInsumos: { 1: { insumoId: 1 }, 2: { insumoId: 2 } }
    };
    const tramos = partes.map(parte => planificarParte(planVenta, partes, parte));
    assert.deepEqual(tramos.map(tramo => tramo.consumosDetalle[0].insumos),
        [{ 1: 0.0001 }, { 2: 0.0001 }, { 1: 0.0001 }]);
    assert.deepEqual(tramos.map(tramo => tramo.itemsProcesados[0].componentesDetalleCombo[0].cantidadTotal),
        [0.0003, 0.0004, 0.0003]);
    assert.deepEqual(tramos.map(tramo => Object.keys(tramo.consumoAcumuladoInsumos)), [['1'], ['2'], ['1']]);
});
