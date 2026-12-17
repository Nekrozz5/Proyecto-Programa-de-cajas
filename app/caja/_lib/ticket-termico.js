const formatoImporte = new Intl.NumberFormat('es-BO', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: 'always'
});

const formatoCantidad = new Intl.NumberFormat('es-BO', { maximumFractionDigits: 4 });
const formatoFecha = new Intl.DateTimeFormat('es-BO', {
    timeZone: 'America/La_Paz',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
});

function importe(valor) {
    return valor == null ? null : formatoImporte.format(valor);
}

function referencia(etiqueta, id) {
    return id == null ? null : `${etiqueta} #${id}`;
}

// Los importes ya vienen conciliados por la consulta. Aquí solo se presentan.
function prepararTicketTermico(ticket, nombreNegocioActual) {
    return {
        copia: ticket.ejemplar === 'copia',
        negocio: nombreNegocioActual?.trim() || null,
        recibo: referencia('Recibo', ticket.nroReciboInterno),
        movimiento: referencia('Movimiento', ticket.movimientoId),
        turno: referencia('Turno', ticket.cajaId),
        estacion: referencia('Estación', ticket.cajaFisicaId),
        operador: referencia('Operador', ticket.operadorId),
        canal: { local: 'Mostrador', mototaxi: 'Mototaxi' }[ticket.canalVenta] ?? null,
        fechaHora: ticket.fechaHora,
        fechaLocal: formatoFecha.format(new Date(ticket.fechaHora)),
        lineas: ticket.items.map(linea => ({
            id: linea.detalleId,
            concepto: referencia('Producto', linea.productoId) ?? referencia('Línea', linea.detalleId),
            cantidad: formatoCantidad.format(linea.cantidad),
            precioUnitario: importe(linea.precioUnitario),
            subtotal: importe(linea.subtotal),
            modificadores: (linea.modificadores ?? []).map(opcion => ({
                nombre: opcion.nombre,
                adicional: importe(opcion.precioAdicional)
            }))
        })),
        bruto: importe(ticket.subtotalBruto),
        descuento: importe(ticket.descuentoTotal > 0 ? -ticket.descuentoTotal : ticket.descuentoTotal),
        total: importe(ticket.montoTotal),
        efectivo: ticket.metodoPago === 'qr' ? null : importe(ticket.montoEfectivo),
        qr: ticket.metodoPago === 'efectivo' ? null : importe(ticket.montoQr),
        recibido: importe(ticket.recibido),
        cambio: importe(ticket.cambio)
    };
}

module.exports = { prepararTicketTermico };
