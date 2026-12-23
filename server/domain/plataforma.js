const ESTADOS = ['activo', 'suspendido', 'migrando', 'error', 'archivado'];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function esId(valor) {
    return typeof valor === 'string' && UUID.test(valor);
}

function esFecha(valor) {
    if (typeof valor !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(valor)) return false;
    const fecha = new Date(valor + 'T00:00:00Z');
    return Number.isFinite(fecha.getTime()) && fecha.toISOString().startsWith(valor);
}

function camposValidos(datos, campos) {
    return datos && typeof datos === 'object' && !Array.isArray(datos)
        && Object.keys(datos).every(clave => clave === 'csrf' || campos.includes(clave));
}

function limiteValido(limite) {
    return Number.isInteger(limite) && limite >= 1 && limite <= 100;
}

function filtrosNegocios(datos) {
    if (!camposValidos(datos, ['estado', 'busqueda', 'limite', 'cursor'])) return null;
    const { estado = null, busqueda = '', limite = 25, cursor = null } = datos;
    if (!limiteValido(limite) || (estado !== null && !ESTADOS.includes(estado))
        || typeof busqueda !== 'string' || busqueda.length > 100 || busqueda.includes('\0')
        || (cursor !== null && (typeof cursor !== 'string' || !/^[a-z0-9-]{1,63}$/i.test(cursor)))) return null;
    return { estado, busqueda: busqueda.trim(), limite, cursor };
}

function filtroFicha(datos) {
    if (!camposValidos(datos, ['tenantId']) || !esId(datos.tenantId)) return null;
    return { tenantId: datos.tenantId };
}

function filtrosAuditoria(datos) {
    if (!camposValidos(datos, ['desde', 'hasta', 'actor', 'destino', 'limite', 'cursor'])) return null;
    const { desde = null, hasta = null, actor = null, destino = null, limite = 25, cursor = null } = datos;
    if (!limiteValido(limite) || ![actor, destino, cursor].every(id => id === null || esId(id))
        || (desde !== null && !esFecha(desde)) || (hasta !== null && !esFecha(hasta))
        || (desde && hasta && desde > hasta)) return null;
    return { desde, hasta, actor, destino, limite, cursor };
}

function resumenEstados(cantidades) {
    const totales = Object.fromEntries(ESTADOS.map(estado => [estado, cantidades?.[estado] ?? 0]));
    return { total: Object.values(totales).reduce((suma, n) => suma + n, 0), totales };
}

function resumenNegocio(fila) {
    return {
        tenantId: fila.tenant_id, nombre: fila.nombre, slug: fila.slug,
        estado: fila.estado, version: fila.schema_version, preparacion: fila.preparacion
    };
}

function fichaNegocio(fila) {
    // El registro acredita una fecha de generación. No contiene ensayos de restauración.
    const fecha = fila.ultimo_backup_exitoso?.toISOString() ?? null;
    return {
        ...resumenNegocio(fila),
        ultimaCopia: { estado: fecha ? 'registrada' : 'sin_registro', fecha, verificacion: 'sin_evidencia' }
    };
}

// Las columnas de texto del historial también admiten eventos anteriores o
// externos al escritor de la aplicación. Nunca devolver texto libre de esas filas.
// Catálogo de lectura. Incluye inserciones directas sin ampliar los permisos de los escritores.
const OPERACIONES_PUBLICAS = new Set([
    'alta', 'renovar_alta', 'preparar', 'inscribir', 'ingreso', 'factor', 'confirmar',
    'recuperar', 'sesion', 'cerrar', 'cerrar_todas', 'cambiar_password', 'bloquear',
    'negocios.leer', 'auditoria.leer',
    'planes.leer', 'planes.versionar', 'planes.asignar',
    'suscripciones.leer', 'suscripciones.resumen', 'suscripciones.gestionar', 'cupos.leer',
    'cobros.registrar', 'cobros.consultar', 'cobros.resumen',
    'altas.opciones', 'altas.revisar', 'altas.confirmar', 'altas.consultar', 'altas.reanudar',
    'altas.procesar', 'altas.propietario', 'altas.vigencia',
    'invitaciones.consultar', 'invitaciones.emitir', 'invitaciones.reenviar', 'invitaciones.revocar',
    'soporte.local.listar', 'soporte.local.detalle', 'soporte.local.crear', 'soporte.local.comentar',
    'soporte.local.cerrar', 'soporte.local.reabrir',
    'soporte.panel.listar', 'soporte.panel.detalle', 'soporte.panel.internos', 'soporte.panel.asignar',
    'soporte.panel.nota', 'soporte.panel.responder', 'soporte.panel.cerrar', 'soporte.panel.reabrir'
]);
const MOTIVOS = new Set(['ok', 'entrada', 'prueba', 'credencial', 'permiso', 'limite', 'vigencia', 'servicio', 'custodia']);

function resumenEvento(fila) {
    return {
        id: fila.id, instante: fila.instante.toISOString(), actor: fila.actor, destino: fila.destino,
        operacion: OPERACIONES_PUBLICAS.has(fila.operacion) ? fila.operacion : 'otra',
        resultado: fila.resultado, motivo: MOTIVOS.has(fila.motivo) ? fila.motivo : 'otro',
        correlacion: fila.correlacion
    };
}

module.exports = { filtrosNegocios, filtroFicha, filtrosAuditoria, resumenEstados, resumenNegocio, fichaNegocio, resumenEvento };
