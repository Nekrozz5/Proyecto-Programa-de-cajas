'use server';

import { ejecutarAction } from './_wrapper.js';
import devoluciones from '../repositories/devoluciones.repo.js';

async function ejecutar(operacion, datos) {
    const respuesta = await ejecutarAction(['admin', 'propietario'], usuario => operacion(usuario, datos));
    if (respuesta.status === 500) respuesta.error = 'No se pudo verificar la devolución. Conserva la misma clave al reintentar.';
    return respuesta;
}

export async function previsualizarDevolucionAction(datos) {
    return ejecutar(devoluciones.previsualizarDevolucion, datos);
}

export async function registrarDevolucionAction(datos) {
    return ejecutar(devoluciones.registrarDevolucion, datos);
}
