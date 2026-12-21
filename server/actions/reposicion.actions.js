'use server';

import { ejecutarAction } from './_wrapper.js';
import { ROLES_AVISOS, reconciliarAlertasStock } from '../repositories/avisos.repo.js';

export async function reconciliarAlertasStockAction(datos) {
    const resultado = await ejecutarAction(ROLES_AVISOS, usuario => reconciliarAlertasStock(usuario, datos));
    if (resultado.ok || [400, 401, 403, 409].includes(resultado.status)) return resultado;
    return { ...resultado, status: 500, error: 'No se pudieron actualizar las alertas de stock.' };
}
