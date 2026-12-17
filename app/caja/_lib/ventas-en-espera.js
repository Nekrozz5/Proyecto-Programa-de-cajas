import {
    bolivianosACentavos,
    centavosABolivianos,
    proporcionRedondeadaCentavos,
    sumarCentavos
} from '../../../lib/dinero.js';

const VERSION = 1;
// Valores provisionales de la fase 01. El plazo solo vence el control de edición.
export const CONTROL_MS = 60_000;
export const MAX_BORRADORES = 10;
export const CAMPOS_AMBITO = Object.freeze([
    'tenantId', 'deviceId', 'cajaFisicaId', 'usuarioId', 'cajaId', 'vecesReabierta'
]);

function exigir(condicion, mensaje = 'El contenido del borrador es inválido.') {
    if (!condicion) throw new Error(mensaje);
}

function esUUID(valor) {
    return typeof valor === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(valor);
}

function esId(valor) {
    return Number.isSafeInteger(valor) && valor > 0;
}

// La integración debe acreditar sesión, permiso, terminal y apertura vigentes.
// Esas comprobaciones no se deducen de datos persistidos en el navegador.
export function ambitoEspera(identidad) {
    exigir(identidad?.verificado === true && identidad.turnoAbierto === true,
        'Verifica la sesión, la terminal y el turno abierto.');
    const { tenantId, deviceId, cajaFisicaId, usuarioId, cajaId, vecesReabierta } = identidad;
    exigir(typeof tenantId === 'string' && tenantId.length > 0 && tenantId.trim() === tenantId &&
        [deviceId, cajaFisicaId, usuarioId, cajaId].every(esId) &&
        Number.isSafeInteger(vecesReabierta) && vecesReabierta >= 0,
        'Falta la identidad completa del borrador.');
    return { tenantId, deviceId, cajaFisicaId, usuarioId, cajaId, vecesReabierta };
}

function cantidadEscalada({ cantidad, cantidadTexto }) {
    const partes = typeof cantidad === 'number' && /^(\d+)(?:\.(\d{1,4}))?$/.exec(String(cantidad));
    exigir(partes && cantidad > 0, 'Cantidad inválida.');
    const unidades = Number(partes[1] + (partes[2] || '').padEnd(4, '0'));
    exigir(esId(unidades) && unidades / 10000 === cantidad, 'Cantidad fuera de escala.');
    if (cantidadTexto !== undefined) {
        exigir(cantidadTexto === String(cantidad), 'Finaliza la edición de la cantidad antes de guardar.');
    }
    return unidades;
}

// Proyección explícita del carrito. Precios de referencia en Bs. Al reanudar
// se deben comprobar catálogo, disponibilidad, rol, tope y motivo del descuento.
function contenidoEspera(carrito, descuentoVenta) {
    exigir(Array.isArray(carrito) && carrito.length > 0, 'Se requiere un carrito con productos.');
    const variantes = new Set();
    let subtotal = 0;
    const lineas = Array.from(carrito, item => {
        exigir(esId(item?.productoId) && Array.isArray(item.modificadores));
        const cantidad = cantidadEscalada(item);
        const base = bolivianosACentavos(item.precioBase);
        let unitario = base;
        const opciones = new Set();
        const modificadores = Array.from(item.modificadores, opcion => {
            exigir(esId(opcion?.id) && !opciones.has(opcion.id));
            opciones.add(opcion.id);
            const adicional = bolivianosACentavos(opcion.precio_adicional, { permitirNegativos: true });
            unitario = sumarCentavos(unitario, adicional);
            return { id: opcion.id, precio_adicional: centavosABolivianos(adicional) };
        }).sort((a, b) => a.id - b.id);
        exigir(unitario >= 0 && (item.precio === undefined || bolivianosACentavos(item.precio) === unitario));
        const variante = [item.productoId, ...modificadores.map(opcion => opcion.id)].join('_');
        exigir(!variantes.has(variante), 'Hay líneas duplicadas en el carrito.');
        variantes.add(variante);
        subtotal = sumarCentavos(subtotal, proporcionRedondeadaCentavos(unitario, cantidad, 10000));
        return {
            productoId: item.productoId, cantidad: item.cantidad,
            precioBase: centavosABolivianos(base), modificadores
        };
    });
    const descuento = bolivianosACentavos(descuentoVenta === '' ? 0 : descuentoVenta, { permitirComa: true });
    exigir(descuento < subtotal, 'El neto debe ser positivo.');
    return { lineas, descuentoPropuesto: centavosABolivianos(descuento) };
}

