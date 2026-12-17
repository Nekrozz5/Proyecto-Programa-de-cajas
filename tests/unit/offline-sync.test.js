const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const identidad = { tenantId: randomUUID(), usuarioId: 7 };
const claveVenta = randomUUID();
const venta = {
    ...identidad, claveVenta, cajaId: 2, timestamp: '2026-09-02T12:00:00.000Z', estado: 'pendiente',
    payload: { usuarioId: '7', cajaId: 2, claveVenta, items: [{ productoId: 9, cantidad: 1 }] }
};
const confirmada = { ok: true, data: { venta: { movimientoId: '123', claveVenta } } };
const modulo = import('../../app/caja/_lib/offline-sync.js');

test.skip('solo se confirma con ok, id válido y la misma clave', async () => {
    const { enviarVenta } = await modulo;
    for (const respuesta of [null, { ok: true }, { ok: true, data: { venta: { movimientoId: 1, claveVenta: randomUUID() } } },
        { ok: true, data: { venta: { movimientoId: 0, claveVenta } } }, { ...confirmada, ok: false }]) {
        const resultado = await enviarVenta(venta, identidad, async () => respuesta);
        assert.equal(resultado.estado, 'con_error');
    }
    const resultado = await enviarVenta(venta, identidad, async () => confirmada);
    assert.equal(resultado.estado, 'sincronizada');
    assert.equal(resultado.movimientoId, '123');
});

test.skip('una venta de otro usuario, negocio o con origen incoherente no sale del navegador', async () => {
    const { enviarVenta } = await modulo;
    let envios = 0;
    for (const cambio of [{ usuarioId: 1 }, { tenantId: randomUUID() }, { cajaId: 3 }, { usuarioId: null },
        { claveVenta: randomUUID() }, { timestamp: '' }, { payload: { ...venta.payload, usuarioId: 1 } }]) {
        const resultado = await enviarVenta({ ...venta, ...cambio }, identidad, async () => { envios++; return confirmada; });
        assert.equal(resultado.estado, 'con_error');
        assert.equal(resultado.proximoIntento, null);
    }
    assert.equal(envios, 0);
});

test.skip('fallo de red, 503 y 429 tienen espera progresiva persistente con límite y recuperación manual', async () => {
    const { enviarVenta, puedeEnviar } = await modulo;
    const ahora = 100000;
    let local = venta;
    for (const [indice, espera] of [5000, 15000, null].entries()) {
        const error = await enviarVenta(local, identidad, async () => {
            if (!indice) throw new TypeError('Red');
            return { ok: false, status: indice === 1 ? 503 : 429 };
        }, () => ahora);
        assert.equal(error.tipoError, 'temporal');
        assert.equal(error.intentos, indice + 1);
        assert.equal(error.proximoIntento, espera ? ahora + espera : null);
        local = { ...local, ...error };
        assert.equal(puedeEnviar(local, ahora), false);
        assert.equal(puedeEnviar(local, ahora + 60000), Boolean(espera));
    }
    assert.equal(puedeEnviar(local, ahora, claveVenta), true);
    let enviado;
    const resultado = await enviarVenta(local, identidad, async datos => { enviado = datos; return confirmada; });
    assert.equal(resultado.estado, 'sincronizada');
    assert.deepEqual(enviado, { ...venta.payload, tenantId: venta.tenantId, origen_offline: true, created_at: venta.timestamp });
    assert.equal(puedeEnviar({ ...local, ...resultado }, ahora, claveVenta), false);
});

test.skip('sesión, negocio y errores anteriores a la actualización requieren intervención', async () => {
    const { enviarVenta, puedeEnviar } = await modulo;
    for (const [status, tipo] of [[401, 'sesion'], [403, 'sesion'], [409, 'negocio'], [422, 'negocio']]) {
        const error = await enviarVenta(venta, identidad, async () => ({ ok: false, status, error: 'Revisar' }));
        assert.equal(error.tipoError, tipo);
        assert.equal(error.proximoIntento, null);
        assert.equal(puedeEnviar({ ...venta, ...error }, Date.now()), false);
    }
    const anterior = { ...venta, estado: 'con_error', errorMensaje: 'Fallo anterior' };
    assert.equal(puedeEnviar(anterior, Date.now()), false);
    assert.equal(puedeEnviar(anterior, Date.now(), claveVenta), true);
});
