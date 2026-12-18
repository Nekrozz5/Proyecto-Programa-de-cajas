'use server';

import { revalidatePath } from 'next/cache.js';
import { ejecutarAction } from './_wrapper.js';
import { rolesConteo } from '../domain/conteo.js';
import conteos from '../repositories/conteo.repo.js';

function gestionar(operacion, datos) {
    return ejecutarAction(rolesConteo, async usuario => {
        try {
            const conteo = await operacion(datos, usuario);
            if (operacion === conteos.confirmarConteo) {
                revalidatePath('/admin');
                revalidatePath('/admin/insumos');
                revalidatePath('/caja');
            }
            return { conteo };
        } catch (error) {
            if ([400, 403, 404, 409].includes(error.status)) throw error;
            throw new Error('No se pudo procesar el conteo. Consulta la sesión antes de reintentar.');
        }
    });
}

export async function obtenerConteoAction(datos = {}) {
    return gestionar(conteos.obtenerConteo, datos);
}

export async function iniciarConteoAction(datos) {
    return gestionar(conteos.iniciarConteo, datos);
}

export async function guardarCapturaAction(datos) {
    return gestionar(conteos.guardarCaptura, datos);
}

export async function recontarInsumoAction(datos) {
    return gestionar(conteos.recontarInsumo, datos);
}

export async function confirmarConteoAction(datos) {
    return gestionar(conteos.confirmarConteo, datos);
}

export async function cancelarConteoAction(datos) {
    return gestionar(conteos.cancelarConteo, datos);
}
