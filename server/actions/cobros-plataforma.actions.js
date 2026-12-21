'use server';

import cobros from '../repositories/cobros-plataforma.repo.js';

export async function registrarCobroPlataformaAction(datos) {
    return cobros.registrarCobro(datos);
}

export async function consultarCobrosPlataformaAction(datos) {
    return cobros.consultarCobros(datos);
}

export async function resumenCobrosPlataformaAction(datos) {
    return cobros.resumenCobros(datos);
}
