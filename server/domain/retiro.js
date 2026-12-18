const { validarFormatoFechaYYYYMMDD } = require('./fechas');
const { bolivianosACentavos, centavosABolivianos } = require('../../lib/dinero');

function errorRetiro(status, mensaje) {
    return Object.assign(new Error(mensaje), { status });
}

function exigir(condicion, mensaje) {
    if (!condicion) throw errorRetiro(422, mensaje);
}

function diaLocal(dia) {
    exigir(typeof dia === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(dia), 'Usa una fecha local YYYY-MM-DD.');
    try {
        return validarFormatoFechaYYYYMMDD(dia);
    } catch {
        throw errorRetiro(422, 'La fecha local no existe.');
    }
}

function franja({ dia, desde, hasta }) {
    const hora = valor => typeof valor === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(valor);
    exigir(hora(desde) && hora(hasta) && desde < hasta, 'Indica una franja HH:mm creciente del mismo día.');
    return { dia: diaLocal(dia), desde, hasta };
}

function referenciaRetiro(valor) {
    exigir(typeof valor === 'string' && /^[a-f0-9]{12}$/i.test(valor.trim()), 'Referencia de retiro inválida.');
    return valor.trim().toUpperCase();
}

function identificador(valor) {
    exigir((typeof valor === 'number' || typeof valor === 'string') && /^[1-9]\d*$/.test(valor)
        && Number.isSafeInteger(Number(valor)), 'Identificador inválido.');
    return Number(valor);
}

function articulos(items) {
    exigir(Array.isArray(items) && items.length > 0 && items.length <= 100, 'Incluye entre 1 y 100 líneas.');
    return items.map(item => {
        const productoId = identificador(item?.productoId);
        const { cantidad, modificadores = [] } = item;
        exigir((typeof cantidad === 'string' || typeof cantidad === 'number')
            && /^\d{1,10}(?:\.\d{1,4})?$/.test(cantidad) && Number(cantidad) > 0,
            'Indica una cantidad positiva con hasta cuatro decimales.');
        exigir(Array.isArray(modificadores) && modificadores.length <= 50, 'Opciones inválidas.');
        const ids = modificadores.map(identificador).sort((a, b) => a - b);
        exigir(new Set(ids).size === ids.length, 'Hay opciones repetidas.');
        return { productoId, cantidad: Number(cantidad), modificadores: ids };
    });
}

function importe(valor) {
    if (valor == null) return null;
    try {
        return centavosABolivianos(bolivianosACentavos(valor));
    } catch {
        throw errorRetiro(422, 'Importe de cobro inválido. Revisa los centavos.');
    }
}

function pagoRetiro(datos) {
    const { metodoPago, referenciaQr, cotizacion, aceptarCambios = false } = datos;
    exigir(['efectivo', 'qr', 'mixto'].includes(metodoPago), 'Elige efectivo, QR o mixto.');
    exigir(typeof cotizacion === 'string' && /^[0-9a-f]{64}$/.test(cotizacion)
        && typeof aceptarCambios === 'boolean', 'Recupera la cotización antes de cobrar.');
    exigir(referenciaQr == null || (typeof referenciaQr === 'string' && referenciaQr.length <= 120
        && metodoPago !== 'efectivo'), 'Referencia QR inválida.');
    const montoEfectivo = importe(datos.montoEfectivo);
    const montoQr = importe(datos.montoQr);
    const montoRecibido = importe(datos.montoRecibido);
    const cambioEntregado = importe(datos.cambioEntregado);
    exigir(montoEfectivo != null && montoQr != null, 'Declara las porciones en efectivo y QR.');
    exigir(metodoPago !== 'qr' || (!montoRecibido && !cambioEntregado), 'El pago QR no tiene vuelto.');
    return {
        cajaId: identificador(datos.cajaId), cotizacion, aceptarCambios,
        pago: { metodoPago, montoEfectivo, montoQr, montoRecibido, cambioEntregado,
            referenciaQr: referenciaQr?.trim() || null }
    };
}

function operacionRetiro(tipo, datos) {
    exigir(typeof datos?.clave === 'string'
        && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(datos.clave),
        'Se requiere una clave UUID v4 por operación.');
    const campos = {
        reservar: ['dia', 'desde', 'hasta', 'items'],
        reprogramar: ['dia', 'desde', 'hasta'],
        listo: [],
        cancelar: ['motivo'],
        cobrar: ['cajaId', 'metodoPago', 'montoEfectivo', 'montoQr', 'montoRecibido',
            'cambioEntregado', 'referenciaQr', 'cotizacion', 'aceptarCambios']
    };
    exigir(Object.hasOwn(campos, tipo), 'Operación de retiro inválida.');
    const permitidos = ['clave', ...campos[tipo]];
    if (tipo !== 'reservar') permitidos.push('referencia', 'version');
    exigir(Object.keys(datos).every(campo => permitidos.includes(campo)), 'Campos no admitidos para el retiro.');
    const base = { tipo, clave: datos.clave.toLowerCase() };
    if (tipo === 'reservar') return { ...base, ...franja(datos), items: articulos(datos.items) };
    const pedido = { ...base, referencia: referenciaRetiro(datos.referencia), version: identificador(datos.version) };
    if (tipo === 'reprogramar') return { ...pedido, ...franja(datos) };
    if (tipo === 'cobrar') return { ...pedido, ...pagoRetiro(datos) };
    if (tipo === 'cancelar') {
        const motivo = typeof datos.motivo === 'string' ? datos.motivo.trim() : '';
        exigir(motivo.length >= 3 && motivo.length <= 250, 'Indica un motivo de cancelación de 3 a 250 caracteres.');
        return { ...pedido, motivo };
    }
    return pedido;
}

function siguienteEstado(pedido, operacion) {
    if (pedido.version !== operacion.version) throw errorRetiro(409, 'El pedido cambió. Recarga su detalle.');
    const transiciones = {
        reservado: { reprogramar: 'reservado', listo: 'listo', cancelar: 'cancelado' },
        listo: { cobrar: 'retirado', cancelar: 'cancelado' }
    };
    const estado = transiciones[pedido.estado]?.[operacion.tipo];
    if (!estado) throw errorRetiro(409, 'El estado del pedido no permite esta operación.');
    return estado;
}

// Solo se guardan los datos comerciales visibles del catálogo. Nunca costos ni recetas.
function resumenCotizacion({ brutoCentavos, itemsProcesados }) {
    exigir(brutoCentavos > 0, 'El pedido debe tener un total positivo.');
    return {
        total: centavosABolivianos(brutoCentavos),
        lineas: itemsProcesados.map(it => ({
            productoId: Number(it.productoId), nombre: it.nombre, cantidad: it.cantidad,
            precioUnitario: it.precioUnitario, subtotal: it.subtotal,
            opciones: it.modificadoresDetalle.map(op => ({
                id: Number(op.modificadorOpcionId), nombre: op.nombre, precioAdicional: op.precioAdicional
            })).sort((a, b) => a.id - b.id)
        }))
    };
}

function itemsGuardados(lineas) {
    return lineas.map(({ productoId, cantidad, opciones }) => ({
        productoId, cantidad, modificadores: opciones.map(op => op.id)
    }));
}

module.exports = {
    errorRetiro, diaLocal, referenciaRetiro, operacionRetiro, siguienteEstado, resumenCotizacion, itemsGuardados
};
