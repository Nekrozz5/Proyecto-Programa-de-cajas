const test = require('node:test');
const assert = require('node:assert/strict');
const { validarCodigoBarras, codigoBarrasParaGuardar, resolverLectura } = require('../../server/domain/barras');

const simple = Object.freeze({
    id: '7', codigo_barras: '000123', activo: 1, esta_vigente: true, tiene_modificadores: false
});

test('solo texto visible exacto, incluidos los ceros iniciales y el límite de longitud', () => {
    for (const valor of ['0', '000123', 'Ab-03/!?', '9'.repeat(128)]) {
        assert.equal(validarCodigoBarras(valor), valor);
    }
    for (const valor of [123, null, undefined, false, ['000123'], {}, '', ' 123', '123 ', '1 2',
        '000123\n', '123\r', '12\t3', '12\0', '１２３', '9'.repeat(129)]) {
        assert.throws(() => resolverLectura(valor, [simple]), { status: 400 });
    }
});

test('el alta acepta ausencia y la edición distingue omisión, retirada y texto exacto', () => {
    assert.equal(codigoBarrasParaGuardar(), null);
    assert.equal(codigoBarrasParaGuardar(''), null);
    assert.equal(codigoBarrasParaGuardar(undefined, '000123'), '000123');
    assert.equal(codigoBarrasParaGuardar('', '000123'), null);
    assert.equal(codigoBarrasParaGuardar(null, '000123'), null);
    assert.equal(codigoBarrasParaGuardar('!Ab09~', '000123'), '!Ab09~');
    for (const codigo of [0, false, ' ', 'abc ', '\t', 'á', 'x'.repeat(129)]) {
        assert.throws(() => codigoBarrasParaGuardar(codigo, '000123'), { status: 400 });
    }
});

test('dos lecturas intencionales de 000123 producen dos selecciones independientes', () => {
    const catalogo = Object.freeze([simple, { ...simple, id: '8', codigo_barras: '123' }]);
    const esperado = { estado: 'agregar', productoId: '7', codigoBarras: '000123', cantidad: 1 };
    assert.deepEqual(resolverLectura('000123', catalogo), esperado);
    assert.deepEqual(resolverLectura('000123', catalogo), esperado);
    assert.deepEqual(resolverLectura('123', catalogo), {
        estado: 'agregar', productoId: '8', codigoBarras: '123', cantidad: 1
    });
});

test('un producto con grupos requiere selección antes de agregar', () => {
    const producto = { ...simple, tiene_modificadores: true, costo: 45 };
    assert.deepEqual(resolverLectura('000123', [producto]), {
        estado: 'seleccionar_opciones', productoId: '7', codigoBarras: '000123', cantidad: 1
    });
});

test('catálogos con el mismo ID local y código resuelven sus propias opciones sin compartir estado', () => {
    const otro = { ...simple, tiene_modificadores: true };
    assert.equal(resolverLectura('000123', [simple]).estado, 'agregar');
    assert.equal(resolverLectura('000123', [otro]).estado, 'seleccionar_opciones');
    assert.equal(resolverLectura('000123', [simple]).estado, 'agregar');
});

test('sin coincidencia única, activa y vigente no se indica producto ni cantidad', () => {
    const baja = { ...simple, id: '8', activo: 0 };
    assert.deepEqual(resolverLectura('000123', null), { estado: 'sin_catalogo' });
    assert.deepEqual(resolverLectura('000123', [{ ...simple, tiene_modificadores: undefined }]), { estado: 'sin_catalogo' });
    assert.deepEqual(resolverLectura('000123', []), { estado: 'desconocido' });
    assert.deepEqual(resolverLectura('123', [simple]), { estado: 'desconocido' });
    assert.deepEqual(resolverLectura('abc', [{ ...simple, codigo_barras: 'ABC' }]), { estado: 'desconocido' });
    assert.deepEqual(resolverLectura('000123', [simple, { ...simple, id: '8' }]), { estado: 'duplicado' });
    assert.deepEqual(resolverLectura('000123', [baja, simple]), { estado: 'duplicado' });
    assert.deepEqual(resolverLectura('000123', [baja]), { estado: 'inactivo' });
    assert.deepEqual(resolverLectura('000123', [{ ...simple, esta_vigente: false }]), { estado: 'fuera_de_vigencia' });
    assert.deepEqual(resolverLectura('000123', [{ ...simple, disponible: false }]), { estado: 'no_disponible' });
    assert.deepEqual(resolverLectura('000123', [{ ...simple, disponible: false, tiene_modificadores: true }]),
        { estado: 'no_disponible' });
});
