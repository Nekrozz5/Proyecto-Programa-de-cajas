const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { cambioValido, fechaLaPaz, permiteAperturaYComparacion, vigencia } = require('../../server/domain/suscripciones');
const { finPrueba, situacionPrueba } = require('../../server/domain/prueba');

const datos = { csrf: 'prueba', tenantId: randomUUID(), operacionId: randomUUID(), revisionEsperada: 0 };
const prueba = { inicio: '2024-02-28', fin: '2024-03-01', duracionDias: 2 };

test('16.05 · solicitudes cerradas y sin fechas, pagos o privilegios del cliente', () => {
    const conceder = { ...datos, tipo: 'conceder_prueba', duracionDias: 1 };
    const convertir = { ...datos, tipo: 'convertir_prueba', pruebaId: randomUUID(), revisionPlan: 2 };
    for (const solicitud of [conceder, convertir]) {
        assert.equal(cambioValido(solicitud), true);
        for (const extra of [{ efectivaDesde: '2024-02-28' }, { pago: 0 }, { permiso: true },
            { revisionEsperada: 1 }, { tenantId: 'otro' }, { operacionId: null }]) {
            assert.equal(cambioValido({ ...solicitud, ...extra }), false);
        }
    }
    assert.equal(cambioValido({ ...convertir, pruebaId: 'otra' }), false);
    assert.equal(cambioValido({ ...conceder, duracionDias: 365 }), true);
    for (const duracionDias of [0, -1, 1.5, '1', null, 366]) {
        assert.equal(cambioValido({ ...conceder, duracionDias }), false);
    }
    for (const revisionPlan of [0, -1, 1.1, '2', 2147483648]) {
        assert.equal(cambioValido({ ...convertir, revisionPlan }), false);
    }
    assert.equal(cambioValido({ ...datos, tipo: 'expirar_prueba' }), false);
});

test('16.05 · días civiles, bisiesto y corte exclusivo sin gracia en La Paz', () => {
    assert.equal(finPrueba('2024-02-28', 2), '2024-03-01');
    assert.equal(finPrueba('2026-12-31', 1), '2027-01-01');
    for (const [instante, estado, restantes, proximo] of [
        ['2024-02-29T03:59:59.999Z', 'prueba', 2, '2024-03-01'],
        ['2024-03-01T03:59:59.999Z', 'prueba', 1, '2024-03-01'],
        ['2024-03-01T04:00:00.000Z', 'vencida', 0, null],
        ['2024-03-02T04:00:00.000Z', 'vencida', 0, null]
    ]) {
        const hoy = fechaLaPaz(Date.parse(instante));
        const actual = vigencia([], hoy, prueba);
        assert.equal(actual.estado, estado);
        assert.equal(actual.venceEl, '2024-03-01');
        assert.equal(actual.finGracia, null);
        assert.equal(actual.proximaFecha, proximo);
        assert.equal(actual.proximoVencimiento, proximo);
        assert.equal(situacionPrueba(prueba, hoy).diasRestantes, restantes);
        assert.equal(permiteAperturaYComparacion(estado), restantes > 0);
    }
});

test('16.05 · el plan prevalece sobre el corte original y mantiene su propia gracia', () => {
    const alta = { revision: 1, tipo: 'alta', efectivaDesde: '2024-02-29', venceEl: '2024-03-29', diaAncla: 29 };
    const convertida = { ...prueba, conversion: { efectivaDesde: '2024-02-29' } };
    assert.equal(situacionPrueba(convertida, '2024-02-29').diasRestantes, 0);
    for (const hoy of ['2024-02-29', '2024-03-01', '2024-03-29', '2024-04-01']) {
        assert.deepEqual(vigencia([alta], hoy, convertida), vigencia([alta], hoy));
    }
});
