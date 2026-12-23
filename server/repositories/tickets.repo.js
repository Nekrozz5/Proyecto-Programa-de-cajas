const { getQuery } = require('./db');
const { sedeOperacion } = require('./sucursales.repo');
const { bolivianosACentavos, centavosABolivianos, sumarCentavos } = require('../../lib/dinero');

function idValido(id) {
    return (typeof id === 'number' || (typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id)))
        && Number.isSafeInteger(Number(id)) && Number(id) > 0;
}

// Las filas de pago son la fuente de las porciones. La cabecera debe corroborarlas.
function conciliarPagos(venta, neto) {
    let efectivo = 0;
    let qr = 0;
    for (const pago of venta.pagos ?? []) {
        const importe = bolivianosACentavos(pago.monto);
        if (importe <= 0) return null;
        if (pago.metodo === 'efectivo' && !efectivo) efectivo = importe;
        else if (pago.metodo === 'qr' && !qr) qr = importe;
        else return null;
    }
    const metodoPago = efectivo && qr ? 'mixto' : efectivo ? 'efectivo' : 'qr';
    if (metodoPago !== venta.metodo_pago || sumarCentavos(efectivo, qr) !== neto
        || efectivo !== bolivianosACentavos(venta.monto_efectivo)
        || qr !== bolivianosACentavos(venta.monto_qr)) return null;

    const recibido = venta.monto_recibido == null ? null : bolivianosACentavos(venta.monto_recibido);
    const cambio = venta.cambio == null ? null : bolivianosACentavos(venta.cambio);
    if (!efectivo && (recibido !== null || cambio > 0)) return null;
    if (recibido !== null && (cambio === null || recibido - cambio !== efectivo)) return null;

    return {
        metodoPago,
        montoEfectivo: centavosABolivianos(efectivo),
        montoQr: centavosABolivianos(qr),
        recibido: recibido === null ? null : centavosABolivianos(recibido),
        cambio: recibido === null ? null : centavosABolivianos(cambio)
    };
}

function componerTicket(venta, ejemplar) {
    if (!venta.items?.length || !idValido(venta.caja_id) || !idValido(venta.usuario_id)
        || (venta.caja_fisica_id !== null && !idValido(venta.caja_fisica_id))
        || (venta.nro_recibo_interno !== null && !idValido(venta.nro_recibo_interno))) return null;

    const bruto = bolivianosACentavos(venta.subtotal_bruto);
    const descuento = bolivianosACentavos(venta.descuento_total);
    const neto = bolivianosACentavos(venta.monto);
    if (neto <= 0 || bruto - descuento !== neto) return null;
    const cobro = conciliarPagos(venta, neto);
    if (!cobro) return null;

    let suma = 0;
    const items = [];
    for (const linea of venta.items) {
        const cantidad = Number(linea.cantidad);
        if (!idValido(linea.id) || (linea.productoId !== null && !idValido(linea.productoId))
            || !(cantidad > 0) || !/^\d+(\.\d{1,4})?$/.test(linea.cantidad)
            || cantidad > Number.MAX_SAFE_INTEGER / 10000) return null;
        const subtotal = bolivianosACentavos(linea.subtotal);
        suma = sumarCentavos(suma, subtotal);
        items.push({
            detalleId: linea.id,
            productoId: linea.productoId,
            cantidad,
            precioUnitario: centavosABolivianos(bolivianosACentavos(linea.precioUnitario)),
            subtotal: centavosABolivianos(subtotal),
            modificadores: (linea.modificadores ?? []).map(opcion => ({
                nombre: opcion.nombre,
                precioAdicional: centavosABolivianos(bolivianosACentavos(opcion.precioAdicional))
            }))
        });
    }
    if (suma !== bruto) return null;

    return {
        ejemplar,
        movimientoId: venta.id,
        nroReciboInterno: venta.nro_recibo_interno,
        cajaId: venta.caja_id,
        cajaFisicaId: venta.caja_fisica_id,
        operadorId: venta.usuario_id,
        fechaHora: venta.fecha_hora.toISOString(),
        origenOffline: venta.origen_offline,
        sincronizadoEn: venta.sincronizado_en?.toISOString() ?? null,
        canalVenta: venta.canal_venta,
        items,
        subtotalBruto: centavosABolivianos(bruto),
        descuentoTotal: centavosABolivianos(descuento),
        montoTotal: centavosABolivianos(neto),
        ...cobro
    };
}

