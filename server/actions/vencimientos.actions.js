'use server';

import { ejecutarAction } from './_wrapper.js';
import { ROLES_AVISOS, reconciliarAvisosVencimientos } from '../repositories/avisos.repo.js';

export async function reconciliarAvisosVencimientosAction(datos) {
    const resultado = await ejecutarAction(ROLES_AVISOS, usuario => reconciliarAvisosVencimientos(usuario, datos));
    if (resultado.ok || [400, 401, 403, 409].includes(resultado.status)) return resultado;
    return { ...resultado, status: 500, error: 'No se pudieron revisar los avisos de vencimientos.' };
}
