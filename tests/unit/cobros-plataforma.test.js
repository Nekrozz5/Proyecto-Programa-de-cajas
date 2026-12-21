const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { bolivianosACentavos } = require('../../lib/dinero');
const { consultaValida, resumenValido, movimientoValido, conciliarMes } = require('../../server/domain/cobros-plataforma');

const tenantId = randomUUID();
const periodo = '2024-02';
const csrf = 'simulado';
const pacto = {
    tenantId, periodo, csrf, operacionId: randomUUID(), tipo: 'compromiso', moneda: 'BOB',
    importeMenor: bolivianosACentavos('100.00'), fechaEfectiva: '2024-01-30', referencia: 'PAC-1', motivo: 'acuerdo'
};
const pago = {
    ...pacto, tipo: 'pago', operacionId: randomUUID(), origenId: pacto.operacionId,
    importeMenor: 4000, fechaEfectiva: '2024-02-29', referencia: 'REC-1', motivo: 'recepcion_confirmada'
};
const segundo = { ...pago, operacionId: randomUUID(), fechaEfectiva: '2024-03-01', importeMenor: 6000, referencia: 'REC-2' };
const rectificacion = {
    ...pago, tipo: 'reversion', operacionId: randomUUID(), origenId: pago.operacionId,
    fechaEfectiva: '2024-04-01', referencia: 'REV-1', motivo: 'imputacion_erronea'
};

test('cobros · solo identificadores, fechas civiles, referencias internas y motivos admitidos', () => {
    for (const datos of [pacto, pago, segundo, rectificacion]) assert.equal(movimientoValido(datos), true);
    for (const cambio of [
        { tenantId: 1 }, { operacionId: 'abc' }, { origenId: pago.operacionId }, { origenId: null },
        { periodo: '2024-00' }, { periodo: '2024-2' }, { fechaEfectiva: '2023-02-29' },
        { fechaEfectiva: '2024-03-01T00:00Z' }, { fechaEfectiva: '2024-02-32' },
        { moneda: 'BOB ' }, { referencia: '1234567890123456' }, { referencia: 'correo@ejemplo.test' },
        { motivo: 'texto libre' }, { tipo: 'renovar' }, { tipo: 'reversion' }, { actor: randomUUID() },
        { cuenta: 'campo no permitido' }
    ]) assert.equal(movimientoValido({ ...pago, ...cambio }), false);
    assert.equal(movimientoValido({ ...pacto, origenId: null }), false);
    assert.equal(consultaValida({ csrf, periodo, tenantId }), true);
    assert.equal(consultaValida({ csrf, periodo, tenantId, actor: tenantId }), false);
    assert.equal(resumenValido({ csrf, mes: periodo }), true);
    assert.equal(resumenValido({ csrf, mes: '2025-13' }), false);
    for (const validar of [movimientoValido, consultaValida, resumenValido]) {
        for (const invalido of [null, undefined, [], {}, 0]) assert.equal(validar(invalido), false);
    }
});

test('cobros · unidades menores positivas exactas y suma superior al entero seguro', () => {
    for (const importeMenor of [0, -1, 0.01, Infinity, NaN, '100', Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal(movimientoValido({ ...pacto, importeMenor }), false);
    }
    const maximo = { ...pacto, importeMenor: Number.MAX_SAFE_INTEGER };
    assert.equal(movimientoValido(maximo), true);
    const otro = { ...pacto, tenantId: randomUUID(), operacionId: randomUUID(), importeMenor: 2 };
    const resumen = conciliarMes(periodo, [maximo, otro]);
    assert.deepEqual(resumen.porMoneda, [{ moneda: 'BOB', esperadoMenor: '9007199254740993', recibidoNetoMenor: '0' }]);
    assert.deepEqual(resumen.saldos.map(fila => fila.saldoMenor), ['9007199254740991', '2']);
});

test('cobros · diferencia el periodo de la fecha de caja y mantiene cada moneda separada', () => {
    const otro = { ...pacto, tenantId: randomUUID(), operacionId: randomUUID(), moneda: 'USD', importeMenor: 2501 };
    const historial = [pacto, pago, segundo, rectificacion, otro];
    assert.deepEqual(conciliarMes('2024-01', historial), { mes: '2024-01', porMoneda: [], saldos: [] });
    assert.equal(conciliarMes(periodo, [pacto, pago]).saldos[0].saldoMenor, '6000');
    assert.equal(conciliarMes(periodo, [pacto, pago, segundo]).saldos[0].saldoMenor, '0');
    assert.deepEqual(conciliarMes(periodo, historial), {
        mes: periodo,
        porMoneda: [
            { moneda: 'BOB', esperadoMenor: '10000', recibidoNetoMenor: '4000' },
            { moneda: 'USD', esperadoMenor: '2501', recibidoNetoMenor: '0' }
        ],
        saldos: [
            { tenantId, periodo, moneda: 'BOB', esperadoMenor: '10000', abonadoNetoMenor: '6000', saldoMenor: '4000' },
            { tenantId: otro.tenantId, periodo, moneda: 'USD', esperadoMenor: '2501', abonadoNetoMenor: '0', saldoMenor: '2501' }
        ]
    });
    for (const [mes, recibidoNetoMenor] of [['2024-03', '6000'], ['2024-04', '-4000']]) {
        assert.deepEqual(conciliarMes(mes, historial), {
            mes, porMoneda: [{ moneda: 'BOB', esperadoMenor: '0', recibidoNetoMenor }], saldos: []
        });
    }
});
