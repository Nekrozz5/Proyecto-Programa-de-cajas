const test = require('node:test');
const assert = require('node:assert/strict');
const {
    prepararSimbolos, formatoImpresion, mismoLoteImprimible, TAMANO_INICIAL
} = require('../../app/admin/_lib/etiquetas');

const etiqueta = (codigoBarras = '000123', simbologia = 'CODE128', precioCentavos = null) =>
    ({ productoId: '1', nombre: 'Café', codigoBarras, simbologia, precioCentavos, copias: 2 });
const lote = (...etiquetas) => ({ estado: 'listas', totalCopias: etiquetas.length * 2, etiquetas });

test('solo un lote confirmado tiene símbolos y conserva su formato y texto', () => {
    assert.deepEqual(prepararSimbolos({ estado: 'requiere_asignacion', etiquetas: [] }), []);
    for (const [codigo, formato] of [
        ['000123', 'CODE128'], ['POS-9-1', 'CODE128'], ['95010939', 'EAN8'],
        ['9521141890127', 'EAN13'], ['036000291452', 'UPCA']
    ]) {
        const articulo = etiqueta(codigo, formato, 0);
        const [{ simbolo, ...datos }] = prepararSimbolos(lote(articulo));
        assert.deepEqual(datos, articulo);
        assert.ok(simbolo.ancho >= 8 && simbolo.alto >= 15);
        assert.match(simbolo.trazado, /^M\d+ 0h\d+v/);
    }
});

test('elige márgenes y paginación sin reducir el símbolo para que quepa', () => {
    const etiquetas = prepararSimbolos(lote(etiqueta('000123', 'CODE128', 1250)));
    assert.deepEqual(formatoImpresion(etiquetas, TAMANO_INICIAL),
        { ancho: 50, alto: 30, papel: 'a4', columnas: 3, porPagina: 24 });
    const individual = { ...TAMANO_INICIAL, papel: 'etiqueta' };
    assert.equal(formatoImpresion(etiquetas, individual).porPagina, 1);
    for (const ancho of ['', '20', '50.5', 'Infinity', '601']) {
        const pequeno = formatoImpresion(etiquetas, { ...individual, ancho });
        assert.ok(pequeno.error);
        assert.equal(formatoImpresion(etiquetas, pequeno.sugerido).porPagina, 1);
    }
    const largo = prepararSimbolos(lote(etiqueta('a'.repeat(128))));
    const sugerencia = formatoImpresion(largo, TAMANO_INICIAL);
    assert.ok(sugerencia.error);
    assert.equal(sugerencia.sugerido.papel, 'etiqueta');
    assert.ok(Number(sugerencia.sugerido.ancho) >= largo[0].simbolo.ancho + 2);
    assert.equal(formatoImpresion(largo, sugerencia.sugerido).porPagina, 1);
});

test('compara exactamente los datos a imprimir y exige que el lote siga listo', () => {
    const previo = { ...lote(etiqueta()), revision: 'anterior' };
    assert.equal(mismoLoteImprimible(previo, { ...previo, revision: 'nueva' }), true);
    assert.equal(mismoLoteImprimible(previo, null), false);
    assert.equal(mismoLoteImprimible(previo, { ...previo, estado: 'requiere_asignacion' }), false);
    for (const cambio of [
        { productoId: '2' }, { nombre: 'Té' }, { codigoBarras: '123' },
        { simbologia: 'EAN8' }, { precioCentavos: 0 }, { copias: 1 },
    ]) {
        assert.equal(mismoLoteImprimible(previo, lote({ ...previo.etiquetas[0], ...cambio })), false);
    }
});
