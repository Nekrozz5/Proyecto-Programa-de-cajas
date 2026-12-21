'use server';

import { ejecutarAction } from './_wrapper.js';
import { obtenerComparacionVentas } from '../repositories/comparacion.repo.js';
import planes from '../repositories/planes.repo.js';
import { permiteComparar } from '../domain/planes.js';

const roles = ['admin', 'propietario', 'developer'];

export async function obtenerAccesoComparacionAction() {
    return ejecutarAction(roles, planes.accesoLocal);
}

export async function obtenerComparacionVentasAction(datos) {
    return ejecutarAction(roles, async () => {
        if (!permiteComparar(await planes.accesoLocal(), datos)) {
            throw Object.assign(new Error('Comparación no disponible con el plan actual.'), { status: 403 });
        }
        try {
            return await obtenerComparacionVentas(datos);
        } catch (error) {
            if (error.status === 400) throw error;
            console.error('[comparacion] Error al consultar ventas:', error.message);
            throw new Error('No se pudo consultar la comparación de ventas.');
        }
    });
}