// Solo compara contra objetos reconstruidos de forma acotada. Rechaza también
// campos extra, huecos y tipos no canónicos sin serializar registros ajenos.
function coincide(dato, esperado) {
    if (esperado === null || typeof esperado !== 'object') return dato === esperado;
    if (!dato || typeof dato !== 'object' || Array.isArray(dato) !== Array.isArray(esperado)) return false;
    const claves = Object.keys(esperado);
    return Object.keys(dato).length === claves.length &&
        claves.every(clave => Object.hasOwn(dato, clave) && coincide(dato[clave], esperado[clave]));
}

function esInstante(valor) {
    return Number.isSafeInteger(valor) && valor >= 0 && valor <= 8_640_000_000_000_000;
}

function intentoValido(intento, id) {
    return esUUID(intento?.claveVenta) && intento.claveVenta !== id &&
        ['linea', 'cola'].includes(intento.via) &&
        typeof intento.huella === 'string' && /^[a-f0-9]{64}$/.test(intento.huella);
}

function esMovimiento(id) {
    return esId(id) || (typeof id === 'string' && /^[1-9]\d*$/.test(id));
}

export function esEditable(fila) {
    return ['en_espera', 'reclamado', 'reanudado'].includes(fila?.estado);
}

function registroValido(fila, ambito) {
    if (fila?.version !== VERSION || !esUUID(fila.id) || !coincide(fila.ambito, ambito)) return false;
    const { id, revision, estado, creadoEn, editadoEn, modificadoEn, control, contenido } = fila;
    if (!esId(revision) || ![creadoEn, editadoEn, modificadoEn].every(esInstante) ||
        creadoEn > editadoEn || editadoEn > modificadoEn) return false;
    if (revision === 1 && creadoEn !== modificadoEn) return false;
    const esperado = {
        version: VERSION, id, ambito, revision, estado, creadoEn, editadoEn, modificadoEn,
        control: null, contenido: null
    };
    if (estado === 'descartado') return revision > 1 && coincide(fila, esperado);
    if (['en_revision', 'confirmado', 'transferido'].includes(estado)) {
        if (revision < 4 || !intentoValido(fila.intento, id)) return false;
        const { claveVenta, via, huella } = fila.intento;
        esperado.intento = { claveVenta, via, huella };
        if (estado !== 'en_revision') {
            esperado.movimientoId = fila.movimientoId;
            return revision > 4 && (estado === 'confirmado' ? esMovimiento(fila.movimientoId)
                : via === 'cola' && fila.movimientoId === null) && coincide(fila, esperado);
        }
    } else if (estado === 'reclamado' || estado === 'reanudado') {
        if (!esUUID(control?.pestanaId) || !esInstante(control.venceEn) ||
            revision < (estado === 'reclamado' ? 2 : 3)) return false;
        esperado.control = { pestanaId: control.pestanaId, venceEn: modificadoEn + CONTROL_MS };
    } else if (estado !== 'en_espera') return false;
    try {
        esperado.contenido = contenidoEspera(contenido.lineas, contenido.descuentoPropuesto);
        return coincide(fila, esperado);
    } catch {
        return false;
    }
}

export function seleccionarBorradores(filas, identidad) {
    const ambito = ambitoEspera(identidad);
    return filas.filter(fila => registroValido(fila, ambito) && esEditable(fila));
}

