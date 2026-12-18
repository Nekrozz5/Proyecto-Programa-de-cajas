const { bolivianosACentavos, proporcionRedondeadaCentavos } = require('../../lib/dinero');

function errorSupervisor(status, mensaje) {
    return Object.assign(new Error(mensaje), { status });
}

function validarPinSupervisor(pin) {
    if (typeof pin !== 'string' || !/^\d{6,8}$/.test(pin)) {
        throw errorSupervisor(422, 'El PIN de aprobación debe tener de 6 a 8 dígitos.');
    }
}

function validarAutorizacionId(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
        throw errorSupervisor(422, 'Identificador de autorización inválido.');
    }
}

// Se puede comparar aun si el catálogo cambió después de confirmar la venta.
function solicitudDescuento({ claveVenta, items, metodoPago, montoRecibido, cambioEntregado,
    canalVenta, datosEntrega, referenciaExterna, descripcion, opcionesExtra: opciones }) {
    if (!claveVenta || opciones.origen_offline) {
        throw errorSupervisor(422, 'La aprobación requiere conexión y una clave de venta.');
    }
    const motivo = typeof opciones.motivoDescuento === 'string' && opciones.motivoDescuento.trim();
    if (!motivo) throw errorSupervisor(422, 'Indica el motivo del descuento.');
    const descuento = bolivianosACentavos(opciones.descuentoTotal ?? opciones.descuento);
    // Vincula las cantidades y opciones originales incluso antes de volver a liquidar las líneas.
    const lineas = items.map(({ productoId, cantidad, modificadores }) => {
        if (productoId == null || cantidad == null || !Array.isArray(modificadores ?? [])) {
            throw errorSupervisor(422, 'Revisa los productos, cantidades y opciones de la venta.');
        }
        return [productoId, cantidad, modificadores ?? []];
    });
    const contenido = [
        lineas, descuento, motivo, metodoPago, montoRecibido, cambioEntregado, opciones.pagos,
        opciones.montoEfectivo, opciones.montoQr, opciones.referenciaQr, canalVenta, datosEntrega,
        referenciaExterna, descripcion, opciones.tipoComprobante ?? 'recibo', opciones.clienteNitCi,
        opciones.clienteRazonSocial, opciones.clienteTipoDocumento, opciones.clienteComplemento,
        opciones.clienteCorreo, opciones.clienteExcepcionIdentificacion
    ];
    return { claveVenta, descuento, motivo, contenido };
}

function validarDescuentoExcepcional(solicitud, { brutoCentavos, itemsProcesados }) {
    const { descuento } = solicitud;
    if (descuento <= proporcionRedondeadaCentavos(brutoCentavos, 15, 100) || descuento >= brutoCentavos) {
        throw errorSupervisor(422, 'La aprobación exige un descuento superior al 15 % y un neto positivo.');
    }
    const catalogo = itemsProcesados.map(item => [
        item.productoId, item.cantidad, item.precioUnitario, item.subtotal,
        item.modificadoresDetalle.map(m => [m.modificadorOpcionId, m.precioAdicional]).sort(),
        item.componentesDetalleCombo.map(c => [c.componenteProductoId, c.cantidadUnitaria]).sort()
    ]);
    return { ...solicitud, brutoCentavos, catalogo };
}

module.exports = {
    errorSupervisor, validarPinSupervisor, validarAutorizacionId, solicitudDescuento, validarDescuentoExcepcional
};
