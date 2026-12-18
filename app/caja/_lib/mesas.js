import { bolivianosACentavos, centavosABolivianos, restarCentavos } from '@/lib/dinero';
import { claveLinea } from '../_hooks/useCarrito';

export function referenciaMesa({ cajaId, apertura, mesaId, cuentaId, version }) {
    return { cajaId, apertura, mesaId, cuentaId, version };
}

export function lineasParaGuardar(carrito) {
    return carrito.map(({ productoId, cantidad, modificadores }) => ({
        productoId, cantidad, modificadoresIds: modificadores.map(op => op.id)
    }));
}

export function carritoDeMesa(lineas) {
    return lineas.map(({ productoId, nombre, cantidad, opciones, precio }) => ({
        itemKey: claveLinea(productoId, opciones),
        productoId, nombre, cantidad, cantidadTexto: String(cantidad),
        modificadores: opciones, precio
    }));
}

function importe(valor) {
    return bolivianosACentavos(valor, { permitirComa: true });
}

export function calcularPagoMesa(total, { metodoPago, descuento, motivo, efectivo, recibido, referencia }) {
    try {
        const rebaja = importe(descuento || '0');
        const neto = restarCentavos(importe(total), rebaja);
        if (neto <= 0) return { error: 'El total debe ser positivo.' };
        if (rebaja && !motivo.trim()) return { error: 'Indica el motivo del descuento.' };
        const caja = metodoPago === 'mixto' ? importe(efectivo || '0') : metodoPago === 'efectivo' ? neto : 0;
        const qr = restarCentavos(neto, caja);
        if (metodoPago === 'mixto' && (caja <= 0 || qr <= 0)) {
            return { error: 'Indica una parte en efectivo mayor a cero y menor al total.' };
        }
        const entrega = caja && recibido ? importe(recibido) : caja;
        if (entrega < caja) return { error: 'El efectivo recibido es insuficiente.' };
        const pago = {
            metodoPago,
            montoEfectivo: centavosABolivianos(caja),
            montoQr: centavosABolivianos(qr),
            cambioEntregado: centavosABolivianos(restarCentavos(entrega, caja)),
            descuentoTotal: centavosABolivianos(rebaja)
        };
        if (caja) pago.montoRecibido = centavosABolivianos(entrega);
        if (qr) pago.referenciaQr = referencia.trim();
        if (rebaja) pago.motivoDescuento = motivo.trim();
        return { pago, neto: centavosABolivianos(neto) };
    } catch {
        return { error: 'Revisa los importes en Bs y sus centavos.' };
    }
}
