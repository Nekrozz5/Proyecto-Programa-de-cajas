'use server';

import comercial from '../repositories/planes.repo.js';
import suscripciones from '../repositories/suscripciones.repo.js';
import { ejecutarAction } from './_wrapper.js';

export async function consultarVigenciaLocalAction() {
    return ejecutarAction(['propietario', 'admin'], suscripciones.vigenciaLocal);
}

export async function consultarSuscripcionPlataforma(datos) {
    return comercial.consultarSuscripcion(datos);
}

export async function resumenSuscripcionesPlataforma(datos) {
    return comercial.resumenSuscripciones(datos);
}

export async function registrarSuscripcionPlataforma(datos) {
    return comercial.registrarSuscripcion(datos);
}
