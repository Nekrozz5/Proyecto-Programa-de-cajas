const test = require('node:test');
const assert = require('node:assert/strict');

const { verificarPruebaDispositivo, obtenerEstadoDispositivoParaSesion } = require('../../server/repositories/auth.repo');

const TENANT_A = '11111111-1111-4111-8111-111111111111';

test('8. una prueba incompleta se rechaza como acceso POS no autorizado', async () => {
    await assert.rejects(verificarPruebaDispositivo({ tenantId: TENANT_A }), { status: 403 });
    assert.equal(await obtenerEstadoDispositivoParaSesion(TENANT_A, undefined), false);
});
