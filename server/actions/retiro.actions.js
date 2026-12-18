'use server';

import { revalidatePath } from 'next/cache';
import { ejecutarAction } from './_wrapper';
import { rolesRetiro, agendaRetiro, recuperarRetiro, modificarRetiro } from '../repositories/retiro.repo';

function ejecutar(fn) {
    return ejecutarAction(rolesRetiro, async usuario => {
        try {
            return await fn(usuario);
        } catch (error) {
            if (error.status) throw error;
            if (!error.code && (error.constructor === Error || error instanceof RangeError)) {
                error.status = error.message.startsWith('Permiso denegado') ? 403 : 422;
                throw error;
            }
            throw new Error('No se pudo verificar el pedido. Reintenta con la misma clave.');
        }
    });
}

export async function agendaRetiroAction(datos) {
    return ejecutar(usuario => agendaRetiro(usuario, datos));
}

export async function recuperarRetiroAction(datos) {
    return ejecutar(usuario => recuperarRetiro(usuario, datos));
}

async function modificar(tipo, datos) {
    const respuesta = await ejecutar(usuario => modificarRetiro(usuario, tipo, datos));
    if (!respuesta.ok) return respuesta;
    try {
        revalidatePath('/caja');
        if (tipo === 'cobrar') revalidatePath('/admin');
    } catch {
        // La escritura ya se confirmó. El fallo de actualización exige el mismo reintento.
        return { ok: false, success: false, data: null, status: 500,
            error: 'No se pudo actualizar la vista. Recupera la operación con la misma clave.' };
    }
    return respuesta;
}

export async function reservarRetiroAction(datos) {
    return modificar('reservar', datos);
}

export async function reprogramarRetiroAction(datos) {
    return modificar('reprogramar', datos);
}

export async function marcarListoRetiroAction(datos) {
    return modificar('listo', datos);
}

export async function cancelarRetiroAction(datos) {
    return modificar('cancelar', datos);
}

export async function cobrarRetiroAction(datos) {
    return modificar('cobrar', datos);
}
