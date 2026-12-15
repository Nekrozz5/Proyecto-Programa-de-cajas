const test = require('node:test');
const assert = require('node:assert/strict');
const { agruparItemsVenta, planificarLineaConsumo } = require('../../server/domain/consumo');

const productoReceta = { id: 10, nombre: 'Receta', tipo_inventario: 'receta', precio: 10, costo: 2, limite_maximo_activo: 0 };
const recetaBase = [{ insumo_id: 1, cantidad_requerida: 1, nombre: 'Base', unidad_medida: 'unidades', costo_por_unidad: 2 }];
const extra = { id: 21, nombre: 'Extra', precio_adicional: 1, insumo_id: 2, cantidad_insumo: 2, insumo_costo: 3, insumo_nombre: 'Extra', insumo_unidad: 'unidades', insumo_reemplazado_id: null };
const reemplazo = { id: 22, nombre: 'Reemplazo', precio_adicional: 0, insumo_id: 3, cantidad_insumo: 1, insumo_costo: 5, insumo_nombre: 'Sustituto', insumo_unidad: 'unidades', insumo_reemplazado_id: 1, insumo_reemplazado_costo: 2 };
const presentacion = { id: 23, nombre: 'Presentación', precio_adicional: 0, insumo_id: null, cantidad_insumo: 0, insumo_reemplazado_id: null };
const linea = (cantidadTotal, opcionesModificadores = [], acumulado = {}) => planificarLineaConsumo({
    itemAgrupado: { productoId: 10, modificadoresIds: opcionesModificadores.map((o) => o.id), cantidadTotal },
    prod: productoReceta, recetaBase, opcionesModificadores
}, acumulado);

test('a) receta simple calcula cantidades 1 y 3', () => {
    for (const cantidad of [1, 3]) {
        const plan = linea(cantidad);
        assert.deepEqual([plan.lineaProcesada.precioUnitario, plan.lineaProcesada.costoUnitario, plan.lineaProcesada.subtotal], [10, 2, cantidad * 10]);
        assert.equal(plan.consumoAcumuladoInsumos[1].cantidadTotalRequerida, cantidad);
    }
});

test('b) extra suma insumo y costo', () => {
    const plan = linea(1, [extra]);
    assert.deepEqual([plan.lineaProcesada.precioUnitario, plan.lineaProcesada.costoUnitario, plan.lineaProcesada.textoModificadores], [11, 8, 'Extra (+Bs 1.00)']);
    assert.deepEqual([plan.consumoAcumuladoInsumos[1].cantidadTotalRequerida, plan.consumoAcumuladoInsumos[2].cantidadTotalRequerida], [1, 2]);
    assert.equal(plan.lineaProcesada.modificadoresDetalle[0].costoAdicional, 6);
});

test('c) reemplazo retira base y agrega sustituto', () => {
    const plan = linea(1, [reemplazo]);
    assert.equal(plan.lineaProcesada.costoUnitario, 5);
    assert.deepEqual(Object.keys(plan.consumoAcumuladoInsumos), ['3']);
    assert.equal(plan.consumoAcumuladoInsumos[3].cantidadTotalRequerida, 1);
    assert.equal(plan.lineaProcesada.modificadoresDetalle[0].costoAdicional, 3);
});

test('d) líneas con distintos modificadores acumulan la misma base sin mutar el plan previo', () => {
    const agrupadas = agruparItemsVenta([
        { productoId: 10, cantidad: 1, modificadores: [21] },
        { productoId: 10, cantidad: 1, modificadores: [23] }
    ]);
    assert.equal(agrupadas.size, 2);
    const primera = linea(1, [extra]);
    const segunda = linea(1, [presentacion], primera);
    assert.equal(primera.consumoAcumuladoInsumos[1].cantidadTotalRequerida, 1);
    assert.equal(segunda.consumoAcumuladoInsumos[1].cantidadTotalRequerida, 2);
    assert.equal(segunda.consumoAcumuladoInsumos[2].cantidadTotalRequerida, 2);
});

test('e) combo combina reventa 1:1 y receta del componente', () => {
    const plan = planificarLineaConsumo({
        itemAgrupado: { productoId: 20, modificadoresIds: [], cantidadTotal: 2 },
        prod: { id: 20, nombre: 'Combo', tipo_inventario: 'combo', precio: 20, costo: 6, limite_maximo_activo: 0 },
        componentesCombo: [
            { componente_producto_id: 30, componente_nombre: 'Reventa', componente_tipo: 'receta', componente_costo: 4, cantidad: 1 },
            { componente_producto_id: 10, componente_nombre: 'Receta', componente_tipo: 'receta', componente_costo: 2, cantidad: 1 }
        ],
        recetasComponentes: new Map([[10, recetaBase], [30, [
            { insumo_id: 4, cantidad_requerida: 1, nombre: 'Reventa', unidad_medida: 'unidades', costo_por_unidad: 4 }
        ]]])
    });
    assert.equal(plan.lineaProcesada.costoUnitario, 6);
    assert.deepEqual(plan.lineaProcesada.componentesDetalleCombo.map((c) => [c.componenteProductoId, c.cantidadTotal]), [[30, 2], [10, 2]]);
    assert.equal(plan.consumoAcumuladoInsumos[4].cantidadTotalRequerida, 2);
    assert.equal(plan.consumoAcumuladoInsumos[1].cantidadTotalRequerida, 2);
});

test('f) un tipo de inventario no admitido se rechaza en línea y combo', () => {
    assert.throws(() => planificarLineaConsumo({
        itemAgrupado: { cantidadTotal: 1 }, prod: { id: 31, tipo_inventario: 'directo' }
    }), /Tipo de inventario no admitido: directo/);
    assert.throws(() => planificarLineaConsumo({
        itemAgrupado: { cantidadTotal: 1 },
        prod: { id: 20, tipo_inventario: 'combo', precio: 10, costo: 0 },
        componentesCombo: [{ componente_producto_id: 31, componente_nombre: 'Artículo', componente_tipo: 'directo', cantidad: 1 }]
    }), /Tipo de inventario no admitido para el componente/);
});
