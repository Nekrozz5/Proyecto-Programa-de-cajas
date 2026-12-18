const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calcularEscenario, crearEscenario, sustituirIngrediente } = require('../../app/admin/_lib/simulador.js');
const { calcularCostoProducto } = require('../../app/admin/_components/calcularCostoProducto.js');
const { planificarLineaConsumo } = require('../../server/domain/consumo');

const insumos = [
    { id: 1, nombre: 'Harina', unidad_medida: 'gramos', costo_por_unidad: '0.048000' },
    { id: 2, nombre: 'Alternativa', unidad_medida: 'gramos', costo_por_unidad: '0.060000' },
    { id: 3, nombre: 'Sin costo', unidad_medida: 'gramos', costo_por_unidad: null },
    { id: 4, nombre: 'Agua', unidad_medida: 'mililitros', costo_por_unidad: '0.000000' }
];
const producto = {
    id: 10, nombre: 'Porción', tipo_inventario: 'receta', precio: '10.00',
    receta: [{ insumo_id: 1, cantidad_requerida: '125.0000' }]
};

test('simula costo, margen y recargo de una receta sin mutar el catálogo', () => {
    const antes = JSON.stringify({ producto, insumos });
    const base = crearEscenario(producto, insumos);
    const resultado = calcularEscenario(base);
    assert.deepEqual([resultado.costoUnitario, resultado.costoVenta, resultado.ganancia, resultado.margen], [6, 6, 4, 40]);
    assert.equal(resultado.recargo.toFixed(2), '66.67');
    const costoNuevo = { ...base.ingredientes[0], costo: '0.060000' };
    assert.equal(calcularEscenario({ ...base, ingredientes: [costoNuevo] }).margen, 25);
    const sustituto = sustituirIngrediente(base.ingredientes[0], insumos[1]);
    const alternativa = calcularEscenario({ ...base, ingredientes: [sustituto] });
    assert.deepEqual([alternativa.costoUnitario, alternativa.ganancia, alternativa.margen], [7.5, 2.5, 25]);
    assert.equal(alternativa.recargo.toFixed(2), '33.33');
    assert.equal(calcularEscenario(base).margen, 40);
    assert.equal(JSON.stringify({ producto, insumos }), antes);
});

test('la vista previa de catálogo conserva cálculo y tolerancia a filas incompletas', () => {
    const costo = calcularCostoProducto({
        tipo: 'receta', insumos,
        filasReceta: [{ insumoId: '', cantidad: '' }, { insumoId: 1, cantidad: 0.125, unidadReceta: 'kilos' }],
        convertirMedida: cantidad => cantidad * 1000
    });
    assert.equal(costo, 6);
});

test('conserva precisión por ingrediente y coincide con el costo congelado del servidor', () => {
    const receta = {
        ...producto,
        receta: [
            { insumo_id: 1, cantidad_requerida: '0.0001' },
            { insumo_id: 2, cantidad_requerida: '0.0001' }
        ]
    };
    const materiales = insumos.slice(0, 2).map(i => ({ ...i, costo_por_unidad: '0.400000' }));
    const base = crearEscenario(receta, materiales);
    const costo = calcularEscenario(base);
    const venta = planificarLineaConsumo({
        itemAgrupado: { cantidadTotal: 1 },
        prod: receta,
        recetaBase: receta.receta.map(r => ({ ...r, costo_por_unidad: '0.400000' }))
    });
    // Dos aportes de 0,00004 suman 0,00008 y redondean a 0,0001.
    assert.equal(costo.costoUnitario, 0.0001);
    assert.equal(costo.costoUnitario, venta.lineaProcesada.costoUnitario);
    assert.equal(costo.costoVenta, 0);
    assert.equal(costo.recargo, null);
    const tanda = crearEscenario(producto, insumos);
    assert.equal(calcularEscenario({ ...tanda, rendimiento: '2.5000' }).costoUnitario, 2.4);
    assert.equal(calcularEscenario({ ...tanda, rendimiento: '7' }).costoUnitario, 0.8571);
    const medioCentavo = { ...tanda, ingredientes: [{ ...tanda.ingredientes[0], cantidad: '1', costo: '0.004950' }] };
    assert.equal(calcularEscenario(medioCentavo).costoUnitario, 0.005);
    assert.equal(calcularEscenario(medioCentavo).costoVenta, 0.01);
});

test('distingue precio cero, costo ausente y costo cero; rechaza y recupera entradas inválidas', () => {
    const base = crearEscenario(producto, insumos);
    const gratis = calcularEscenario({ ...base, precio: '0' });
    assert.deepEqual([gratis.ganancia, gratis.margen, gratis.recargo], [-6, null, -100]);
    const faltante = sustituirIngrediente(base.ingredientes[0], insumos[2]);
    assert.match(calcularEscenario({ ...base, ingredientes: [faltante] }).error, /Falta costo/);
    const agua = sustituirIngrediente(base.ingredientes[0], insumos[3]);
    assert.equal(agua.cantidad, '');
    const sinCosto = calcularEscenario({ ...base, ingredientes: [{ ...agua, cantidad: '125' }] });
    assert.deepEqual([sinCosto.costoUnitario, sinCosto.margen, sinCosto.recargo, sinCosto.costosCero], [0, 100, null, ['Agua']]);
    for (const rendimiento of ['0', '', '-1', '1.00001']) {
        assert.match(calcularEscenario({ ...base, rendimiento }).error, /rendimiento/i);
    }
    for (const precio of ['', '-1', '10.001']) {
        assert.match(calcularEscenario({ ...base, precio }).error, /precio/i);
    }
    for (const cantidad of ['0', '', '0.00001']) {
        assert.match(calcularEscenario({ ...base, ingredientes: [{ ...base.ingredientes[0], cantidad }] }).error, /cantidad/i);
    }
    assert.match(calcularEscenario({ ...base, ingredientes: [{ ...base.ingredientes[0], costo: '0.0000001' }] }).error, /costo/i);
    assert.match(calcularEscenario({ ...base, ingredientes: [base.ingredientes[0], base.ingredientes[0]] }).error, /duplicados/);
    assert.match(calcularEscenario(crearEscenario(producto, [])).error, /Falta el insumo/);
    assert.match(calcularEscenario({ ...base, ingredientes: [] }).error, /no tiene ingredientes/);
    assert.equal(calcularEscenario({ ...base, ingredientes: [{ ...faltante, costo: '0.060000' }] }).margen, 25);
});