// Una sola instantánea de la venta autorizada. Cada colección se agrega por
// separado para que ni los pagos ni las opciones multipliquen los subtotales.
async function obtenerTicketVenta(movimientoId, usuario, ejemplar = 'copia') {
    await sedeOperacion(usuario?.id ?? null);
    if (!idValido(movimientoId) || !idValido(usuario?.id) || !usuario.tenantId
        || !['original', 'copia'].includes(ejemplar)) return null;

    const venta = await getQuery(`
        SELECT m.id, m.nro_recibo_interno, m.caja_id, c.caja_fisica_id, m.usuario_id,
               m.fecha_hora, m.origen_offline, m.sincronizado_en, m.canal_venta,
               m.subtotal_bruto::text, m.descuento_total::text, m.monto::text,
               m.metodo_pago, m.monto_efectivo::text, m.monto_qr::text,
               -- En v19 algunos billetes incluían efectivo personal. Omitir
               -- el par recibido/vuelto solo si explica exactamente el exceso.
               CASE WHEN anterior.venta_id IS NULL THEN m.monto_recibido::text END AS monto_recibido,
               CASE WHEN anterior.venta_id IS NULL THEN m.cambio::text END AS cambio,
               (SELECT json_agg(json_build_object('metodo', p.metodo_pago, 'monto', p.monto::text))
                  FROM movimientos_pagos p WHERE p.movimiento_id = m.id) AS pagos,
               (SELECT json_agg(json_build_object(
                    'id', d.id::text, 'productoId', d.producto_id::text, 'cantidad', d.cantidad::text,
                    'precioUnitario', d.precio_unitario::text, 'subtotal', d.subtotal::text,
                    'modificadores', (
                        SELECT json_agg(json_build_object(
                            'nombre', COALESCE(NULLIF(btrim(o.nombre), ''),
                                'Opción #' || COALESCE(o.modificador_opcion_id, o.id)),
                            'precioAdicional', o.precio_adicional::text
                        ) ORDER BY o.id)
                        FROM detalle_movimientos_modificadores o WHERE o.detalle_movimiento_id = d.id
                    )
                ) ORDER BY d.id)
                FROM detalle_movimientos d WHERE d.movimiento_id = m.id) AS items
        FROM movimientos m
        LEFT JOIN propinas anterior ON anterior.venta_id = m.id AND anterior.medio = 'efectivo'
            AND m.monto_recibido - m.cambio = m.monto_efectivo + anterior.importe
        JOIN cajas c ON c.id = m.caja_id AND c.estado = 'abierta'
        JOIN usuarios u ON u.id = $2 AND u.tenant_id = $3 AND u.activo = 1 AND u.rol = $4
        WHERE m.id = $1 AND m.tipo = 'ingreso' AND m.categoria_contable = 'venta'
          AND m.estado = 'completado' AND isfinite(m.fecha_hora)
          AND (m.canal_venta IS NULL OR m.canal_venta IN ('local', 'mototaxi'))
          AND (u.rol IN ('admin', 'propietario')
               OR (u.rol = 'user' AND c.usuario_id = u.id AND m.usuario_id = u.id))
          AND ($5 = 'copia' OR (m.usuario_id = u.id AND NOT m.origen_offline))
    `, [movimientoId, usuario.id, usuario.tenantId, usuario.rol, ejemplar]);
    if (!venta) return null;
    try {
        return componerTicket(venta, ejemplar);
    } catch {
        // Un decimal fuera de escala o una fecha no representable impiden imprimir.
        return null;
    }
}

module.exports = { obtenerTicketVenta };
