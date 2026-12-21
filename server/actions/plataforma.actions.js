'use server';

import plataforma from '../repositories/plataforma.repo.js';

export async function listarNegociosPlataforma(datos) {
    return plataforma.listarNegocios(datos);
}

export async function obtenerNegocioPlataforma(datos) {
    return plataforma.obtenerNegocio(datos);
}

export async function listarAuditoriaPlataforma(datos) {
    return plataforma.listarAuditoria(datos);
}
