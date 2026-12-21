'use server';

import { ejecutarAction } from './_wrapper.js';
import { ROLES_GESTION_ANOMALIAS, resolverAvisoAnomalia } from '../repositories/avisos.repo.js';

export async function resolverAvisoAnomaliaAction(datos) {
    const resultado = await ejecutarAction(ROLES_GESTION_ANOMALIAS, usuario => resolverAvisoAnomalia(usuario, datos));
    if (resultado.ok || [400, 401, 403, 404, 409].includes(resultado.status)) return resultado;
    return { ...resultado, status: 500, error: 'No se pudo resolver el aviso.' };
}
