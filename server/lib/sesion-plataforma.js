const { randomBytes, createHmac, timingSafeEqual, createCipheriv, createDecipheriv } = require('node:crypto');
const { verifySync } = require('otplib');
const { clavesPlataforma } = require('./secretos');
const { exigirEntradaPlataforma } = require('../tenancy/request-context');
const { obtenerIpCliente } = require('./ip-cliente');

const RETO = 300;
const ABSOLUTA = 1800;
const INACTIVIDAD = 900;
const RECIENTE = 300;

function aleatorio() {
    return randomBytes(32).toString('hex');
}

function esToken(valor) {
    return typeof valor === 'string' && /^[a-f0-9]{64}$/.test(valor);
}

function resumen(origen, uso, valor) {
    return createHmac('sha256', clavesPlataforma().sesion)
        .update(JSON.stringify([process.env.NODE_ENV, origen, uso, valor])).digest('hex');
}

function opcionesCookie(origen, tipo, borrar = false) {
    const secure = origen.startsWith('https://');
    if (!secure && (process.env.NODE_ENV === 'production' || !/^http:\/\/panel\.localhost(:\d+)?$/.test(origen))) {
        throw new Error('Origen no permitido.');
    }
    const sufijo = tipo === 'sesion' ? '' : '_' + tipo;
    return {
        name: (secure ? '__Host-admicash_panel' : 'prueba_admicash_panel') + sufijo,
        httpOnly: true, secure, sameSite: 'strict', path: '/',
        maxAge: borrar ? 0 : tipo === 'sesion' ? ABSOLUTA : RETO
    };
}

function leerCookie(headers, nombre) {
    const valores = (headers.get('cookie') || '').split(';').map(p => p.trim())
        .filter(p => p.split('=', 1)[0].trim() === nombre);
    if (valores.length !== 1 || !valores[0].startsWith(nombre + '=')) return null;
    const valor = valores[0].slice(nombre.length + 1);
    return esToken(valor) ? valor : null;
}

// La cookie nunca viaja en los datos de React. La prueba del formulario liga
// propósito, origen, instante y el valor HttpOnly de ese navegador.
function crearCsrf(origen, tipo, token, ahora = Date.now()) {
    return ahora + '.' + resumen(origen, 'csrf:' + tipo, [token, ahora]);
}

function validarCsrf(origen, tipo, token, csrf, ahora = Date.now()) {
    if (!token || typeof csrf !== 'string' || !/^\d{13}\.[a-f0-9]{64}$/.test(csrf)) return false;
    const inicio = Number(csrf.slice(0, 13));
    return inicio <= ahora && ahora - inicio < (tipo === 'sesion' ? ABSOLUTA : RETO) * 1000
        && timingSafeEqual(Buffer.from(csrf), Buffer.from(crearCsrf(origen, tipo, token, inicio)));
}

async function entradaPlataforma(request, tipo, csrf) {
    const { origen } = await exigirEntradaPlataforma(request);
    const token = leerCookie(request.headers, opcionesCookie(origen, tipo).name);
    return {
        origen, token, ip: obtenerIpCliente(request),
        prueba: validarCsrf(origen, tipo, token, csrf)
    };
}

function cifrarFactor(actor, semilla) {
    const iv = randomBytes(12);
    const cifrador = createCipheriv('aes-256-gcm', clavesPlataforma().factor, iv);
    cifrador.setAAD(Buffer.from('panel:v1:' + actor));
    const cifrado = Buffer.concat([cifrador.update(semilla, 'ascii'), cifrador.final()]);
    return 'v1.' + Buffer.concat([iv, cifrador.getAuthTag(), cifrado]).toString('base64url');
}

function verificarFactor(actor, factor, codigo, ultimoPaso, ahora) {
    if (typeof codigo !== 'string' || !/^\d{6}$/.test(codigo)) return null;
    if (!factor.startsWith('v1.')) throw new Error('Versión de factor desconocida.');
    const bytes = Buffer.from(factor.slice(3), 'base64url');
    const lector = createDecipheriv('aes-256-gcm', clavesPlataforma().factor, bytes.subarray(0, 12));
    lector.setAAD(Buffer.from('panel:v1:' + actor));
    lector.setAuthTag(bytes.subarray(12, 28));
    const secret = Buffer.concat([lector.update(bytes.subarray(28)), lector.final()]).toString('ascii');
    const resultado = verifySync({
        secret, token: codigo, epoch: Math.floor(ahora / 1000), epochTolerance: 0,
        afterTimeStep: ultimoPaso == null ? undefined : Number(ultimoPaso)
    });
    return resultado.valid ? resultado.timeStep : null;
}

function sesionVigente(sesion, ahora, reciente) {
    if (!sesion || sesion.revocada_en !== null || !(sesion.mfa_en instanceof Date)
        || !(sesion.actividad_en instanceof Date)) return false;
    const edad = ahora - sesion.mfa_en;
    const inactiva = ahora - sesion.actividad_en;
    return edad >= 0 && edad < (reciente ? RECIENTE : ABSOLUTA) * 1000
        && inactiva >= 0 && inactiva < INACTIVIDAD * 1000;
}

module.exports = {
    RETO, aleatorio, esToken, resumen, opcionesCookie, leerCookie, crearCsrf, validarCsrf,
    entradaPlataforma, cifrarFactor, verificarFactor, sesionVigente
};
