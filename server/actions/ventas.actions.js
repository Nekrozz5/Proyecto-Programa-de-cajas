'use server';

import { revalidatePath } from 'next/cache';
import { ejecutarAction } from './_wrapper';
import {
    registrarVentaCompleta,
    anularMovimientoConPermiso,
    registrarEgreso,
    registrarIngresoEfectivo
} from '../repositories/ventas.repo';
import { procesarSolicitudFiscal, anularFacturaFiscal } from '../fiscal/emision';

const ROLES_OPERADORES = ['user', 'admin', 'propietario', 'developer'];
const ROLES_ADMIN = ['admin', 'propietario', 'developer'];

export async function reintentarFacturaFiscalAction(movimientoId) {
    return ejecutarAction(ROLES_ADMIN, async () => {
        const resultado = await procesarSolicitudFiscal(Number(movimientoId));
        revalidatePath('/admin');
        return resultado;
    });
}

export async function anularFacturaFiscalAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async () => {
        const resultado = await anularFacturaFiscal(Number(datos.movimientoId), datos.motivo);
        revalidatePath('/admin');
        return resultado;
    });
}

/**
 * Registra una venta completa con descuento atómico de inventario, soporte mixto (efectivo/QR) y snapshot fiscal.
 */
export async function registrarVentaAction(datos) {
    return ejecutarAction(ROLES_OPERADORES, async (usuario) => {
        if (datos.origen_offline === true &&
            (datos.tenantId !== usuario.tenantId || String(datos.usuarioId) !== String(usuario.id))) {
            throw Object.assign(new Error('Inicia sesión con el operador y negocio originales.'), { status: 403 });
        }
        const montoRecibido = datos.montoRecibido !== undefined && datos.montoRecibido !== null && datos.montoRecibido !== ''
            ? Number(datos.montoRecibido)
            : null;
        const cambioEntregado = datos.cambioEntregado !== undefined && datos.cambioEntregado !== null && datos.cambioEntregado !== ''
            ? Number(datos.cambioEntregado)
            : null;

        const opcionesExtra = {
            pagos: datos.pagos || null,
            montoEfectivo: datos.montoEfectivo !== undefined && datos.montoEfectivo !== null && datos.montoEfectivo !== ''
                ? Number(datos.montoEfectivo)
                : null,
            montoQr: datos.montoQr !== undefined && datos.montoQr !== null && datos.montoQr !== ''
                ? Number(datos.montoQr)
                : null,
            referenciaQr: datos.referenciaQr || null,
            descuento: datos.descuento !== undefined && datos.descuento !== null && datos.descuento !== ''
                ? Number(datos.descuento)
                : 0,
            conFactura: Boolean(datos.conFactura),
            tipoComprobante: datos.tipoComprobante || (datos.conFactura ? 'factura' : 'recibo'),
            nroFactura: null,
            cufAutorizacion: datos.cufAutorizacion || null,
            clienteNitCi: datos.clienteNitCi || null,
            clienteRazonSocial: datos.clienteRazonSocial || null,
            clienteTipoDocumento: datos.clienteTipoDocumento || null,
            clienteComplemento: datos.clienteComplemento || null,
            clienteCorreo: datos.clienteCorreo || null,
            clienteExcepcionIdentificacion: datos.clienteExcepcionIdentificacion || null,
            motivoDescuento: datos.motivoDescuento || null,
            canalVenta: datos.canalVenta,
            datosEntrega: datos.datosEntrega,
            referenciaExterna: datos.referenciaExterna,
            claveVenta: datos.claveVenta || null,
            origen_offline: datos.origen_offline === true,
            created_at: datos.created_at || null
        };

        const resultado = await registrarVentaCompleta(
            Number(datos.cajaId),
            datos.items,
            datos.metodoPago,
            montoRecibido,
            datos.descripcion,
            usuario.id,
            cambioEntregado,
            opcionesExtra
        ).catch(error => {
            // Las validaciones de venta lanzan Error. Conservar los códigos de infraestructura y sesión.
            if (opcionesExtra.origen_offline && error.constructor === Error && !error.code && !error.status) {
                error.status = 422;
            }
            throw error;
        });

        if (!resultado.repetida && resultado.tipoComprobante === 'factura') {
            try {
                resultado.estadoFiscal = await procesarSolicitudFiscal(resultado.movimientoId);
            } catch {
                // La venta ya quedó confirmada. La solicitud conserva estado incierto/pending.
                resultado.estadoFiscal = { estado: 'incierta', motivo: 'Revisar el estado fiscal de esta venta.' };
            }
        }
        revalidatePath('/caja');
        revalidatePath('/admin');
        return { venta: resultado };
    });
}

/**
 * Anula una venta o movimiento restituyendo stock y congelando auditoría (operación restringida a roles administrativos).
 */
export async function anularVentaAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const movimientoIdNum = Number(datos.movimientoId);
        await anularMovimientoConPermiso(usuario.id, movimientoIdNum, datos.motivo);
        revalidatePath('/caja');
        revalidatePath('/admin');
        return { anulado: true, movimientoId: movimientoIdNum };
    });
}

/**
 * Registra un egreso de efectivo o QR con categoría contable y snapshot tributario.
 */
export async function registrarEgresoAction(datos) {
    return ejecutarAction(ROLES_OPERADORES, async (usuario) => {
        const opcionesFiscales = {
            categoriaContable: datos.categoriaContable || 'gasto_operativo',
            conFactura: Boolean(datos.conFactura),
            tipoComprobante: datos.tipoComprobante || (datos.conFactura ? 'factura' : 'recibo'),
            nroFactura: datos.nroFactura || null,
            cufAutorizacion: datos.cufAutorizacion || datos.nroAutorizacionCuf || '',
            codigoControl: datos.codigoControl || '0',
            proveedorNit: datos.proveedorNit || null,
            proveedorNombre: datos.proveedorNombre || null,
            fechaFactura: datos.fechaFactura || null,
            subcategoriaGasto: datos.subcategoriaGasto || null,
            referenciaQr: datos.referenciaQr || null
        };

        const id = await registrarEgreso(
            Number(datos.cajaId),
            datos.monto,
            datos.descripcion,
            datos.metodoPago || 'efectivo',
            usuario.id,
            opcionesFiscales
        );

        revalidatePath('/caja');
        revalidatePath('/admin');
        return { movimientoId: id };
    });
}

/**
 * Registra una inyección o aporte de sencillo/cambio en efectivo para el cajón.
 */
export async function registrarIngresoEfectivoAction(datos) {
    return ejecutarAction(ROLES_OPERADORES, async (usuario) => {
        const id = await registrarIngresoEfectivo(
            Number(datos.cajaId),
            datos.monto,
            datos.motivo,
            usuario.id
        );

        revalidatePath('/caja');
        revalidatePath('/admin');
        return { movimientoId: id };
    });
}
