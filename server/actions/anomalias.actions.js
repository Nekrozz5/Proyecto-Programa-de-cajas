'use server';

import { ejecutarAction } from './_wrapper.js';
import { ROLES_GESTION_ANOMALIAS, resolverAvisoAnomalia } from '../repositories/avisos.repo.js';
import { consultarReglasAnomalias, guardarReglasAnomalias } from '../repositories/anomalias.repo.js';

async function gestionar(operacion, datos, mensaje) {
    const resultado = await ejecutarAction(ROLES_GESTION_ANOMALIAS, usuario => operacion(usuario, datos));
    if (resultado.ok || [400, 401, 403, 404, 409].includes(resultado.status)) return resultado;
    return { ...resultado, status: 500, error: mensaje };
}

export async function consultarReglasAnomaliasAction(datos) {
    return gestionar(consultarReglasAnomalias, datos, 'No se pudieron consultar las reglas.');
}

export async function guardarReglasAnomaliasAction(datos) {
    return gestionar(guardarReglasAnomalias, datos, 'No se pudieron guardar las reglas.');
}

export async function resolverAvisoAnomaliaAction(datos) {
    return gestionar(resolverAvisoAnomalia, datos, 'No se pudo resolver el aviso.');
}
