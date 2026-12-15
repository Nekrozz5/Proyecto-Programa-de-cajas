const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { crearFacturaBo } = require('../../server/fiscal/facturabo.adapter');
const { cuenta, emitir, historial, respuesta, exito, errorHttp, bloquearRed, dobleHttp } = require('../fixtures/fiscal/http');

test.beforeEach(bloquearRed);

function adaptador(t, pasos) {
    const apiKey = randomUUID();
    const { llamadas, fetchImpl } = dobleHttp(t, apiKey, pasos);
    return { proveedor: crearFacturaBo({ apiKey, fetchImpl }), llamadas };
}

test('sin clave o con entorno desconocido el adaptador falla antes de enviar', () => {
    assert.throws(() => crearFacturaBo({ apiKey: '' }), /clave fiscal/);
    assert.throws(() => crearFacturaBo({ apiKey: randomUUID(), entorno: 'otro' }), /Entorno/);
});

test('cuenta, emisión, historial, consulta y anulación usan las rutas y claves correspondientes', async (t) => {
    const cuf = 'A/B +';
    const { proveedor, llamadas } = adaptador(t, [
        [cuenta, exito({ nit: 'NIT-PRUEBA' })],
        [emitir, exito({ cuf }, 201)],
        [historial, exito([{ cuf }])],
        ['GET /v1/facturas/A%2FB%20%2B', exito({ cuf })],
        ['POST /v1/facturas/A%2FB%20%2B/anular', exito({ estado: 'ANULADA' })]
    ]);
    const clave = randomUUID();
    const ajuste = randomUUID();
    const factura = { items: [{ cantidad: 1, precio_unitario: 10 }] };
    assert.equal((await proveedor.cuenta()).datos.nit, 'NIT-PRUEBA');
    const creada = await proveedor.emitir(factura, clave);
    assert.equal(creada.ok, true);
    assert.equal(creada.http, 201);
    assert.deepEqual(JSON.parse(llamadas[1].body), factura);
    assert.equal(llamadas[1].headers['X-Idempotency-Key'], clave);
    assert.deepEqual((await proveedor.historial()).datos, [{ cuf }]);
    assert.equal((await proveedor.consultar(cuf)).datos.cuf, cuf);
    assert.equal((await proveedor.anular(cuf, 2, ajuste)).datos.estado, 'ANULADA');
    assert.equal(llamadas[4].headers['X-Idempotency-Key'], ajuste);
    assert.deepEqual(JSON.parse(llamadas[4].body), { motivo: 2 });
});

test('distingue HTTP, ok explícito, errores de negocio y JSON ilegible', async (t) => {
    const { proveedor } = adaptador(t, [
        [cuenta, exito({}, 503)], [cuenta, errorHttp(409)],
        [cuenta, respuesta({ ok: 'true', detail: 'x'.repeat(600) })],
        [cuenta, { status: 200, ok: true, json: async () => { throw new SyntaxError(); } }]
    ]);
    for (const [http, error] of [[503, 'Respuesta fiscal inválida'], [409, 'Rechazo de prueba'],
        [200, 'x'.repeat(500)], [200, 'Respuesta fiscal inválida']]) {
        const resultado = await proveedor.cuenta();
        assert.equal(resultado.ok, false);
        assert.equal(resultado.http, http);
        assert.equal(resultado.error, error);
    }
});

test('aborta a los 15 segundos y cancela el temporizador de una respuesta ya recibida', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const esperar = ({ signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const { proveedor, llamadas } = adaptador(t, [[cuenta, exito({})], [historial, esperar]]);
    await proveedor.cuenta();
    const pendiente = proveedor.historial();
    t.mock.timers.tick(14999);
    assert.equal(llamadas[1].signal.aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(pendiente, { name: 'AbortError' });
    assert.equal(llamadas[0].signal.aborted, false);
});
