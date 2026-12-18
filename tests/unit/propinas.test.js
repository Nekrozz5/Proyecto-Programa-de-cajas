const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizarPropina, normalizarOperacion, repartirPropina } = require('../../server/domain/propinas');
const { calcularCobroConPropina, custodiaPropinas } = require('../../app/caja/_lib/propinas');

test('mostrador separa el neto de los medios físicos y conserva centavos exactos', () => {
    const propina = { importe: '5,00', medio: 'efectivo' };
    assert.deepEqual(calcularCobroConPropina(4000, 0, 4000, propina),
        { importe: 5, total: 45, efectivo: 500, qr: 4000 });
    assert.deepEqual(calcularCobroConPropina(4000, 1500, 2500, { importe: '3.25', medio: 'qr' }),
        { importe: 3.25, total: 43.25, efectivo: 1500, qr: 2825 });
    for (const importe of ['0', '']) {
        assert.deepEqual(calcularCobroConPropina(4000, 4000, 0, { ...propina, importe }),
            { importe: 0, total: 40, efectivo: 4000, qr: 0 });
    }
    for (const importe of ['-1', '0.001', '1e2', '90071992547409.91']) {
        assert.equal(calcularCobroConPropina(4000, 4000, 0, { ...propina, importe }), null);
    }
});

test('el saldo actual distingue la custodia al cierre, compensaciones y anulaciones', () => {
    const pago = { tipo: 'liquidar', desdeApertura: 1 };
    const filas = [
        { importe: 5, medio: 'efectivo', estado: 'liquidada', historial: [pago] },
        { importe: 3.25, medio: 'qr', estado: 'pendiente', historial: [pago, { tipo: 'compensar', desdeApertura: 2 }] },
        { importe: 40, medio: 'qr', estado: 'anulada', historial: [] }
    ];
    assert.deepEqual(custodiaPropinas(filas, 0), { efectivo: 5, qr: 3.25 });
    assert.deepEqual(custodiaPropinas(filas, 1), { efectivo: 0, qr: 0 });
    assert.deepEqual(custodiaPropinas(filas), { efectivo: 0, qr: 3.25 });
});

test('propina voluntaria en Bs exactos, cero sin registro y confirmación explícita', () => {
    assert.equal(normalizarPropina(), null);
    assert.equal(normalizarPropina({ importe: '0.00' }), null);
    const valida = { importe: '5.00', medio: 'qr', confirmada: true };
    assert.deepEqual(normalizarPropina({ ...valida, receptorId: 99 }), { importe: 5, medio: 'qr' });
    for (const importe of [-1, '0.001', '5.00000000000001', true, NaN, null, '', '1e3']) {
        assert.throws(() => normalizarPropina({ ...valida, importe }), { status: 422 });
    }
    for (const cambio of [{ medio: 'mixto' }, { medio: 'yango' }, { confirmada: 'true' }, { confirmada: false }]) {
        assert.throws(() => normalizarPropina({ ...valida, ...cambio }), { status: 422 });
    }
});

test('propina de Bs 5 para tres personas, residuos por ID numérico sin depender del orden', () => {
    assert.deepEqual(repartirPropina(5, [10, '8', 2]), [
        { usuarioId: 2, importe: 1.67 }, { usuarioId: 8, importe: 1.67 }, { usuarioId: 10, importe: 1.66 }
    ]);
    assert.deepEqual(repartirPropina('0.03', [5, 3]), [
        { usuarioId: 3, importe: 0.02 }, { usuarioId: 5, importe: 0.01 }
    ]);
    for (const ids of [[], [1, '1'], [0], [true], ['2.1'], [1, 2, 3]]) {
        assert.throws(() => repartirPropina('0.02', ids), { status: 422 });
    }
});

test('la compensación exige clave, versión y motivo, sin aceptar cantidades del solicitante', () => {
    const datos = { tipo: 'compensar', clave: '7028e066-b041-4544-91eb-840911325305',
        ventaId: 1, version: 1, motivo: 'Corrección' };
    assert.deepEqual(normalizarOperacion({ ...datos, importe: 50, beneficiarios: [2] }), datos);
    for (const cambio of [{ clave: '' }, { ventaId: -1 }, { version: -1 }, { motivo: '   ' }, { tipo: 'editar' }]) {
        assert.throws(() => normalizarOperacion({ ...datos, ...cambio }), { status: 422 });
    }
});
