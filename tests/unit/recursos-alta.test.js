const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prepararRecursos } = require('../../scripts/procesar-altas');
const { entradaEnsayo, urlEnsayo, referencias } = require('../../scripts/lib/recursos-alta');

const control = 'pos_f3_0123456789abcdef0123_0';
const base = 'pos_f3_0123456789abcdef0123_1';
const ajena = 'pos_f3_0123456789abcdef0124_1';
const id = randomUUID();
const ensayo = { NODE_ENV: 'test' };

test('17.06 · solo una reserva de laboratorio y una base hermana, sin parámetros de proveedor', () => {
    assert.deepEqual(entradaEnsayo([control, id, base], ensayo), { control, operacionId: id, fisica: base });
    assert.equal(entradaEnsayo([control, id], ensayo).fisica, undefined);
    for (const args of [[control], [control, id, base, '--activar'], ['control_plane', id, base],
        [control, id, control], [control, id, ajena], [control, id, 'negocio_sur'], [control, id, base + '/otra'],
        [control, 'sur-1', base], [control, id.replaceAll('-', ''), base], [control, id, 'postgresql://localhost/otra']]) {
        assert.throws(() => entradaEnsayo(args, ensayo));
    }
    for (const NODE_ENV of ['production', 'development', undefined]) {
        const entorno = { NODE_ENV, POSTGRES_TEST_URL: 'postgresql://localhost/postgres' };
        assert.throws(() => entradaEnsayo([control, id, base], entorno));
        assert.throws(() => urlEnsayo(control, entorno));
    }
});

test('17.06 · mantenimiento local sin redirecciones de base, servidor ni esquema', () => {
    const resolver = POSTGRES_TEST_URL => urlEnsayo(base, { ...ensayo, POSTGRES_TEST_URL });
    assert.equal(resolver('postgresql://localhost:55401/postgres'), 'postgresql://localhost:55401/' + base);
    const socket = new URL(resolver('postgresql:///postgres?host=%2Ftmp%2Fprivado&port=55401&user=prueba'));
    assert.equal(socket.searchParams.get('host'), '/tmp/privado');
    assert.equal(socket.pathname, '/' + base);
    for (const destino of ['https://localhost/postgres', 'postgresql:///postgres',
        'postgresql://ejemplo.invalid/postgres', 'postgresql://localhost/control_plane',
        'postgresql:///postgres?host=ejemplo.invalid', 'postgresql:///postgres?host=/tmp&host=/otra',
        'postgresql://localhost:5432/postgres?port=1234',
        ...['options=-csearch_path%3Dotro', 'host=/tmp', 'dbname=otra', 'database=otra',
            'connectionString=otra', 'sslkey=otra'].map(valor => 'postgresql://127.0.0.1/postgres?' + valor)]) {
        assert.throws(() => resolver(destino));
    }
});

test('17.06 · el adaptador solo recibe la identidad interna de la reserva', () => {
    const interna = { operacion_id: id, tenant_id: randomUUID(), slug: 'sur-1', base_fisica: base, secreto_id: randomUUID() };
    const trabajo = { ...interna, actor: randomUUID(), nombre: 'Ensayo', intentos: 1, etapa: 'base' };
    const identidad = referencias(control, trabajo);
    assert.deepEqual(identidad, interna);
    assert.ok(Object.isFrozen(identidad));
    for (const campo of Object.keys(interna)) {
        assert.throws(() => referencias(control, { ...trabajo, [campo]: null }));
    }
    for (const cambio of [{ slug: 'panel' }, { slug: ' Sur-1 ' }, { slug: 'x'.repeat(56) },
        { base_fisica: ajena }, { base_fisica: control }, { secreto_id: 'externo/clave' }, { secreto_id: [id] }]) {
        assert.throws(() => referencias(control, { ...trabajo, ...cambio }));
    }
});

test('17.06 · dobles de recursos, corte tras la entrega y conciliación sin segundo envío', async () => {
    const efectos = [];
    const acuses = [];
    const aplicar = paso => {
        if (!efectos.includes(paso)) efectos.push(paso);
    };
    const recursos = {
        base: () => aplicar('base'),
        credencial: () => aplicar('credencial'),
        migrar: () => { aplicar('migracion'); return 28; },
        entregarPrivada() {
            if (efectos.includes('entrega')) return;
            aplicar('entrega');
            throw new Error('detalle del proveedor');
        }
    };
    const control = {
        guardar: (etapa, error) => acuses.push(error ? [etapa, error] : etapa),
        incorporar: version => acuses.push(['incorporacion', version])
    };
    await assert.rejects(prepararRecursos('registrada', recursos, control), { message: 'Preparación interrumpida.' });
    assert.deepEqual(acuses, ['base', 'secreto', 'migrada', ['migrada', 'configuracion']]);
    assert.equal(await prepararRecursos('migrada', recursos, control), 'incorporacion');
    assert.deepEqual(efectos, ['base', 'credencial', 'migracion', 'entrega']);
    assert.deepEqual(acuses.slice(4), ['configurada', ['incorporacion', 28]]);
});

test('17.06 · una versión ausente o una etapa final no autorizan la entrega', async () => {
    const acuses = [];
    const recursos = {
        base() {}, credencial() {}, migrar() {},
        entregarPrivada: () => acuses.push('entrega')
    };
    const control = {
        guardar: (etapa, error) => acuses.push([etapa, error]),
        incorporar: () => acuses.push('incorporacion')
    };
    for (const etapa of ['activada', 'incorporacion', 'desconocida']) {
        await assert.rejects(prepararRecursos(etapa, recursos, control), /Etapa/);
    }
    await assert.rejects(prepararRecursos('secreto', recursos, control), /interrumpida/);
    assert.deepEqual(acuses, [['secreto', 'migracion']]);
});
