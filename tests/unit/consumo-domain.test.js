const test = require('node:test');
const assert = require('node:assert/strict');
const { agruparItemsVenta, planificarLineaConsumo, finalizarConsumos } = require('../../server/domain/consumo');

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

test('100 g a Bs 0,007500 y porciones subcentavo conservan el costo sin afectar el cobro', () => {
    for (const [cantidadTotal, gramos, cpp, costo, subtotal] of [
        [1, 100, '0.007500', 0.75, 10], [10, 1, 0.004, 0.004, 100], [3, 1, 0.0075, 0.0075, 30]
    ]) {
        const plan = planificarLineaConsumo({
            itemAgrupado: { cantidadTotal }, prod: productoReceta,
            recetaBase: [{ ...recetaBase[0], cantidad_requerida: gramos, costo_por_unidad: cpp }]
        });
        assert.equal(plan.lineaProcesada.costoUnitario, costo);
        assert.equal(plan.lineaProcesada.subtotal, subtotal);
        assert.equal(plan.consumoAcumuladoInsumos[1].cantidadTotalRequerida, cantidadTotal * gramos);
    }
    assert.throws(() => agruparItemsVenta([{ productoId: 1, cantidad: '1.00001' }]), /4 decimales/);
});

test('el delta negativo y la receta se redondean por separado al sustituir y agregar', () => {
    const plan = linea(2, [
        { ...reemplazo, cantidad_insumo: 0, insumo_costo: 1.99995, precio_adicional: 0.1 },
        { ...extra, cantidad_insumo: 0.0001, insumo_costo: 0.6, precio_adicional: 0.2 }
    ]);
    const { modificadoresDetalle, precioUnitario, subtotal, costoUnitario } = plan.lineaProcesada;
    assert.deepEqual(modificadoresDetalle.map((m) => m.costoAdicional), [-0.0001, 0.0001]);
    assert.deepEqual([precioUnitario, subtotal, costoUnitario], [10.3, 20.6, 2]);
    assert.deepEqual(Object.keys(plan.consumoAcumuladoInsumos), ['2', '3']);
    assert.equal(plan.consumoAcumuladoInsumos[2].cantidadTotalRequerida, 0.0002);
    assert.equal(plan.consumoAcumuladoInsumos[3].cantidadTotalRequerida, 2);
});

test('el combo suma las recetas sin multiplicar el costo redondeado del componente', () => {
    const plan = planificarLineaConsumo({
        itemAgrupado: { cantidadTotal: 2 }, prod: { ...productoReceta, tipo_inventario: 'combo' },
        componentesCombo: [{ componente_producto_id: 11, componente_tipo: 'receta', componente_costo: 0.0001, cantidad: 3 }],
        recetasComponentes: new Map([[11, [1, 2].map((insumo_id) => ({
            insumo_id, cantidad_requerida: 1, costo_por_unidad: 0.00004
        }))]])
    });
    // Dos ingredientes de 0,00004 y tres porciones dan 0,00024 por combo.
    assert.equal(plan.lineaProcesada.componentesDetalleCombo[0].costoUnitario, 0.0001);
    assert.equal(plan.lineaProcesada.costoUnitario, 0.0002);
    assert.equal(plan.consumoAcumuladoInsumos[1].cantidadTotalRequerida, 6);
});

test('dos aportes de 0,00003 se acumulan antes de validar el movimiento físico', () => {
    const datos = {
        itemAgrupado: { cantidadTotal: 0.3 }, prod: productoReceta,
        recetaBase: [{ ...recetaBase[0], cantidad_requerida: 0.0001 }]
    };
    const primero = planificarLineaConsumo(datos, { diferirRedondeo: true });
    const segundo = planificarLineaConsumo({ ...datos, opcionesModificadores: [presentacion] },
        { ...primero, diferirRedondeo: true });
    assert.throws(() => finalizarConsumos(primero.consumoAcumuladoInsumos), /queda en cero/);
    assert.equal(finalizarConsumos(segundo.consumoAcumuladoInsumos)[1].cantidadTotalRequerida, 0.0001);
});
