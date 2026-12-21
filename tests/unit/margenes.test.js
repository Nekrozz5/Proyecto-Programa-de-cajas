const test = require('node:test');
const assert = require('node:assert/strict');
const { prepararMargenes, resumirMargenes } = require('../../server/domain/margenes');

const orden = { campo: 'margen', direccion: 'desc' };
const periodo = { desde: '2024-02-29', hastaExclusivo: '2024-03-01' };
const linea = (id, nombre, categoria, ingreso_neto, costo_total, activo = 1) => ({
    producto_id: id, producto_nombre: nombre, producto_categoria: categoria, activo,
    tipo_inventario: 'unitario', hora: 0, cantidad: 1, ingreso_neto, costo_total
});
const grupo = (...lineas) => ({ grupo: lineas, reparto: lineas });

test('rentabilidad reutiliza límites civiles y valida filtros, dimensión y orden', () => {
    const resultado = prepararMargenes({ periodo, dimension: 'hora', orden, cajaFisicaId: 2, canal: 'local' });
    assert.deepEqual(resultado.periodo, { ...periodo, dias: 1, incompleto: false });
    assert.deepEqual(resultado.filtros, { cajaFisicaId: 2, canal: 'local' });
    assert.equal(prepararMargenes({ periodo: { desde: '9999-01-01', hastaExclusivo: '9999-01-02' } }).periodo.incompleto, true);
    for (const entrada of [undefined, { periodo: { desde: '2024-02-30', hastaExclusivo: '2024-03-01' } },
        { periodo: { desde: '2024-03-01', hastaExclusivo: '2024-03-01' } },
        { periodo, dimension: 'turno' }, { periodo, orden: { campo: 'margen', direccion: 'DROP' } },
        { periodo, orden: null }, { periodo, cajaFisicaId: '2' }, { periodo, canal: 'otro' }]) {
        assert.throws(() => prepararMargenes(entrada), { status: 400 });
    }
});

test('margen ponderado, categorías ausentes, inactivos y orden estable', () => {
    const a = linea(1, 'A', 'Bebidas', 10, 5);
    const b = linea(2, 'B', '  ', 90, 81, 0);
    for (const dimension of ['hora', 'producto', 'categoria']) {
        const resultado = resumirMargenes([grupo(a), grupo(b)], dimension, orden);
        assert.deepEqual(resultado.totales, { unidadesNetas: 2, ventasNetas: 100, cmv: 86, ganancia: 14, margen: 14 });
        assert.equal(resultado.sinDesglose.tickets, 0);
    }
    const resultado = resumirMargenes([grupo(b), grupo(a)], 'producto', orden);
    assert.deepEqual(resultado.filas.map(f => [f.clave, f.categoria, f.activo, f.margen]),
        [[1, 'Bebidas', true, 50], [2, null, false, 10]]);
    const categorias = resumirMargenes([grupo(b), grupo(a)], 'categoria', orden);
    assert.deepEqual(categorias.filas.map(f => [f.clave, f.nombre]), [['Bebidas', 'Bebidas'], [null, 'Sin categoría']]);
    const mismaCategoria = resumirMargenes([grupo(a, { ...b, producto_categoria: 'Bebidas' })], 'categoria', orden);
    assert.deepEqual(mismaCategoria.filas, [{ clave: 'Bebidas', nombre: 'Bebidas', unidadesNetas: 2,
        ventasNetas: 100, cmv: 86, ganancia: 14, margen: 14 }]);
    assert.deepEqual(resumirMargenes([grupo(a, b)], 'hora', orden).filas, [{ clave: '00:00', nombre: '00:00',
        unidadesNetas: 2, ventasNetas: 100, cmv: 86, ganancia: 14, margen: 14 }]);
});

test('devolución sin reposición, ingresos cero, y cabecera con detalle inconsistente', () => {
    const a = linea(1, 'A', 'Bebidas', 10, 5);
    const reverso = { ...a, ingreso_neto: -10, costo_total: 0, cantidad: -1 };
    const b = linea(2, 'B', null, 0, 0);
    const c = linea(3, 'C', null, 5, 2);
    const inconsistente = { grupo: [{ ...c, monto_neto_mov: '6.00' }], reparto: [] };
    const resultado = resumirMargenes([grupo(a, reverso, b, c), inconsistente], 'producto', orden);
    assert.deepEqual(resultado.filas.map(f => [f.clave, f.ventasNetas, f.cmv, f.ganancia, f.margen]),
        [[3, 5, 2, 3, 60], [1, 0, 5, -5, null], [2, 0, 0, 0, null]]);
    assert.deepEqual(resultado.sinDesglose, { tickets: 1, unidadesNetas: 0, ventasNetas: 6, cmv: 2, ganancia: 4, margen: 66.67 });
    assert.deepEqual(resultado.totales, { unidadesNetas: 2, ventasNetas: 11, cmv: 9, ganancia: 2, margen: 18.18 });
    assert.deepEqual(resumirMargenes([], 'hora', orden).totales,
        { unidadesNetas: 0, ventasNetas: 0, cmv: 0, ganancia: 0, margen: null });
});
