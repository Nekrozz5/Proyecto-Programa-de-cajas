const assert = require('node:assert/strict');

const cuenta = 'GET /v1/cuenta';
const emitir = 'POST /v1/facturas';
const historial = 'GET /v1/facturas?limite=100';
const consulta = 'GET /v1/facturas/CUF-PRUEBA';
const anular = 'POST /v1/facturas/CUF-PRUEBA/anular';

function respuesta(datos, status = 200) {
    return { status, ok: status >= 200 && status < 300, json: async () => datos };
}

const exito = (datos, status) => respuesta({ ok: true, datos }, status);
const errorHttp = (status) => respuesta({ ok: false, error: { message: 'Rechazo de prueba' } }, status);
const timeout = () => { throw new DOMException('Tiempo agotado', 'AbortError'); };

function bloquearRed(t) {
    const red = t.mock.method(globalThis, 'fetch', async () => assert.fail('fetch global prohibido'));
    // El procesador captura errores de red. Verificar también fuera de su try/catch.
    t.after(() => assert.equal(red.mock.callCount(), 0, 'Se intentó usar fetch global'));
}

function dobleHttp(t, apiKey, pasos) {
    const llamadas = [];
    const rutas = [];
    const esperadas = pasos.map(([ruta]) => ruta.replace(' /', ' https://apisandbox.factura.bo/'));
    t.after(() => {
        assert.deepEqual(rutas, esperadas);
        for (const llamada of llamadas) {
            assert.ok(llamada.headers['X-API-KEY'] === apiKey, 'Credencial de otro negocio');
            assert.equal(llamada.headers['Content-Type'], 'application/json');
            assert.equal(llamada.cache, 'no-store');
            if (llamada.method === 'GET') {
                assert.equal(llamada.body, undefined);
                assert.equal(llamada.headers['X-Idempotency-Key'], undefined);
            }
        }
    });
    async function fetchImpl(url, opciones) {
        const indice = llamadas.length;
        llamadas.push(opciones);
        rutas.push(opciones.method + ' ' + url);
        assert.equal(rutas[indice], esperadas[indice], 'Petición fiscal inesperada');
        const resultado = pasos[indice][1];
        return typeof resultado === 'function' ? resultado(opciones) : resultado;
    }
    return { fetchImpl, llamadas };
}

module.exports = { cuenta, emitir, historial, consulta, anular, respuesta, exito, errorHttp, timeout, bloquearRed, dobleHttp };
