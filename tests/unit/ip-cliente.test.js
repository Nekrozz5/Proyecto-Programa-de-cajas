const test = require('node:test');
const assert = require('node:assert/strict');
const { obtenerIpCliente } = require('../../server/lib/ip-cliente');

const proxyConfiable = { TRUST_PROXY: 'true' };

test('ignora todas las cabeceras cuando TRUST_PROXY está ausente', () => {
    const headers = new Headers({
        'x-forwarded-for': '203.0.113.9',
        'cf-connecting-ip': '198.51.100.7',
        'x-real-ip': '192.0.2.4'
    });
    assert.equal(obtenerIpCliente({ headers }, {}), 'default');
});

test('usa la última dirección de x-forwarded-for por defecto', () => {
    const headers = new Headers({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9' });
    assert.equal(obtenerIpCliente({ headers }, proxyConfiable), '203.0.113.9');
});

test('acepta una dirección única en x-forwarded-for', () => {
    const headers = new Headers({ 'x-forwarded-for': '203.0.113.9' });
    assert.equal(obtenerIpCliente({ headers }, proxyConfiable), '203.0.113.9');
});

test('devuelve default cuando la última entrada de x-forwarded-for es inválida', () => {
    const headers = new Headers({
        'x-forwarded-for': '203.0.113.9, invalida',
        'x-real-ip': '192.0.2.4'
    });
    assert.equal(obtenerIpCliente({ headers }, proxyConfiable), 'default');
});

test('acepta una IPv6 válida y la normaliza a minúsculas', () => {
    const headers = new Headers({ 'x-forwarded-for': '2001:DB8::ABCD' });
    assert.equal(obtenerIpCliente({ headers }, proxyConfiable), '2001:db8::abcd');
});

test('usa exclusivamente cf-connecting-ip cuando está configurada', () => {
    const env = { ...proxyConfiable, CLIENT_IP_HEADER: 'cf-connecting-ip' };
    const headers = new Headers({
        'x-forwarded-for': '203.0.113.9',
        'cf-connecting-ip': '198.51.100.7',
        'x-real-ip': '192.0.2.4'
    });
    assert.equal(obtenerIpCliente({ headers }, env), '198.51.100.7');
    headers.delete('cf-connecting-ip');
    assert.equal(obtenerIpCliente({ headers }, env), 'default');
});

test('usa exclusivamente x-real-ip y exige una IP única', () => {
    const env = { ...proxyConfiable, CLIENT_IP_HEADER: 'x-real-ip' };
    const headers = new Headers({
        'x-forwarded-for': '203.0.113.9',
        'x-real-ip': '192.0.2.4'
    });
    assert.equal(obtenerIpCliente({ headers }, env), '192.0.2.4');
    headers.append('x-real-ip', '198.51.100.7');
    assert.equal(obtenerIpCliente({ headers }, env), 'default');
});

test('devuelve default para CLIENT_IP_HEADER desconocido y avisa una sola vez', (t) => {
    const aviso = t.mock.method(console, 'warn', () => {});
    const env = { ...proxyConfiable, CLIENT_IP_HEADER: 'desconocida' };
    const headers = new Headers({ 'x-forwarded-for': '203.0.113.9' });
    assert.equal(obtenerIpCliente({ headers }, env), 'default');
    assert.equal(obtenerIpCliente({ headers }, env), 'default');
    assert.equal(aviso.mock.callCount(), 1);
});
