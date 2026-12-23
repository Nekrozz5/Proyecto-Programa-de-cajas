const test = require('node:test');
const assert = require('node:assert/strict');
const { validarCodigoEtiqueta, planificarEtiquetas } = require('../../server/domain/etiquetas');
const { resolverLectura } = require('../../server/domain/barras');
const { diferenciasLote, precioEtiqueta } = require('../../app/admin/_lib/etiquetas');

function producto(id, codigo_barras, cambios = {}) {
    return Object.freeze({
        id, codigo_barras, nombre: `Producto ${id}`, precio: '12.50', activo: 1,
        esta_vigente: true, tiene_modificadores: false, ...cambios
    });
}

const solicitud = (productos, incluirPrecio = false) => ({ productos, incluirPrecio });
const item = (productoId, cambios = {}) => ({ productoId, copias: 2, ...cambios });

test('CODE128 conserva el mismo texto del lector y limita caracteres y longitud', () => {
    for (const codigo of ['000123', 'Ab-09/!?', '9'.repeat(128)]) {
        assert.equal(validarCodigoEtiqueta(codigo, 'CODE128'), codigo);
    }
    for (const codigo of [123, '', null, ' 000123', '000123\n', '1\t2', '１23', '9'.repeat(129)]) {
        assert.throws(() => validarCodigoEtiqueta(codigo, 'CODE128'), { status: 400 });
    }
    for (const simbologia of ['QR', 'constructor', ['EAN8'], null]) {
        assert.throws(() => validarCodigoEtiqueta('95010939', simbologia), { status: 400 });
    }
});

test('longitudes exactas y dígitos de control comerciales sin cambiar los ceros', () => {
    // Ejemplos publicados en GS1 TDS 2.1, sección 7.3, y casos con cero inicial/final.
    const casos = [
        ['EAN8', '95010939', '95010938'],
        ['UPCA', '614141123452', '614141123453'],
        ['EAN13', '9521141890127', '9521141890128'],
        ['UPCA', '036000291452', '036000291453'],
        ['EAN8', '12345670', '12345671']
    ];
    for (const [simbologia, valido, invalido] of casos) {
        assert.equal(validarCodigoEtiqueta(valido, simbologia), valido);
        assert.throws(() => validarCodigoEtiqueta(invalido, simbologia), { status: 400, message: 'Dígito de control comercial inválido.' });
        assert.throws(() => validarCodigoEtiqueta(valido.slice(1), simbologia), { status: 400 });
        assert.throws(() => validarCodigoEtiqueta(`A${valido.slice(1)}`, simbologia), { status: 400 });
    }
    assert.throws(() => validarCodigoEtiqueta('000123', 'EAN8'), { status: 400 });
    assert.equal(validarCodigoEtiqueta('95010938', 'CODE128'), '95010938');
});

test('dos copias y una reimpresión reutilizan 000123 y se resuelven al ID exacto', () => {
    const catalogo = Object.freeze([producto('7', '000123'), producto('8', '123')]);
    const entrada = solicitud([item(7, { generarCodigo: true })], true);
    const esperado = {
        estado: 'listas', totalCopias: 2, asignacionesPendientes: [],
        etiquetas: [{ productoId: '7', nombre: 'Producto 7', codigoBarras: '000123', simbologia: 'CODE128', copias: 2, precioCentavos: 1250 }]
    };
    assert.deepEqual(planificarEtiquetas(entrada, catalogo), esperado);
    const reimpresion = planificarEtiquetas(solicitud([item('7')], true), catalogo);
    assert.deepEqual(reimpresion, esperado);
    for (let copia = 0; copia < reimpresion.etiquetas[0].copias; copia++) {
        assert.deepEqual(resolverLectura(reimpresion.etiquetas[0].codigoBarras, catalogo), {
            estado: 'agregar', productoId: '7', codigoBarras: '000123', cantidad: 1
        });
    }
    assert.equal(resolverLectura('123', catalogo).productoId, '8');
});

test('candidatos internos explícitos evitan códigos ocupados incluso en bajas', () => {
    const catalogo = Object.freeze([
        producto('7', null), producto('8', null), producto('9', 'POS-7', { activo: 0 }),
        producto('10', 'POS-7-1'), producto('11', '000123')
    ]);
    const entrada = solicitud([item('7', { generarCodigo: true }), item('8', { generarCodigo: true }), item('11')]);
    const esperado = {
        estado: 'requiere_asignacion', totalCopias: 6, etiquetas: [],
        asignacionesPendientes: [{ productoId: '7', codigoBarras: 'POS-7-2' }, { productoId: '8', codigoBarras: 'POS-8' }]
    };
    assert.deepEqual(planificarEtiquetas(entrada, catalogo), esperado);
    assert.deepEqual(planificarEtiquetas(entrada, catalogo), esperado);
    assert.equal(catalogo[0].codigo_barras, null);
    assert.equal(catalogo[1].codigo_barras, null);

    // Una instantánea posterior a una asignación simulada habilita etiquetas del mismo código.
    const posterior = [producto('7', 'POS-7-2'), producto('8', 'POS-8'), ...catalogo.slice(2)];
    const listo = planificarEtiquetas(entrada, posterior);
    assert.equal(listo.estado, 'listas');
    assert.deepEqual(listo.asignacionesPendientes, []);
    assert.deepEqual(listo.etiquetas.map(({ codigoBarras, copias }) => [codigoBarras, copias]), [
        ['POS-7-2', 2], ['POS-8', 2], ['000123', 2]
    ]);
});

