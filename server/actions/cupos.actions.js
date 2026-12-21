'use server';

import { ejecutarAction } from './_wrapper.js';
import { consultarCuposLocales, consultarCuposPlataforma, usuariosReactivables } from '../repositories/cupos.repo.js';
import { reactivarUsuarioConPermiso } from '../repositories/auth.repo.js';

export async function consultarCuposLocalesAction() {
    return ejecutarAction(['propietario', 'admin'], () => consultarCuposLocales());
}

export async function consultarCuposPlataformaAction(datos) {
    return consultarCuposPlataforma(datos);
}

export async function listarReactivablesAction() {
    return ejecutarAction(['propietario', 'admin'], usuario => usuariosReactivables(usuario.rol));
}

export async function reactivarUsuarioAction(datos) {
    return ejecutarAction(['propietario', 'admin', 'developer'], async usuario => {
        if (!datos?.operacionId) throw Object.assign(new Error('Falta el identificador de operación.'), { status: 400 });
        const usuarioId = await reactivarUsuarioConPermiso(usuario.id, datos.usuarioId, datos.operacionId);
        return { usuarioId };
    });
}
