const test = require('node:test');
const assert = require('node:assert/strict');
const { exigirCobroComercial, protegerEfectivoHistorico } = require('../../server/domain/cobro-comercial');

test('rechaza solicitudes del formulario anterior antes de registrar el cobro', () => {
    const propina = { importe: '5', medio: 'efectivo', confirmada: true };
    for (const datos of [{ propina }, { totalConPropina: 45 }, { opcionesExtra: { propina } }]) {
        assert.throws(() => exigirCobroComercial(datos), { status: 422 });
    }
    assert.doesNotThrow(() => exigirCobroComercial({ montoEfectivo: 40, cambioEntregado: 10 }));
});

test('el efectivo personal histórico no se deduce del billete y el cambio', () => {
    const venta = { tipo: 'ingreso', monto_efectivo: 40, monto_recibido: 50, cambio: 5 };
    assert.deepEqual(protegerEfectivoHistorico(venta), { ...venta, monto_recibido: null, cambio: null });
    assert.equal(venta.cambio, 5);
    const qr = { ...venta, monto_efectivo: 0, monto_recibido: 5, cambio: 0 };
    assert.deepEqual(protegerEfectivoHistorico(qr), { ...qr, monto_recibido: null, cambio: null });
});

test('conserva el vuelto comercial exacto incluso en pagos mixtos', () => {
    const pago = { tipo: 'ingreso', monto_efectivo: '13.40', monto_recibido: 20, cambio: '6.60' };
    assert.deepEqual(protegerEfectivoHistorico(pago), pago);
});
