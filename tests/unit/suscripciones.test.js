const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
    fechaLaPaz, cambioValido, transicion, vigencia, permiteAperturaYComparacion
} = require('../../server/domain/suscripciones');

const alta = {
    tipo: 'alta', revision: 1, efectivaDesde: '2024-01-31', venceEl: '2024-02-29', diaAncla: 31
};

test('cortes de La Paz sin depender de la zona del proceso ni de tareas programadas', () => {
    for (const [instante, fecha, estado, proxima] of [
        ['2024-01-31T03:59Z', '2024-01-30', 'programada', '2024-01-31'],
        ['2024-01-31T04:00Z', '2024-01-31', 'vigente', '2024-02-29'],
        ['2024-02-29T03:59Z', '2024-02-28', 'vigente', '2024-02-29'],
        ['2024-02-29T04:00Z', '2024-02-29', 'gracia', '2024-03-03'],
        ['2024-02-29T04:01Z', '2024-02-29', 'gracia', '2024-03-03'],
        ['2024-03-03T03:59Z', '2024-03-02', 'gracia', '2024-03-03'],
        ['2024-03-03T04:00Z', '2024-03-03', 'vencida', null],
        ['2024-03-03T04:01Z', '2024-03-03', 'vencida', null]
    ]) {
        const hoy = fechaLaPaz(Date.parse(instante));
        assert.equal(hoy, fecha);
        const actual = vigencia([alta], hoy);
        assert.equal(actual.estado, estado);
        assert.equal(actual.proximaFecha, proxima);
    }
});

test('un mes civil conserva el día original en febrero, en gracia y al cambiar de año', () => {
    const activar = efectivaDesde => transicion(null, { tipo: 'alta', efectivaDesde }, '2023-01-01');
    assert.deepEqual(activar('2023-01-31'), { diaAncla: 31, venceEl: '2023-02-28' });
    assert.deepEqual(activar('2024-01-31'), { diaAncla: 31, venceEl: '2024-02-29' });
    assert.deepEqual(activar('2026-12-30'), { diaAncla: 30, venceEl: '2027-01-30' });
    const renovar = efectivaDesde => transicion(alta, { tipo: 'renovar', efectivaDesde }, '2024-02-01');
    assert.deepEqual(renovar('2024-02-05'), { diaAncla: 31, venceEl: '2024-03-31' });
    assert.deepEqual(renovar('2024-03-02'), { diaAncla: 31, venceEl: '2024-03-31' });
    assert.equal(renovar('2024-03-03'), null);
    assert.deepEqual(transicion(alta, { tipo: 'reactivar', efectivaDesde: '2024-03-05' }, '2024-03-05'),
        { diaAncla: 5, venceEl: '2024-04-05' });
});

test('cancelar y reactivar a futuro preserva el periodo anterior y el siguiente corte real', () => {
    const baja = { tipo: 'cancelar', efectivaDesde: '2024-02-20', revision: 2, venceEl: null, diaAncla: null };
    const vuelta = { tipo: 'reactivar', efectivaDesde: '2024-03-10', revision: 3, venceEl: '2024-04-10', diaAncla: 10 };
    assert.deepEqual(transicion(alta, baja, '2024-02-01'), { venceEl: null, diaAncla: null });
    assert.deepEqual(transicion(baja, vuelta, '2024-02-01'), { venceEl: '2024-04-10', diaAncla: 10 });
    const eventos = [alta, baja, vuelta];
    const hoy = vigencia(eventos, '2024-02-19');
    assert.equal(hoy.estado, 'vigente');
    assert.equal(hoy.revisionEfectiva, 1);
    assert.equal(hoy.revision, 3);
    assert.equal(hoy.proximaFecha, '2024-02-20');
    assert.equal(hoy.proximoVencimiento, '2024-04-10');
    assert.equal(vigencia([alta, baja], '2024-02-19').proximoVencimiento, null);
    assert.equal(vigencia(eventos, '2024-02-20').estado, 'cancelada');
    assert.equal(vigencia(eventos, '2024-02-20').proximaFecha, '2024-03-10');
    assert.equal(vigencia(eventos, '2024-03-10').estado, 'vigente');
    assert.equal(transicion(baja, { ...vuelta, efectivaDesde: '2024-02-18' }, '2024-02-01'), null);
    assert.equal(transicion(alta, baja, '2024-02-21'), null);
    assert.equal(transicion(alta, { ...vuelta, efectivaDesde: '2024-02-15' }, '2024-02-01'), null);
    assert.equal(transicion(baja, { ...vuelta, tipo: 'renovar' }, '2024-02-01'), null);
});

test('16.04 · el aviso distingue el próximo corte, los cambios programados y la causa del vencimiento', async () => {
    const { aviso, siguiente } = await import('../../app/plataforma/_lib/suscripciones.js');
    const baja = { tipo: 'cancelar', revision: 2, efectivaDesde: '2024-02-29', venceEl: null };
    const vuelta = { tipo: 'reactivar', revision: 3, efectivaDesde: '2024-03-10', venceEl: '2024-04-10' };
    const eventos = [alta, baja, vuelta];
    assert.equal(siguiente(vigencia(eventos, '2024-02-28')), 'Cancelación el 29/02/2024');
    const cancelada = vigencia(eventos, '2024-02-29');
    assert.equal(aviso(cancelada), 'Se registró una cancelación.');
    assert.equal(siguiente(cancelada), 'Reactivación el 10/03/2024');
    assert.equal(siguiente(vigencia([alta], '2024-02-29')), 'Fin de gracia el 03/03/2024');
    const vencida = vigencia([alta], '2024-03-03');
    assert.match(aviso(vencida), /terminó el 03\/03\/2024/);
    assert.equal(siguiente(vencida), 'Sin cambios previstos');
});

test('solo la transición heredada, la vigencia y la gracia mantienen las dos capacidades', () => {
    assert.equal(vigencia([], '2026-01-01').estado, 'sin_registro');
    for (const estado of ['sin_registro', 'vigente', 'gracia']) assert.equal(permiteAperturaYComparacion(estado), true);
    for (const estado of ['vencida', 'cancelada', 'programada', null, 'desconocida']) {
        assert.equal(permiteAperturaYComparacion(estado), false);
    }
});

test('entrada cerrada sin importes, privilegios, reloj del cliente ni fechas ambiguas', () => {
    const datos = {
        csrf: 'prueba', tenantId: randomUUID(), operacionId: randomUUID(),
        tipo: 'alta', revisionEsperada: 0, efectivaDesde: '2024-02-29'
    };
    assert.equal(cambioValido(datos), true);
    for (const efectivaDesde of ['2023-02-29', '2024-02-30', '2025-04-31', '2024-01-01T00:00Z', '2024-12-31 ', null]) {
        assert.equal(cambioValido({ ...datos, efectivaDesde }), false);
    }
    for (const invalido of [{ monto: 1 }, { estado: 'activo' }, { hoy: '2024-01-01' }, { revisionEsperada: -1 },
        { revisionEsperada: '0' }, { tenantId: [datos.tenantId] }, { tipo: 'cobrar' }, { operacionId: 'x' }]) {
        assert.equal(cambioValido({ ...datos, ...invalido }), false);
    }
});
