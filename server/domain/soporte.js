const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONSULTAS = ['listar', 'detalle', 'internos'];
const LOCALES = ['listar', 'detalle', 'crear', 'comentar', 'cerrar', 'reabrir'];
const CENTRALES = ['listar', 'detalle', 'internos', 'asignar', 'nota', 'responder', 'cerrar', 'reabrir'];

function esConsulta(tipo) {
    return CONSULTAS.includes(tipo);
}

function permisosPanel(tipo) {
    const permisos = ['soporte.leer'];
    if (!esConsulta(tipo)) permisos.push('soporte.gestionar');
    if (tipo === 'internos' || tipo === 'nota') permisos.push('soporte.interno');
    return permisos;
}

function uuid(valor, tenant = false) {
    return typeof valor === 'string' && UUID.test(valor) && (tenant || valor[14] === '4')
        ? valor.toLowerCase() : null;
}

const CREDENCIAL = /\b(?:contrase[nñ]a|password|passphrase|clave|p[ií]n|token|api[_ -]?key|secreto|pos_session|__Host-admicash_panel)\s*(?:[:=]|\bes\b)\s*\S|\bp[ií]n\s+\d{4,}|\bbearer\s+\S|-----BEGIN .*PRIVATE KEY-----/iu;

// Solo texto. El filtro cubre indicios comunes, no sustituye la advertencia
// al redactar. Nunca devolver en el error un fragmento del contenido rechazado.
function texto(valor, maximo) {
    if (typeof valor !== 'string' || valor.length > maximo * 2 || !valor.isWellFormed()) return null;
    const limpio = valor.replace(/\r\n?/g, '\n').trim();
    if (!limpio || [...limpio].length > maximo || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(limpio)
        || CREDENCIAL.test(limpio) || /data:[^,\s]*;base64,/iu.test(limpio)) {
        return null;
    }
    return limpio;
}

function validarSolicitud(tipo, datos, panel) {
    if (!(panel ? CENTRALES : LOCALES).includes(tipo) || !datos || typeof datos !== 'object'
        || ![Object.prototype, null].includes(Object.getPrototypeOf(datos))) return null;
    const campos = panel ? ['csrf'] : [];
    const entrada = {};
    if (panel && tipo !== 'listar') {
        campos.push('tenantId');
        entrada.tenantId = uuid(datos.tenantId, true);
        if (!entrada.tenantId) return null;
    }
    if (tipo !== 'listar' && tipo !== 'crear') {
        campos.push('casoId');
        entrada.casoId = uuid(datos.casoId);
        if (!entrada.casoId) return null;
    }
    if (esConsulta(tipo)) {
        campos.push('limite', 'cursor');
        entrada.limite = datos.limite === undefined ? 20 : datos.limite;
        if (!Number.isInteger(entrada.limite) || entrada.limite < 1 || entrada.limite > 50) return null;
        entrada.cursor = uuid(datos.cursor);
        if (datos.cursor != null && !entrada.cursor) return null;
    } else {
        campos.push('operacionId');
        entrada.operacionId = uuid(datos.operacionId);
        if (!entrada.operacionId) return null;
        if (tipo === 'crear') {
            campos.push('asunto');
            entrada.asunto = texto(datos.asunto, 120);
            if (!entrada.asunto || entrada.asunto.includes('\n')) return null;
        }
        if (['crear', 'comentar', 'nota', 'responder'].includes(tipo)) {
            campos.push('texto');
            entrada.texto = texto(datos.texto, 2000);
            if (!entrada.texto) return null;
        }
    }
    return Object.keys(datos).every(campo => campos.includes(campo)) ? entrada : null;
}

function permiteCambio(caso, tipo) {
    if (tipo === 'reabrir') return caso.estado === 'cerrado';
    return caso.estado === 'abierto' && (tipo !== 'asignar' || !caso.responsable);
}

module.exports = { esConsulta, permisosPanel, validarSolicitud, permiteCambio };
