'use server';

import soporte from '../repositories/soporte.repo.js';

export async function listarMisCasosSoporteAction(datos = {}) {
    return soporte.local('listar', datos);
}

export async function obtenerMiCasoSoporteAction(datos) {
    return soporte.local('detalle', datos);
}

export async function crearCasoSoporteAction(datos) {
    return soporte.local('crear', datos);
}

export async function comentarCasoSoporteAction(datos) {
    return soporte.local('comentar', datos);
}

export async function cerrarMiCasoSoporteAction(datos) {
    return soporte.local('cerrar', datos);
}

export async function reabrirMiCasoSoporteAction(datos) {
    return soporte.local('reabrir', datos);
}

export async function listarCasosSoportePlataforma(datos = {}) {
    return soporte.panel('listar', datos);
}

export async function obtenerCasoSoportePlataforma(datos) {
    return soporte.panel('detalle', datos);
}

export async function listarInternosSoportePlataforma(datos) {
    return soporte.panel('internos', datos);
}

export async function asignarmeCasoSoportePlataforma(datos) {
    return soporte.panel('asignar', datos);
}

export async function anotarCasoSoportePlataforma(datos) {
    return soporte.panel('nota', datos);
}

export async function responderCasoSoportePlataforma(datos) {
    return soporte.panel('responder', datos);
}

export async function cerrarCasoSoportePlataforma(datos) {
    return soporte.panel('cerrar', datos);
}

export async function reabrirCasoSoportePlataforma(datos) {
    return soporte.panel('reabrir', datos);
}
