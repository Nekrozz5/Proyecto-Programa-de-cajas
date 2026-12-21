'use server';

import { ejecutarAction } from './_wrapper.js';
import { obtenerRentabilidad } from '../repositories/margenes.repo.js';

export async function obtenerRentabilidadAction(datos) {
    return ejecutarAction(['admin', 'propietario', 'developer'], async () => {
        try {
            return await obtenerRentabilidad(datos);
        } catch (error) {
            if (error.status === 400) throw error;
            console.error('[Rentabilidad]', error.message);
            throw new Error('No se pudo consultar la rentabilidad.');
        }
    });
}
