'use server';

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import invitaciones from '../repositories/invitaciones.repo';
import { guardarSesionIncorporacion } from '../lib/sesion';

async function gestionar(accion, datos) {
    return invitaciones.gestionar({ method: 'POST', headers: await headers() }, accion, datos);
}

export async function consultarInvitacion(datos) {
    return gestionar('consultar', datos);
}

export async function emitirInvitacion(datos) {
    return gestionar('emitir', datos);
}

export async function reenviarInvitacion(datos) {
    return gestionar('reenviar', datos);
}

export async function revocarInvitacion(datos) {
    return gestionar('revocar', datos);
}

async function entrar(accion, form) {
    const request = { method: 'POST', headers: await headers() };
    const campos = ['destinatario', 'password'];
    if (accion === 'canjear') campos.push('repetir', 'codigo', 'confirmar');
    const entrada = Object.fromEntries(campos.map(campo => [campo, form.get(campo)]));
    const resultado = await invitaciones.acceder(request, accion, entrada);
    if (resultado.ok) {
        const { usuario, contexto } = resultado.data;
        try {
            await guardarSesionIncorporacion(await cookies(), usuario, contexto, request);
        } catch {
            redirect('/activar?estado=servicio');
        }
        redirect('/activar');
    }
    const estado = { 400: 'password', 503: 'servicio' }[resultado.status] ?? accion;
    redirect('/activar?estado=' + estado);
}

export async function canjearInvitacion(form) {
    await entrar('canjear', form);
}

export async function ingresarIncorporacion(form) {
    await entrar('ingresar', form);
}
