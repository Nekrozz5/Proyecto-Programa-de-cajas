'use server';

import { ejecutarAction } from './_wrapper';
import { trasladarMesa } from '../repositories/traslados.repo';

export async function trasladarMesaAction(datos) {
    return ejecutarAction(['user', 'admin', 'propietario'], async usuario => {
        try {
            return await trasladarMesa(usuario.id, datos);
        } catch (error) {
            if (error.status) throw error;
            throw new Error('No se pudo confirmar el traslado. Recarga las mesas antes de reintentar.');
        }
    });
}
