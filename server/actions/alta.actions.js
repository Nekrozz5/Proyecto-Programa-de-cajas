'use server';

import altas from '../repositories/alta.repo.js';

export async function opcionesAlta(datos) {
    return altas.opcionesAlta(datos);
}

export async function revisarAlta(datos) {
    return altas.revisarAlta(datos);
}

export async function confirmarAlta(datos) {
    return altas.confirmarAlta(datos);
}

export async function consultarAlta(datos) {
    return altas.consultarAlta(datos);
}

export async function reanudarAlta(datos) {
    return altas.reanudarAlta(datos);
}
