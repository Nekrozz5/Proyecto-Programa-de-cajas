const test = require('node:test');
const assert = require('node:assert/strict');
const {
    VENTANA_VENCIMIENTOS, diaLocalVencimientos, normalizarFechaVencimiento,
    calcularDiasHastaVencimiento, clasificarVencimiento, validarVentanaVencimientos
} = require('../../server/domain/vencimientos');

test('el día de Bolivia cambia a las 04:00 UTC aunque el proceso use otra zona', () => {
    assert.equal(diaLocalVencimientos(new Date('2027-01-01T03:59:59.999Z')), '2026-12-31');
    assert.equal(diaLocalVencimientos(new Date('2027-01-01T04:00:00.000Z')), '2027-01-01');
});

test('la fecha informativa admite el formato histórico y descarta fechas imposibles', () => {
    assert.equal(normalizarFechaVencimiento(' 2028-02-29T00:00:00Z '), '2028-02-29');
    for (const fecha of [null, '', 'sin fecha', '2026-02-29', '2026-04-31', '0000-01-01']) {
        assert.equal(normalizarFechaVencimiento(fecha), null);
    }
    assert.equal(calcularDiasHastaVencimiento('2028-03-01', '2028-02-28'), 2);
    assert.equal(calcularDiasHastaVencimiento('2026-12-31', '2027-01-01'), -1);
    assert.equal(calcularDiasHastaVencimiento(null, '2027-01-01'), null);
});

test('la ventana es inclusiva y conserva los estados hoy y vencido', () => {
    assert.equal(VENTANA_VENCIMIENTOS, 30);
    for (const [dias, ventana, estado] of [
        [30, 30, 'proximo'], [31, 30, null], [1, 7, 'proximo'],
        [0, 0, 'hoy'], [-1, 0, 'vencido'], [1, 0, null], [null, 30, null]
    ]) {
        assert.equal(clasificarVencimiento(dias, ventana), estado);
    }
    for (const ventana of [0, 30, 365]) validarVentanaVencimientos(ventana);
    for (const ventana of [-1, 366, 1.5, '30', null]) {
        assert.throws(() => validarVentanaVencimientos(ventana), { status: 400 });
    }
});
