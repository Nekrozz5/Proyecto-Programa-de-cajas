'use server';

import { ejecutarAction } from './_wrapper.js';
import { obtenerMetas, guardarMeta } from '../repositories/metas.repo.js';
import { EDITORES_METAS } from '../domain/metas.js';

async function ejecutarMetas(roles, operacion, datos) {
    const resultado = await ejecutarAction(roles, usuario => operacion(datos, usuario));
    if (resultado.status === 500) resultado.error = 'No se pudo procesar la operación de metas.';
    return resultado;
}

export async function obtenerMetasAction(datos = {}) {
    return ejecutarMetas([...EDITORES_METAS, 'developer'], obtenerMetas, datos);
}

export async function guardarMetaAction(datos) {
    return ejecutarMetas(EDITORES_METAS, guardarMeta, datos);
}
