const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { clavesPlataforma } = require('../../server/lib/secretos');
const {
    opcionesCookie, leerCookie, crearCsrf, validarCsrf, aleatorio, verificarFactor, cifrarFactor, sesionVigente
} = require('../../server/lib/sesion-plataforma');

const origen = 'https://panel.ejemplo.test';
process.env.PANEL_SESSION_KEY = aleatorio();
process.env.PANEL_TOTP_KEY_V1 = aleatorio();

test('las dos claves del panel son obligatorias y de uso exclusivo', () => {
    const env = { PANEL_SESSION_KEY: aleatorio(), PANEL_TOTP_KEY_V1: aleatorio() };
    assert.doesNotThrow(() => clavesPlataforma(env));
    assert.throws(() => clavesPlataforma({}));
    for (const variable of ['SESSION_SECRET', 'SMTP_ENCRYPTION_KEY', 'PANEL_PROXY_SECRET', 'PANEL_TOTP_KEY_V1']) {
        assert.throws(() => clavesPlataforma({ ...env, [variable]: env.PANEL_SESSION_KEY }));
    }
});

test('cookie de host HTTPS, borrado equivalente, aislamiento local y rechazo de ambigüedad', () => {
    const opciones = opcionesCookie(origen, 'sesion');
    assert.deepEqual(opciones, {
        name: '__Host-admicash_panel', secure: true, sameSite: 'strict', path: '/', httpOnly: true, maxAge: 1800
    });
    assert.deepEqual(opcionesCookie(origen, 'sesion', true), { ...opciones, maxAge: 0 });
    assert.throws(() => opcionesCookie('http://panel.ejemplo.test', 'sesion'));
    assert.equal(opcionesCookie('http://panel.localhost:3000', 'sesion').name, 'prueba_admicash_panel');
    const token = aleatorio();
    const par = opciones.name + '=' + token;
    const leer = cookie => leerCookie(new Headers({ cookie }), opciones.name);
    assert.equal(leer('pos_session=' + token), null);
    assert.equal(leer(par + '; ' + par), null);
    assert.equal(leer(par + '; ' + opciones.name + ' ='), null);
    assert.equal(leer(par + ', ' + par), null);
    assert.ok(leer('pos_session=x; ' + par) === token);
});

test('prueba CSRF ligada a cookie, origen, propósito y cinco minutos exactos', () => {
    const inicio = 1800000000000;
    const token = aleatorio();
    const prueba = crearCsrf(origen, 'reto', token, inicio);
    assert.ok(validarCsrf(origen, 'reto', token, prueba, inicio + 299999));
    assert.ok(!validarCsrf(origen, 'reto', token, prueba, inicio + 300000));
    assert.ok(!validarCsrf(origen, 'reto', aleatorio(), prueba, inicio));
    assert.ok(!validarCsrf(origen, 'sesion', token, prueba, inicio));
    assert.ok(!validarCsrf(origen + '.test', 'reto', token, prueba, inicio));
});

test('TOTP con vector público RFC 6238 a 59 s, sin repetición ni cambio de actor', () => {
    const actor = randomUUID();
    const factor = cifrarFactor(actor, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(verificarFactor(actor, factor, '287082', null, 59000), 1);
    assert.equal(verificarFactor(actor, factor, '287082', '1', 59000), null);
    assert.equal(verificarFactor(actor, factor, '287082', null, 60000), null);
    assert.throws(() => verificarFactor(randomUUID(), factor, '287082', null, 59000));
});

test('límites exclusivos para MFA reciente, inactividad y duración absoluta aunque siga activa', () => {
    const inicio = new Date(1800000000000);
    const sesion = { mfa_en: inicio, actividad_en: inicio, revocada_en: null };
    const vigente = (ms, reciente) => sesionVigente(sesion, +inicio + ms, reciente);
    assert.ok(vigente(299999, true));
    assert.ok(!vigente(300000, true));
    assert.ok(vigente(899999));
    assert.ok(!vigente(900000));
    sesion.actividad_en = new Date(+inicio + 1200000);
    assert.ok(vigente(1799999));
    assert.ok(!vigente(1800000));
    sesion.revocada_en = inicio;
    assert.ok(!vigente(1799999));
});
