const test = require('node:test');
const assert = require('node:assert/strict');
const { periodoMeta, objetivoCentavos, prepararConsulta, prepararCambio, calcularAvance } = require('../../server/domain/metas');

test('avance en Bs sin tope, con falta o excedente y neto negativo', () => {
    assert.deepEqual(calcularAvance(80, 100), { porcentaje: 80, falta: 20, excedente: 0 });
    assert.deepEqual(calcularAvance(120, 100), { porcentaje: 120, falta: 0, excedente: 20 });
    assert.deepEqual(calcularAvance(100, 100), { porcentaje: 100, falta: 0, excedente: 0 });
    assert.deepEqual(calcularAvance(0, 100), { porcentaje: 0, falta: 100, excedente: 0 });
    assert.deepEqual(calcularAvance(-0.01, 0.32), { porcentaje: -3.13, falta: 0.33, excedente: 0 });
    assert.deepEqual(calcularAvance(0.1, 0.3), { porcentaje: 33.33, falta: 0.2, excedente: 0 });
});

test('ausencia de meta y rechazo de cero, fracciones de centavo e importes inseguros', () => {
    assert.deepEqual(calcularAvance(80, null), { porcentaje: null, falta: null, excedente: null });
    assert.equal(objetivoCentavos('100.01'), 10001);
    for (const valor of [null, false, '', 0, '0.00', -2, '0.001', NaN, Infinity, '90071992547409.91']) {
        assert.throws(() => objetivoCentavos(valor), { status: 400 });
    }
    assert.throws(() => calcularAvance(80, 0), { status: 400 });
});

test('periodos civiles independientes con fin exclusivo, bisiesto y cambio de año', () => {
    assert.deepEqual(periodoMeta('diaria', '2024-02-29'),
        { tipo: 'diaria', desde: '2024-02-29', hastaExclusivo: '2024-03-01' });
    assert.deepEqual(periodoMeta('mensual', '2024-02-29'),
        { tipo: 'mensual', desde: '2024-02-01', hastaExclusivo: '2024-03-01' });
    assert.equal(periodoMeta('mensual', '2025-12-31').hastaExclusivo, '2026-01-01');
    for (const fecha of ['2025-02-29', '2024-02-30', '2024-01-01T01:00:00Z', '', null, '9999-12-31']) {
        assert.throws(() => periodoMeta('diaria', fecha), { status: 400 });
    }
    assert.throws(() => periodoMeta('semanal', '2025-01-01'), { status: 400 });
});

test('la operación fija periodo, versión e importe y excluye datos de sesión y filtros', () => {
    const clave = 'f51a2975-b942-4fff-9910-73c1fca3db16';
    const datos = { tipo: 'mensual', fecha: '2025-03-10', objetivo: '0.01', versionEsperada: 0, clave };
    assert.deepEqual(prepararCambio(datos), {
        tipo: 'mensual', desde: '2025-03-01', hastaExclusivo: '2025-04-01',
        centavos: 1, versionEsperada: 0, clave
    });
    for (const cambio of [
        { clave: 'abc' }, { clave: null }, { versionEsperada: -1 }, { versionEsperada: '0' },
        { versionEsperada: 1.1 }, { tenantId: clave }, { usuarioId: 1 }, { canal: 'local' },
        { cajaFisicaId: 1 }, { vigenteDesde: '2025-03-01' }
    ]) {
        assert.throws(() => prepararCambio({ ...datos, ...cambio }), { status: 400 });
    }
});

test('medianoche boliviana, cierre de febrero y día cerrado dentro del mes parcial', () => {
    const antes = new Date('2024-03-01T03:59:59.999Z');
    const despues = new Date('2024-03-01T04:00:00Z');
    assert.equal(prepararConsulta({}, antes).fecha, '2024-02-29');
    assert.equal(prepararConsulta({}, despues).fecha, '2024-03-01');
    const previo = prepararConsulta({ fecha: '2024-02-28' }, antes);
    assert.equal(previo.diaria.estado, 'cerrado');
    assert.equal(previo.mensual.estado, 'en_curso');
    assert.equal(prepararConsulta({ fecha: '2024-02-29' }, despues).mensual.estado, 'cerrado');
    assert.equal(prepararConsulta({ fecha: '2024-03-01' }, antes).mensual.estado, 'futuro');
    assert.throws(() => prepararConsulta({ corte: antes }, despues), { status: 400 });
});