// Comparar la solicitud completa sin duplicar datos de entrega, pago o factura.
export async function huellaVenta(payload) {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function evidenciaRespuesta(claveVenta, respuesta) {
    const venta = respuesta?.data?.venta;
    if (respuesta?.ok !== true || venta?.claveVenta !== claveVenta || !esMovimiento(venta?.movimientoId)) return null;
    return { claveVenta, movimientoId: venta.movimientoId };
}

// La ausencia de una fila nunca demuestra que no se cobró.
export async function buscarEvidencia(fila, movimientos, tickets) {
    const { claveVenta, via, huella } = fila.intento;
    const { tenantId, usuarioId, cajaId } = fila.ambito;
    const mismoOrigen = (usuario, caja) => String(usuario) === String(usuarioId) && String(caja) === String(cajaId);
    if (via === 'linea') {
        const venta = movimientos.find(m => m.clave_venta === claveVenta);
        if (!venta || !mismoOrigen(venta.usuario_id, venta.caja_id) || venta.tipo !== 'ingreso' ||
            venta.categoria_contable !== 'venta' || !['completado', 'anulado'].includes(venta.estado) ||
            venta.origen_offline || !esMovimiento(venta.id)) return null;
        return { claveVenta, movimientoId: venta.id };
    }
    const ticket = tickets.find(t => t.claveVenta === claveVenta);
    const payload = ticket?.payload;
    if (!ticket || ticket.tenantId !== tenantId || !mismoOrigen(ticket.usuarioId, ticket.cajaId) ||
        !Number.isFinite(Date.parse(ticket.timestamp)) || payload?.claveVenta !== claveVenta ||
        !mismoOrigen(payload.usuarioId, payload.cajaId) || payload.origen_offline !== true ||
        (payload.tenantId != null && payload.tenantId !== tenantId) || await huellaVenta(payload) !== huella) return null;
    if (ticket.estado === 'sincronizada' && esMovimiento(ticket.movimientoId)) {
        return { claveVenta, movimientoId: ticket.movimientoId };
    }
    return ['pendiente', 'con_error'].includes(ticket.estado) ? { claveVenta, movimientoId: null } : null;
}

// Solo el dueño de la apertura puede ver las referencias. Para el arqueo
// basta con saber si el turno tiene algún impedimento en este perfil.
export function comprobarCierre(filas, turno) {
    const { tenantId, cajaId, vecesReabierta } = turno;
    exigir(typeof tenantId === 'string' && tenantId.trim() && esId(cajaId) &&
        Number.isSafeInteger(vecesReabierta) && vecesReabierta >= 0, 'No se pudo verificar la apertura del turno.');
    for (const fila of filas) {
        const origen = fila.ambito;
        if (origen?.tenantId !== tenantId || String(origen.cajaId) !== String(cajaId)) continue;
        const identidad = { ...origen, verificado: true, turnoAbierto: true };
        exigir(consultarBorrador(fila, identidad, fila.id), 'Hay datos de espera sin verificar. Revisa el almacenamiento.');
        exigir(fila.estado !== 'en_revision', 'Hay un cobro en revisión. Concilia la clave original antes del cierre.');
        exigir(origen.vecesReabierta !== vecesReabierta || !esEditable(fila),
            'Hay pedidos en espera. Resuélvelos o confirma cada descarte en el POS antes del cierre.');
    }
}

// La lectura individual incluye el comprobante de descarte para resolver
// respuestas perdidas. Nunca se reconstruye una identidad ausente.
export function consultarBorrador(fila, identidad, id) {
    const ambito = ambitoEspera(identidad);
    return fila?.id === id && registroValido(fila, ambito) ? fila : null;
}

// La decisión no modifica el original. Devolver la misma referencia significa
// que la operación ya quedó confirmada y no requiere otra escritura.
export function resolverCambio(actual, identidad, operacion, ahora, activos) {
    const ambito = ambitoEspera(identidad);
    const { tipo, id, revision, pestanaId, carrito, descuentoVenta, confirmado } = operacion;
    exigir(esUUID(id) && esUUID(pestanaId) && esInstante(ahora) && esInstante(ahora + CONTROL_MS),
        'Operación de espera inválida.');
    if (actual !== undefined) {
        exigir(consultarBorrador(actual, identidad, id), 'Borrador no disponible.');
    }
    if (tipo === 'guardar') {
        exigir(revision === 0, 'El alta requiere revisión cero.');
        const contenido = contenidoEspera(carrito, descuentoVenta);
        if (actual) {
            exigir(actual.revision === 1 && coincide(actual.contenido, contenido),
                'El identificador ya tiene otra revisión o contenido.');
            return actual;
        }
        exigir(Number.isSafeInteger(activos) && activos >= 0 && activos < MAX_BORRADORES,
            'Se alcanzó el límite de borradores en espera.');
        return {
            version: VERSION, id, ambito, revision: 1, estado: 'en_espera',
            creadoEn: ahora, editadoEn: ahora, modificadoEn: ahora, control: null, contenido
        };
    }

    exigir(actual && esId(revision), 'Borrador no disponible.');
    if (tipo === 'descartar' && confirmado === true && actual.estado === 'descartado' &&
        revision === actual.revision - 1) return actual;
    if (tipo === 'resolver') {
        const { claveVenta, movimientoId } = operacion;
        exigir(actual.intento && actual.intento.claveVenta === claveVenta &&
            (esMovimiento(movimientoId) || (movimientoId === null && actual.intento.via === 'cola')),
            'Falta la confirmación del cobro original.');
        if (['transferido', 'confirmado'].includes(actual.estado) && actual.revision === revision + 1) return actual;
        exigir(actual.estado === 'en_revision' && actual.revision === revision && esId(revision + 1),
            'Cambió la revisión del cobro.');
        return {
            ...actual, revision: revision + 1, modificadoEn: Math.max(ahora, actual.modificadoEn),
            estado: movimientoId === null ? 'transferido' : 'confirmado', movimientoId, contenido: null
        };
    }
    exigir(esEditable(actual), 'El borrador ya no admite cambios.');
    exigir(actual.estado !== 'descartado' && actual.revision === revision && esId(revision + 1),
        'La revisión cambió. Vuelve a leer el borrador.');
    exigir(ahora >= actual.modificadoEn, 'Verifica el reloj antes de modificar el borrador.');
    const siguiente = { ...actual, revision: revision + 1, modificadoEn: ahora };
    const { estado, control } = actual;
    const vigente = control && ahora < control.venceEn;
    const nuevoControl = { pestanaId, venceEn: ahora + CONTROL_MS };
    if (tipo === 'reclamar') {
        exigir(!vigente, 'El borrador está en uso.');
        return { ...siguiente, estado: 'reclamado', control: nuevoControl };
    }
    if (control) {
        exigir(vigente && control.pestanaId === pestanaId, 'Se requiere el control vigente del borrador.');
    }
    switch (tipo) {
        case 'iniciar_cobro': {
            const { claveVenta, via, huella } = operacion;
            const intento = { claveVenta, via, huella };
            exigir(estado === 'reanudado' && intentoValido(intento, id), 'Intento de cobro inválido.');
            return {
                ...siguiente, estado: 'en_revision', control: null, intento,
                contenido: contenidoEspera(carrito, descuentoVenta), editadoEn: ahora
            };
        }
        case 'renovar':
            exigir(control, 'Primero reclama el borrador.');
            return { ...siguiente, control: nuevoControl };
        case 'liberar':
            exigir(estado === 'reclamado', 'No hay una reclamación por liberar.');
            return { ...siguiente, estado: 'en_espera', control: null };
        case 'reanudar':
            exigir(estado === 'reclamado', 'Primero reclama el borrador.');
            return { ...siguiente, estado: 'reanudado', control: nuevoControl };
        case 'actualizar':
        case 'devolver':
            exigir(estado === 'reanudado', 'Primero reanuda el borrador.');
            return {
                ...siguiente, estado: tipo === 'devolver' ? 'en_espera' : estado,
                control: tipo === 'devolver' ? null : nuevoControl,
                contenido: contenidoEspera(carrito, descuentoVenta), editadoEn: ahora
            };
        case 'descartar':
            exigir(confirmado === true, 'Confirma el descarte.');
            return { ...siguiente, estado: 'descartado', contenido: null, control: null };
        default:
            throw new Error('Transición de borrador inválida.');
    }
}
