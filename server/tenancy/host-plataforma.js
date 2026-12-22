const { timingSafeEqual } = require('node:crypto');

const ETIQUETA = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const SLUG_PANEL = 'panel';

class ErrorEntrada extends Error {
    constructor(status, mensaje = 'Solicitud no permitida.') {
        super(mensaje);
        this.status = status;
    }
}

function perfil(env) {
    const sufijo = env.TENANT_HOST_SUFFIX?.trim();
    if (env.TENANCY_MODE !== 'AWS_MULTI_TENANT' || !sufijo || sufijo.length > 251
        || !sufijo.split('.').every((parte) => ETIQUETA.test(parte))) {
        throw new ErrorEntrada(503, 'Servicio no disponible.');
    }
    const dominio = sufijo.toLowerCase();
    const local = dominio === 'localhost';
    if (local && env.NODE_ENV === 'production') throw new ErrorEntrada(503);
    const protocolo = local || dominio === 'pos.test' ? 'http' : 'https';
    const predeterminado = protocolo === 'https' ? '443' : '80';
    const puerto = local ? (env.PORT ?? '3000') : predeterminado;
    if (!/^[1-9]\d{0,4}$/.test(puerto) || Number(puerto) > 65535) throw new ErrorEntrada(503);
    return { sufijo: dominio, local, protocolo, puerto, predeterminado };
}

// No usar URL para analizar Host. Podría descartar credenciales, rutas o puertos vacíos.
function autoridad(valor, { sufijo, puerto, predeterminado }) {
    const partes = /^([a-z0-9.-]{1,253})(?::([1-9]\d{0,4}))?$/i.exec(valor || '');
    if (!partes || (partes[2] || predeterminado) !== puerto) throw new ErrorEntrada(400);
    const nombre = partes[1].toLowerCase();
    const slug = nombre.slice(0, -sufijo.length - 1);
    if (!nombre.endsWith(`.${sufijo}`) || !ETIQUETA.test(slug)) {
        throw new ErrorEntrada(400, 'El host no pertenece al dominio multi-negocio configurado.');
    }
    return { slug, host: puerto === predeterminado ? nombre : `${nombre}:${puerto}` };
}

function clasificarHost(headers, env = process.env) {
    const perfilHost = perfil(env);
    const { slug, host } = autoridad(headers.get('host'), perfilHost);
    const reenviado = headers.get('x-forwarded-host');
    const puerto = headers.get('x-forwarded-port');
    const proto = headers.get('x-forwarded-proto');
    const panel = slug === SLUG_PANEL;
    // Si el túnel omite X-Forwarded-Port, Next lo completa con PORT.
    // Solo se admite como dato de transporte. Host y Origin siguen usando HTTPS público.
    const puertoInterno = !panel && env.NODE_ENV === 'production' && perfilHost.protocolo === 'https'
        && env.TRUST_PROXY === 'true' && proto === 'https' && puerto === env.PORT
        && /^[1-9]\d{0,4}$/.test(puerto) && Number(puerto) <= 65535;
    if (headers.has('forwarded')
        || (reenviado !== null && autoridad(reenviado, perfilHost).host !== host)
        || (puerto !== null && puerto !== perfilHost.puerto && !puertoInterno)) {
        throw new ErrorEntrada(400);
    }
    const origen = `${perfilHost.protocolo}://${host}`;
    if (panel) {
        if (env.PANEL_HABILITADO !== 'true' || perfilHost.sufijo === 'pos.test') throw new ErrorEntrada(404);
        if (!coincideOrigen(env.PANEL_ORIGEN, origen, perfilHost)
            || (perfilHost.local && env.POS_E2E_BOUND_PORT !== perfilHost.puerto)) {
            throw new ErrorEntrada(503);
        }
        if (!perfilHost.local) {
            // El ingreso exclusivo debe sustituir esta cabecera y eliminar la del cliente.
            const clave = env.PANEL_PROXY_SECRET;
            const prueba = headers.get('x-panel-ingress');
            if (!/^[a-f0-9]{64}$/.test(clave)) throw new ErrorEntrada(503);
            if (!/^[a-f0-9]{64}$/.test(prueba) || !timingSafeEqual(Buffer.from(clave), Buffer.from(prueba))) {
                throw new ErrorEntrada(403);
            }
        }
    }
    if (proto !== null && proto !== perfilHost.protocolo) throw new ErrorEntrada(403);
    if (perfilHost.protocolo === 'https' && (env.TRUST_PROXY !== 'true' || proto !== 'https')) {
        throw new ErrorEntrada(403);
    }
    return { panel, slug, origen, perfilHost };
}

function coincideOrigen(valor, origen, perfilHost) {
    const prefijo = `${perfilHost.protocolo}://`;
    if (!valor?.startsWith(prefijo)) return false;
    try {
        return prefijo + autoridad(valor.slice(prefijo.length), perfilHost).host === origen;
    } catch {
        return false;
    }
}

function esLectura(method) {
    return method === 'GET' || method === 'HEAD';
}

function exigirOrigen({ headers, method }, entrada) {
    const origen = headers.get('origin');
    if (origen === null && esLectura(method)) return;
    if (!coincideOrigen(origen, entrada.origen, entrada.perfilHost)) throw new ErrorEntrada(403);
}

function esRutaPlataforma(pathname) {
    if (!pathname) return false;
    let ruta;
    try {
        ruta = decodeURIComponent(pathname);
    } catch {
        throw new ErrorEntrada(400);
    }
    return /^\/(?:api\/)?plataforma(?:\/|$)/i.test(ruta);
}

function rutaPeticion(request) {
    return request.nextUrl?.pathname || (request.url && new URL(request.url).pathname);
}

function exigirEntradaNegocio(request) {
    const entrada = clasificarHost(request.headers);
    if (entrada.panel || esRutaPlataforma(rutaPeticion(request))) throw new ErrorEntrada(404);
    exigirOrigen(request, entrada);
    return entrada;
}

function obtenerSlugDesdeHost(host) {
    const { slug } = autoridad(host, perfil(process.env));
    if (slug === SLUG_PANEL) throw new ErrorEntrada(404);
    return slug;
}

module.exports = {
    ErrorEntrada, ETIQUETA, SLUG_PANEL, clasificarHost, esLectura, esRutaPlataforma,
    exigirOrigen, exigirEntradaNegocio, obtenerSlugDesdeHost, rutaPeticion
};
