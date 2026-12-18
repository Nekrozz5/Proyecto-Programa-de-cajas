'use server';

import { revalidatePath } from 'next/cache.js';
import { ejecutarAction } from './_wrapper.js';
import produccion from '../repositories/intermedios.repo.js';

function ejecutarProduccion(operacion) {
    return ejecutarAction(produccion.ROLES_PRODUCCION, async usuario => {
        try {
            return await operacion(usuario);
        } catch (error) {
            if (error.status === 409 || error.status === 403) throw error;
            if (error instanceof TypeError || error instanceof RangeError) {
                throw Object.assign(error, { status: 400 });
            }
            throw new Error('No se pudo procesar la producción. Si estabas confirmando, reintenta con la misma clave.');
        }
    });
}

export async function obtenerFormulaAction(salidaId) {
    return ejecutarProduccion(async usuario => ({ formula: await produccion.obtenerFormula(usuario, salidaId) }));
}

export async function guardarFormulaAction(datos) {
    return ejecutarProduccion(async usuario => ({ formula: await produccion.guardarFormula(usuario, datos) }));
}

export async function prepararElaboracionAction(datos) {
    return ejecutarProduccion(async usuario => ({ vista: await produccion.prepararElaboracion(usuario, datos) }));
}

export async function confirmarElaboracionAction(datos) {
    return ejecutarProduccion(async usuario => {
        const elaboracion = await produccion.confirmarElaboracion(usuario, datos);
        revalidatePath('/admin/insumos');
        revalidatePath('/caja/pos');
        return { elaboracion };
    });
}

export async function obtenerElaboracionAction(clave) {
    return ejecutarProduccion(async usuario => ({ elaboracion: await produccion.obtenerElaboracion(usuario, clave) }));
}
