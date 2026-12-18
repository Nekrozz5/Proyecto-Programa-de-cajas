const test = require('node:test');
const assert = require('node:assert/strict');
const {
    normalizarFormula, validarSinCiclos, normalizarElaboracion, planificarElaboracion
} = require('../../server/domain/intermedios');
const { planificarLineaConsumo } = require('../../server/domain/consumo');

const formula = {
    salidaId: 3, version: 1, rendimientoEsperado: 1000, unidadSalida: 'ml',
    componentes: [{ insumoId: 1, unidad: 'g', cantidad: 500 }, { insumoId: 2, unidad: 'ml', cantidad: 750 }]
};
const insumos = [
    { id: '1', nombre: 'Azúcar', unidad_medida: 'g', stock_actual: '700', costo_por_unidad: '0.018' },
    { id: '2', nombre: 'Agua', unidad_medida: 'ml', stock_actual: '750', costo_por_unidad: '0.004' },
    { id: '3', nombre: 'Jarabe', unidad_medida: 'ml', stock_actual: '0', costo_por_unidad: '0.02' }
];

test('Bs 9 + 3 para 800 ml reales, merma incluida y venta solo del jarabe', () => {
    const lote = planificarElaboracion(formula, 800, insumos);
    assert.deepEqual([lote.merma, lote.costoTotal, lote.costoUnitario, lote.cppResultante, lote.stockResultante],
        [200, 12, 0.015, 0.015, 800]);
    assert.ok(lote.disponible);
    assert.deepEqual(lote.componentes.map(c => [c.importe, c.stockResultante]), [[9, 200], [3, 0]]);
    const venta = planificarLineaConsumo({
        itemAgrupado: { cantidadTotal: 2 }, prod: { id: 4, tipo_inventario: 'receta', precio: 8 },
        recetaBase: [{ insumo_id: 3, cantidad_requerida: 50, costo_por_unidad: lote.cppResultante }]
    });
    assert.equal(venta.lineaProcesada.costoUnitario, 0.75);
    assert.deepEqual(Object.keys(venta.consumoAcumuladoInsumos), ['3']);
    assert.equal(venta.consumoAcumuladoInsumos[3].cantidadTotalRequerida, 100);
});

test('pondera Bs 4 previos con Bs 12 y conserva el signo del saldo físico en déficit', () => {
    const conSaldo = (stock_actual, real) => planificarElaboracion(formula, real,
        [insumos[0], insumos[1], { ...insumos[2], stock_actual }]);
    const lote = conSaldo('200', 800);
    assert.deepEqual([lote.costoUnitario, lote.cppResultante, lote.stockResultante], [0.015, 0.016, 1000]);
    const deficit = conSaldo('-10', 1200);
    assert.deepEqual([deficit.cppResultante, deficit.stockResultante, deficit.merma], [0.01, 1190, 0]);
});

test('conserva el valor exacto para CPP y concilia los centavos por resto e ID', () => {
    const f = { ...formula, componentes: formula.componentes.map(c => ({ ...c, cantidad: 1 })) };
    const lote = planificarElaboracion(f, 3, [{ ...insumos[0], costo_por_unidad: '0.004' }, insumos[1], insumos[2]]);
    // 0,008 / 3. El único centavo se asigna al ID menor.
    assert.equal(lote.cppResultante, 0.002667);
    assert.deepEqual([lote.costoTotal, ...lote.componentes.map(c => c.importe)], [0.01, 0.01, 0]);
    const empate = planificarElaboracion(f, 16000, [{ ...insumos[0], costo_por_unidad: '0.004' }, insumos[1], insumos[2]]);
    assert.equal(empate.costoUnitario, 0.000001);
});

test('faltantes de cada componente, saldo negativo y cambio de unidad', () => {
    const filas = [{ ...insumos[0], stock_actual: '499.9999' }, { ...insumos[1], stock_actual: '-1' }, insumos[2]];
    const vista = planificarElaboracion(formula, 800, filas);
    assert.equal(vista.disponible, false);
    assert.deepEqual(vista.componentes.map(c => c.faltante), [0.0001, 751]);
    assert.throws(() => planificarElaboracion(formula, 800, filas.slice(1)), /inactivo/);
    assert.throws(() => planificarElaboracion({ ...formula, unidadSalida: 'g' }, 800, filas), /unidad base/);
});

test('rechaza referencias propias, repetidas y ciclos indirectos, admite componentes compartidos', () => {
    assert.throws(() => normalizarFormula({ ...formula, salidaId: 1 }), /propia/);
    assert.throws(() => normalizarFormula({ ...formula, componentes: [
        formula.componentes[0], { ...formula.componentes[0], insumoId: '1' }
    ] }), /repetido/);
    const enlace = (salidaId, insumoId) => ({ salidaId, componentes: [{ insumoId }] });
    const grafo = [enlace(1, 4), enlace(2, 4)];
    assert.doesNotThrow(() => validarSinCiclos(formula, grafo));
    assert.throws(() => validarSinCiclos(formula, [...grafo, enlace(4, 3)]), /ciclo/);
});

test('rechaza cantidades fuera de escala, identidad, costos o campos inyectados y claves inválidas', () => {
    const solicitud = { salidaId: 3, version: 1, rendimientoReal: '800.00000' };
    assert.equal(normalizarElaboracion(solicitud, false).rendimientoReal, 800);
    assert.throws(() => normalizarElaboracion({ ...solicitud, clave: 'otra' }, true), /UUID/);
    assert.throws(() => normalizarFormula({ ...formula, componentes: [] }), /componente/);
    for (const valor of [0, -1, '0.00001', '', true, '3e2', null, NaN, Infinity, '900719925474.0992']) {
        assert.throws(() => normalizarFormula({ ...formula, rendimientoEsperado: valor }));
        assert.throws(() => normalizarFormula({ ...formula, componentes: [{ ...formula.componentes[0], cantidad: valor }] }));
        assert.throws(() => normalizarElaboracion({ ...solicitud, rendimientoReal: valor }, false));
    }
    for (const campo of ['usuarioId', 'tenantId', 'cpp', 'costoAdicional', 'costoTotal', 'stockActual']) {
        assert.throws(() => normalizarElaboracion({ ...solicitud, [campo]: 1 }, false), /Campos/);
        assert.throws(() => normalizarFormula({ ...formula, [campo]: 1 }), /Campos/);
    }
});
