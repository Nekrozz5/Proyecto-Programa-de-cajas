const { limitesDePlan } = require('./cupos');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function camposExactos(datos, campos) {
    return datos && typeof datos === 'object' && !Array.isArray(datos)
        && Object.keys(datos).length === campos.length && campos.every(campo => Object.hasOwn(datos, campo));
}

function identificar(datos) {
    return camposExactos(datos, ['operacionId', 'csrf']) && typeof datos.operacionId === 'string'
        && uuid.test(datos.operacionId) ? { operacionId: datos.operacionId.toLowerCase() } : null;
}

// El registro valida la etiqueta DNS y su reserva antes de entrar al dominio.
function solicitud(datos, slug) {
    const campos = ['operacionId', 'csrf', 'nombre', 'slug', 'codigo', 'version', 'modalidad'];
    const prueba = datos.modalidad === 'prueba';
    if (prueba) campos.push('duracionDias');
    if (!camposExactos(datos, campos) || typeof datos.operacionId !== 'string' || !uuid.test(datos.operacionId)
        || typeof datos.nombre !== 'string' || !datos.nombre.trim() || datos.nombre.trim().length > 100
        || /[\u0000-\u001f\u007f]/.test(datos.nombre) || !datos.nombre.isWellFormed()
        || !['basico', 'estandar', 'premium'].includes(datos.codigo)
        || !Number.isInteger(datos.version) || datos.version < 1 || datos.version > 2147483647
        || (prueba ? !Number.isInteger(datos.duracionDias) || datos.duracionDias < 1 || datos.duracionDias > 365
            : datos.modalidad !== 'pago')) return null;
    const base = 'negocio_' + slug.replaceAll('-', '_');
    if (base.length > 63) return null;
    return {
        operacionId: datos.operacionId.toLowerCase(), nombre: datos.nombre.trim(), slug, base,
        codigo: datos.codigo, version: datos.version, diasPrueba: prueba ? datos.duracionDias : null,
        cupos: limitesDePlan(datos.codigo)
    };
}

function mismaSolicitud(fila, datos) {
    return fila.nombre === datos.nombre && fila.slug === datos.slug && fila.codigo === datos.codigo
        && fila.version === datos.version && fila.dias_prueba === datos.diasPrueba;
}

function progreso(fila) {
    return {
        operacionId: fila.operacion_id, tenantId: fila.tenant_id, nombre: fila.nombre, slug: fila.slug,
        codigo: fila.codigo, version: fila.version, cupos: { usuarios: fila.usuarios, terminales: fila.terminales },
        modalidad: fila.dias_prueba ? 'prueba' : 'pago', duracionDias: fila.dias_prueba,
        etapa: fila.etapa, intentos: fila.intentos, error: fila.error,
        actualizadaEn: fila.actualizada_en.toISOString(), inicio: fila.desde, vencimiento: fila.hasta
    };
}

module.exports = { camposExactos, identificar, solicitud, mismaSolicitud, progreso };