test('sin generación solicitada, o con otra simbología, la asignación no se propone', () => {
    const catalogo = Object.freeze([producto('7', null)]);
    assert.throws(() => planificarEtiquetas(solicitud([item(7)]), catalogo), { status: 409 });
    assert.throws(() => planificarEtiquetas(solicitud([item(7, { generarCodigo: true, simbologia: 'EAN13' })]), catalogo), { status: 400 });
    assert.equal(catalogo[0].codigo_barras, null);
});

test('dos instantáneas de negocios con identificadores locales iguales conservan sus propios datos', () => {
    const a = [producto('7', '000123', { nombre: 'Café', precio: '5.25' }), producto('8', null), producto('9', 'POS-8')];
    const b = [producto('7', '000123', { nombre: 'Té', precio: '3.00', tiene_modificadores: true }), producto('8', null)];
    const entrada = solicitud([item('7')], true);
    assert.deepEqual(planificarEtiquetas(entrada, a).etiquetas[0], {
        productoId: '7', nombre: 'Café', codigoBarras: '000123', simbologia: 'CODE128', copias: 2, precioCentavos: 525
    });
    assert.deepEqual(planificarEtiquetas(entrada, b).etiquetas[0], {
        productoId: '7', nombre: 'Té', codigoBarras: '000123', simbologia: 'CODE128', copias: 2, precioCentavos: 300
    });
    const nueva = solicitud([item('8', { generarCodigo: true })]);
    assert.deepEqual(planificarEtiquetas(nueva, a).asignacionesPendientes, [{ productoId: '8', codigoBarras: 'POS-8-1' }]);
    assert.deepEqual(planificarEtiquetas(nueva, b).asignacionesPendientes, [{ productoId: '8', codigoBarras: 'POS-8' }]);
    assert.equal(resolverLectura('000123', b).estado, 'seleccionar_opciones');
});

test('precio opcional exacto, formato comercial explícito e ID bigint textual', () => {
    const id = '9223372036854775807';
    const catalogo = [producto(id, '036000291452', { precio: '0.00' })];
    const entrada = [item(id, { simbologia: 'UPCA', generarCodigo: true })];
    assert.deepEqual(planificarEtiquetas(solicitud(entrada, true), catalogo).etiquetas[0], {
        productoId: id, nombre: `Producto ${id}`, codigoBarras: '036000291452', simbologia: 'UPCA', copias: 2, precioCentavos: 0
    });
    assert.equal(planificarEtiquetas(solicitud(entrada), catalogo).etiquetas[0].precioCentavos, null);
    assert.deepEqual(planificarEtiquetas(solicitud(entrada), catalogo).asignacionesPendientes, []);
    assert.throws(() => planificarEtiquetas(solicitud(entrada, true), [producto(id, '036000291452', { precio: '1.001' })]), { status: 409 });
});

test('rechaza selección, estado, catálogo y colisión sin devolver un lote parcial', () => {
    const sinCodigo = producto('7', null);
    const primera = item('7', { generarCodigo: true });
    const casos = [
        [item('99'), [], 404],
        [item('8'), [producto('8', 'X', { activo: 0 })], 409],
        [item('8'), [producto('8', 'X', { esta_vigente: false })], 409],
        [item('8'), [producto('8', 'X', { disponible: false })], 409],
        [item('8', { generarCodigo: true }), [producto('8', null, { disponible: false })], 409],
        [item('8'), [producto('8', 'X'), producto('9', 'X', { activo: 0 })], 409],
        [item('8'), [producto('8', undefined)], 503],
        [item('8'), [producto('8', 'X', { tiene_modificadores: undefined })], 503],
        [item('8', { simbologia: 'EAN8' }), [producto('8', 'X')], 400],
        [item('8', { copias: 999 }), [producto('8', 'X')], 400],
        [item(7), [], 400]
    ];
    for (const [segunda, filas, status] of casos) {
        const catalogo = Object.freeze([sinCodigo, ...filas]);
        assert.throws(() => planificarEtiquetas(solicitud([primera, segunda]), catalogo), { status });
        assert.equal(sinCodigo.codigo_barras, null);
    }
    assert.throws(() => planificarEtiquetas(solicitud([primera]), null), { status: 503 });
    assert.throws(() => planificarEtiquetas(solicitud([]), []), { status: 400 });
    for (const copias of [0, -1, 1.5, '2', 1001, Infinity]) {
        assert.throws(() => planificarEtiquetas(solicitud([item('7', { copias })]), [sinCodigo]), { status: 400 });
    }
    for (const id of [0, '007', '9223372036854775808', Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => planificarEtiquetas(solicitud([item(id)]), [sinCodigo]), { status: 400 });
    }
    assert.equal(planificarEtiquetas(solicitud([item('7', { copias: 1000, generarCodigo: true })]), [sinCodigo]).totalCopias, 1000);
});

test('al revisar la propuesta se distinguen el precio cero, el cambio de nombre y la asignación externa', () => {
    const previo = { productoId: '7', nombre: 'Café', precioCentavos: 0, codigoBarras: 'POS-7' };
    assert.equal(precioEtiqueta(5), 'Bs 0.05');
    assert.deepEqual(diferenciasLote(
        { resumen: [previo], asignacionesPendientes: [previo] },
        { resumen: [{ ...previo, nombre: 'Té', precioCentavos: 305, codigoBarras: '000123' }], asignacionesPendientes: [] }
    ), ['Té · antes Café, POS-7 → 000123, Bs 0.00 → Bs 3.05, ya tiene código']);
});
