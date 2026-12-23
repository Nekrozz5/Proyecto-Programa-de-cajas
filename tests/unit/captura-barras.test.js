const test = require('node:test');
const assert = require('node:assert/strict');
const { crearColaLecturas, cotejarProducto } = require('../../app/caja/_lib/barras');

const cafe = { id: '1', codigo_barras: '000123', nombre: 'Café', activo: 1, esta_vigente: true };
const jugo = { ...cafe, id: '2', codigo_barras: '123', nombre: 'Jugo' };
const conOpciones = { ...cafe, grupos_modificadores: [{ id: 1 }] };
const datos = { estado: 'agregar', productoId: '1', codigoBarras: '000123', cantidad: 1 };

// Doble explícito de la acción. La prueba de Chromium usa el servidor del negocio.
function preparar(cambios = {}) {
    const solicitudes = [];
    const seleccionados = [];
    const avisos = [];
    const cola = crearColaLecturas({
        vigente: () => true,
        buscar: async codigo => {
            solicitudes.push(codigo);
            return { ok: true, data: codigo === '000123' ? datos : { ...datos, productoId: '2', codigoBarras: '123' } };
        },
        catalogo: async () => ({ productos: [cafe, jugo] }),
        seleccionar: producto => {
            seleccionados.push(producto);
            return { agregado: true };
        },
        avisar: aviso => avisos.push(aviso),
        comprobarConexion() {},
        ...cambios
    });
    return { ...cola, solicitudes, seleccionados, avisos };
}

test('conserva orden y ceros aun con dos lecturas idénticas y terminadores vacíos', async () => {
    const cola = preparar();
    await Promise.all(['000123', '', '000123', '123', ''].map(cola.recibir));
    assert.deepEqual(cola.solicitudes, ['000123', '000123', '123']);
    assert.deepEqual(cola.seleccionados, [cafe, cafe, jugo]);
});

test('la cola espera la decisión del selector antes de consultar el siguiente producto', async () => {
    const abierto = Promise.withResolvers();
    const decision = Promise.withResolvers();
    const solicitudes = [];
    const cola = preparar({
        buscar: async codigo => {
            solicitudes.push(codigo);
            return { ok: true, data: codigo === '000123' ? { ...datos, estado: 'seleccionar_opciones' }
                : { ...datos, productoId: '2', codigoBarras: '123' } };
        },
        catalogo: async () => ({ productos: [conOpciones, jugo] }),
        seleccionar: producto => {
            if (producto === jugo) return { agregado: true };
            abierto.resolve();
            return decision.promise;
        }
    });
    const primero = cola.recibir('000123');
    const segundo = cola.recibir('123');
    await abierto.promise;
    assert.deepEqual(solicitudes, ['000123']);
    decision.resolve({ cancelado: true });
    await Promise.all([primero, segundo]);
    assert.deepEqual(solicitudes, ['000123', '123']);
    assert.deepEqual(cola.avisos.filter(a => a.mensaje?.startsWith('Agregado')), [{ mensaje: 'Agregado · Jugo' }]);
});

test('no acepta una respuesta ambigua o incompatible con el catálogo vigente', () => {
    assert.equal(cotejarProducto('000123', datos, [cafe, jugo]), cafe);
    for (const productos of [undefined, [], [jugo], [cafe, cafe], [conOpciones],
        [{ ...cafe, activo: 0 }], [{ ...cafe, esta_vigente: false }]]) {
        assert.equal(cotejarProducto('000123', datos, productos), null);
    }
    for (const cambio of [{ cantidad: 2 }, { productoId: '2' }, { codigoBarras: '123' }, { estado: 'otro' }]) {
        assert.equal(cotejarProducto('000123', { ...datos, ...cambio }, [cafe]), null);
    }
});

test('distingue rechazos del servidor y oculta el detalle interno, sin tocar el pedido', async () => {
    const motivos = new Set();
    for (const estado of ['desconocido', 'inactivo', 'duplicado', 'no_disponible', 'fuera_de_vigencia',
        'sin_catalogo', 400, 401, 403, 503]) {
        const cola = preparar({
            buscar: async () => typeof estado === 'number'
                ? { ok: false, status: estado, error: 'detalle interno' }
                : { ok: true, data: { estado } }
        });
        await cola.recibir('000123');
        assert.deepEqual(cola.seleccionados, []);
        const { error } = cola.avisos.at(-1);
        assert.doesNotMatch(error, /detalle interno/);
        motivos.add(error);
    }
    assert.equal(motivos.size, 9); // 503 y sin_catalogo comparten el error recuperable.
});

test('descarta respuestas y cola al cambiar de ámbito incluso si se vuelve al mismo ID local', async () => {
    for (const paso of ['buscar', 'catalogo']) {
        const inicio = Promise.withResolvers();
        const tardia = Promise.withResolvers();
        const cola = preparar({ [paso]: async () => {
            inicio.resolve();
            return tardia.promise;
        } });
        const consultas = [cola.recibir('000123'), cola.recibir('123')];
        await inicio.promise;
        cola.descartar();
        tardia.resolve(paso === 'buscar' ? { ok: true, data: datos } : { productos: [cafe] });
        await Promise.all(consultas);
        assert.deepEqual(cola.seleccionados, []);
        assert.equal(cola.avisos.length, 1);
    }
});

test('al fallar la red no reenvía pendientes y acepta un nuevo envío explícito', async () => {
    let intentos = 0;
    let comprobaciones = 0;
    const cola = preparar({
        buscar: async () => {
            if (++intentos === 1) throw new Error('detalle interno');
            return { ok: true, data: datos };
        },
        comprobarConexion() { comprobaciones++; }
    });
    await Promise.all([cola.recibir('000123'), cola.recibir('000123')]);
    assert.equal(comprobaciones, 1);
    assert.equal(intentos, 1);
    assert.deepEqual(cola.seleccionados, []);
    await cola.recibir('000123');
    assert.deepEqual(cola.seleccionados, [cafe]);
});
