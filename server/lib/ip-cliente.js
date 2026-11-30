const { isIP } = require('node:net');

const CABECERAS_VALIDAS = new Set(['x-forwarded-for', 'cf-connecting-ip', 'x-real-ip']);
let avisoCabeceraInvalidaEmitido = false;

function obtenerIpCliente(request, env = process.env) {
    if (env.TRUST_PROXY !== 'true') return 'default';

    const cabecera = env.CLIENT_IP_HEADER ?? 'x-forwarded-for';
    if (!CABECERAS_VALIDAS.has(cabecera)) {
        if (!avisoCabeceraInvalidaEmitido) {
            avisoCabeceraInvalidaEmitido = true;
            console.warn('[Seguridad] CLIENT_IP_HEADER no reconocido. Se usará la clave de IP default.');
        }
        return 'default';
    }

    const valor = request.headers.get(cabecera) ?? '';
    // El ALB añade la IP del cliente al final de X-Forwarded-For.
    const candidato = cabecera === 'x-forwarded-for'
        ? valor.slice(valor.lastIndexOf(',') + 1)
        : valor;
    const ip = candidato.trim();
    return isIP(ip) ? ip.toLowerCase() : 'default';
}

module.exports = { obtenerIpCliente };
