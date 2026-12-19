'use server';

import { ejecutarAction } from './_wrapper.js';
import { consultarDiferencias, ROLES_DIFERENCIAS } from '../repositories/diferencias.repo.js';

export async function consultarDiferenciasAction(filtros) {
    return ejecutarAction(ROLES_DIFERENCIAS, async usuario => {
        try {
            return await consultarDiferencias(usuario, filtros);
        } catch (error) {
            if (error.status === 400 || error.status === 403) throw error;
            throw new Error('No se pudieron consultar las diferencias de caja.');
        }
    });
}
