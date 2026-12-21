'use server';

import { ejecutarAction } from './_wrapper.js';
import { consultarHistorial, ROLES_AUDITORIA } from '../repositories/auditoria.repo.js';

export async function consultarHistorialAction(filtros) {
    return ejecutarAction(ROLES_AUDITORIA, async usuario => {
        try {
            return await consultarHistorial(usuario, filtros);
        } catch (error) {
            if (error.status === 400 || error.status === 403) throw error;
            throw new Error('No se pudo consultar el historial.');
        }
    });
}
