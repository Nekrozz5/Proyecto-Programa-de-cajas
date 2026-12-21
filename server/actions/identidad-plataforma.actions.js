'use server';

import identidad from '../repositories/identidad-plataforma.repo.js';

export async function prepararIngresoPlataforma() {
    return identidad.accionIdentidad('preparar');
}

export async function inscribirPlataforma(datos) {
    return identidad.accionIdentidad('inscribir', datos);
}

export async function iniciarSesionPlataforma(datos) {
    return identidad.accionIdentidad('ingreso', datos);
}

export async function confirmarInscripcionPlataforma(datos) {
    return identidad.accionIdentidad('confirmar', datos);
}

export async function verificarFactorPlataforma(datos) {
    return identidad.accionIdentidad('factor', datos);
}

export async function recuperarPlataforma(datos) {
    return identidad.accionIdentidad('recuperar', datos);
}

export async function cerrarSesionPlataforma(datos) {
    return identidad.accionIdentidad('cerrar', datos);
}

export async function cerrarTodasPlataforma(datos) {
    return identidad.accionIdentidad('cerrar_todas', datos);
}

export async function cambiarPasswordPlataforma(datos) {
    return identidad.accionIdentidad('cambiar_password', datos);
}
