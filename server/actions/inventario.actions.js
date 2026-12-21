'use server';

import { revalidatePath } from 'next/cache';
import { ejecutarAction } from './_wrapper';
import {
    crearInsumo,
    actualizarInsumo,
    eliminarInsumo,
    registrarCompraInsumo,
    corregirCompraInsumo,
    registrarMermaInsumo,
    ajustarStockPorConteo,
    obtenerKardexDetallado,
    verificarIntegridadKardexInsumos,
    validarFormatoFechaYYYYMMDD
} from '../repositories/inventario.repo';

const ROLES_ADMIN = ['admin', 'propietario', 'developer'];

export async function consultarKardexAction({ insumoId, tipo, desde, hasta, antesDeId } = {}) {
    return ejecutarAction(ROLES_ADMIN, () => obtenerKardexDetallado({
        insumoId, tipo, desde, hasta, antesDeId, limite: 150
    }));
}

/**
 * Registra una compra de insumo / materia prima con Costo Promedio Ponderado y actualización en cascada de recetas.
 */
export async function comprarInsumoAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const res = await registrarCompraInsumo(
            Number(datos.insumoId),
            datos.cantidadComprada,
            Number(datos.costoTotalCompra),
            datos.motivo,
            datos.distribuidora || null,
            {
                proveedorNombre: datos.distribuidora || datos.proveedorNombre || null,
                proveedorNit: datos.proveedorNit || null,
                fechaFactura: datos.fechaFactura || null,
                nroFacturaCompra: datos.nroFacturaCompra || null,
                conFactura: Boolean(datos.conFactura),
                nroAutorizacionCuf: Boolean(datos.conFactura) && (datos.nroAutorizacionCuf || datos.cufAutorizacion)
                    ? String(datos.nroAutorizacionCuf || datos.cufAutorizacion).trim()
                    : '',
                codigoControl: Boolean(datos.conFactura) && datos.codigoControl
                    ? String(datos.codigoControl).trim()
                    : '0',
                usuarioId: usuario.id
            },
            datos.fechaVencimiento ? validarFormatoFechaYYYYMMDD(datos.fechaVencimiento) : null,
            datos.presentacion || null
        );
        revalidatePath('/admin');
        revalidatePath('/caja');
        return { compra: res };
    });
}

export async function corregirCompraInsumoAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const correccion = await corregirCompraInsumo({
            insumoId: Number(datos.insumoId),
            compraId: Number(datos.compraId),
            cantidadNueva: datos.cantidadNueva,
            costoNuevo: datos.costoNuevo,
            motivo: datos.motivo,
            usuarioId: usuario.id
        });
        revalidatePath('/admin');
        revalidatePath('/caja');
        return { correccion };
    });
}

/**
 * Registra una merma o pérdida de insumo / materia prima.
 */
export async function mermaInsumoAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const res = await registrarMermaInsumo(
            Number(datos.insumoId),
            datos.cantidadPerdida,
            datos.motivo,
            usuario.id,
            datos.presentacion || null
        );
        revalidatePath('/admin');
        revalidatePath('/caja');
        return { merma: res };
    });
}

export async function ajustarStockPorConteoAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const ajuste = await ajustarStockPorConteo(Number(datos.insumoId), {
            presentacionId: datos.presentacionId || null,
            envasesCerrados: datos.envasesCerrados,
            sueltosBase: datos.sueltosBase,
            motivo: datos.motivo
        }, usuario.id);
        revalidatePath('/admin');
        revalidatePath('/caja');
        return { ajuste };
    });
}

/**
 * Ejecuta una auditoría matemática del stock de insumos y su Kardex.
 */
export async function verificarIntegridadKardexAction() {
    return ejecutarAction(ROLES_ADMIN, async () => {
        return { integridadInsumos: await verificarIntegridadKardexInsumos() };
    });
}

/**
 * Registra un nuevo insumo / materia prima en el inventario.
 */
export async function crearInsumoAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const id = await crearInsumo(
            datos.nombre,
            datos.unidadMedida,
            Number(datos.stockInicial || 0),
            Number(datos.costoPorUnidad || 0),
            Number(datos.stockSeguridad || 0),
            Number(datos.tiempoEntregaDias || 1),
            datos.fechaVencimiento || null,
            datos.proveedor || null,
            usuario.id
        );
        revalidatePath('/admin');
        revalidatePath('/caja');
        return { insumoId: id };
    });
}

/**
 * Actualiza los datos de un insumo (nombre, unidad de medida, stock de seguridad, tiempo de entrega, ajustes de stock/costo).
 */
export async function actualizarInsumoAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const insumoId = Number(datos.insumoId || datos.id);
        const resultado = await actualizarInsumo(insumoId, datos, usuario.id);
        revalidatePath('/admin');
        revalidatePath('/caja');
        return resultado;
    });
}

/**
 * Da de baja lógica a un insumo con justificación obligatoria.
 */
export async function eliminarInsumoAction(datos) {
    return ejecutarAction(ROLES_ADMIN, async (usuario) => {
        const insumoId = Number(datos.insumoId || datos.id);
        const motivo = datos.motivo;
        const resultado = await eliminarInsumo(insumoId, motivo, usuario.id);
        revalidatePath('/admin');
        revalidatePath('/caja');
        return resultado;
    });
}
