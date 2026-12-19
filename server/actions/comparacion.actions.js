'use server';

import { ejecutarAction } from './_wrapper.js';
import { obtenerComparacionVentas } from '../repositories/comparacion.repo.js';

export async function obtenerComparacionVentasAction(datos) {
    return ejecutarAction(['admin', 'propietario', 'developer'], async () => {
        try {
            return await obtenerComparacionVentas(datos);
        } catch (error) {
            if (error.status === 400) throw error;
            console.error('[comparacion] Error al consultar ventas:', error.message);
            throw new Error('No se pudo consultar la comparación de ventas.');
        }
    });
}
