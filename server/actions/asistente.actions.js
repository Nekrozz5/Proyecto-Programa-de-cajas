'use server';

import { cookies, headers } from 'next/headers';
import asistente from '../repositories/asistente.repo.js';

async function peticion() {
    return { method: 'POST', headers: await headers(), cookies: await cookies() };
}

export async function consultarAsistenteAction() {
    return asistente.consultarAsistente(await peticion());
}

export async function confirmarPasoAsistenteAction(datos) {
    return asistente.confirmarPasoAsistente(await peticion(), datos);
}
