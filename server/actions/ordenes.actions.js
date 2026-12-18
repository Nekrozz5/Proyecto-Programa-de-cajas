'use server';

import { revalidatePath } from 'next/cache';
import { ejecutarAction } from './_wrapper';
import { ROLES_COMPRAS } from '../domain/ordenes';
import {
    crearOrden, listarOrdenes, obtenerOrden, emitirOrden, cancelarOrden, recibirOrden
} from '../repositories/ordenes.repo';

function ejecutarOrden(operacion, datos, escritura = false) {
    return ejecutarAction(ROLES_COMPRAS, async usuario => {
        let resultado;
        try {
            resultado = await operacion(usuario, datos);
        } catch (error) {
            if (error.status) throw error;
            if (error instanceof RangeError || error instanceof TypeError) {
                throw Object.assign(error, { status: 400 });
            }
            throw new Error('No se pudo procesar la orden de compra.');
        }
        if (escritura) revalidatePath('/admin');
        if (operacion === recibirOrden) revalidatePath('/caja');
        return resultado;
    });
}

export async function listarOrdenesAction(antesDe = null) {
    return ejecutarOrden(listarOrdenes, antesDe);
}

export async function obtenerOrdenAction(referencia) {
    return ejecutarOrden(obtenerOrden, referencia);
}

export async function crearOrdenAction(datos) {
    return ejecutarOrden(crearOrden, datos, true);
}

export async function emitirOrdenAction(referencia) {
    return ejecutarOrden(emitirOrden, referencia, true);
}

export async function recibirOrdenAction(datos) {
    return ejecutarOrden(recibirOrden, datos, true);
}

export async function cancelarOrdenAction(datos) {
    return ejecutarOrden(cancelarOrden, datos, true);
}
