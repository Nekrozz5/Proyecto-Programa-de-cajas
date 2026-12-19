'use server';

import { ejecutarAction } from './_wrapper.js';
import {
    ROLES_AVISOS, contarAvisos, listarAvisos, detalleAviso, marcarAvisosLeidos
} from '../repositories/avisos.repo.js';

async function ejecutarAvisos(operacion, datos) {
    const resultado = await ejecutarAction(ROLES_AVISOS, usuario => operacion(usuario, datos));
    if (resultado.ok || [400, 401, 403, 404, 409].includes(resultado.status)) return resultado;
    return { ...resultado, status: 500, error: 'No se pudieron procesar los avisos.' };
}

export async function contarAvisosAction() {
    return ejecutarAvisos(contarAvisos);
}

export async function listarAvisosAction(datos) {
    return ejecutarAvisos(listarAvisos, datos);
}

export async function detalleAvisoAction(datos) {
    return ejecutarAvisos(detalleAviso, datos);
}

export async function marcarAvisosLeidosAction(datos) {
    return ejecutarAvisos(marcarAvisosLeidos, datos);
}
