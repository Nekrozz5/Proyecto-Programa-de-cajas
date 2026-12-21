const test = require('node:test');
const assert = require('node:assert/strict');
const {
    consultaValida, asignacionValida, versionValida, referenciaHistorica,
    accesoComparacion, permiteComparar
} = require('../../server/domain/planes');

const tenantId = '11111111-1111-4111-8111-111111111111';
const operacionId = '22222222-2222-4222-8222-222222222222';

test('planes · conservar continuidad sin interpretar textos heredados como asignaciones', () => {
    assert.equal(referenciaHistorica('standard'), 'estandar');
    assert.equal(referenciaHistorica('premium'), 'premium');
    assert.equal(referenciaHistorica('contrato-privado'), 'desconocida');
    assert.equal(referenciaHistorica('constructor'), 'desconocida');
    for (const texto of [null, undefined, '', '  ']) assert.equal(referenciaHistorica(texto), null);
    assert.deepEqual(accesoComparacion(null, true), { consultar: true, filtrar: true });
});

test('planes · tres alcances de laboratorio y continuidad fuera del ensayo', () => {
    for (const [nivel, general, filtrada] of [
        ['ninguna', false, false], ['general', true, false], ['completa', true, true]
    ]) {
        const acceso = accesoComparacion(nivel, true);
        assert.equal(permiteComparar(acceso, { canal: null }), general);
        assert.equal(permiteComparar(acceso, { cajaFisicaId: 1 }), filtrada);
        assert.equal(permiteComparar(acceso, { canal: 'local' }), filtrada);
        assert.deepEqual(accesoComparacion(nivel, false), { consultar: true, filtrar: true });
    }
});

test('planes · entrada cerrada, versión explícita y revisión entera', () => {
    assert.ok(consultaValida({ tenantId }));
    assert.equal(consultaValida({ tenantId, actor: tenantId }), false);
    const datos = { tenantId, codigo: 'basico', version: 1, revisionEsperada: 0, operacionId };
    assert.ok(asignacionValida(datos));
    for (const cambio of [{ codigo: 'standard' }, { codigo: ['basico'] }, { version: 0 }, { version: '1' },
        { revisionEsperada: -1 }, { revisionEsperada: 2147483647 }, { operacionId: null },
        { tenantId: 'ajeno' }, { simulacion: true }, { permisos: ['planes.asignar'] }]) {
        assert.equal(asignacionValida({ ...datos, ...cambio }), false);
    }
});

test('planes · tarifa opcional en unidades menores y fecha UTC canónica', () => {
    const datos = { codigo: 'premium', versionEsperada: 1, comparacion: 'general', operacionId,
        precioMenor: 1250, moneda: 'BOB', efectivaDesde: '2024-02-29T00:00:00.000Z' };
    assert.ok(versionValida(datos));
    assert.ok(versionValida({ ...datos, precioMenor: null, moneda: null }));
    for (const cambio of [{ precioMenor: null }, { moneda: null }, { moneda: 'bs' }, { precioMenor: 0.01 },
        { precioMenor: -1 }, { precioMenor: Number.MAX_SAFE_INTEGER + 1 }, { precioMenor: '0' },
        { efectivaDesde: '2025-02-29T00:00:00.000Z' }, { efectivaDesde: '2024-02-29' },
        { versionEsperada: 0 }, { comparacion: 'total' }, { aprobada: true }]) {
        assert.equal(versionValida({ ...datos, ...cambio }), false);
    }
});
