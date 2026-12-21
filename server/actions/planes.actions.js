'use server';

import planes from '../repositories/planes.repo.js';

export async function consultarPlanesPlataforma(datos) {
    return planes.consultarPlanes(datos);
}

export async function crearVersionPlanPlataforma(datos) {
    return planes.crearVersionPlan(datos);
}

export async function asignarPlanPlataforma(datos) {
    return planes.asignarPlan(datos);
}
