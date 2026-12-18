'use server';

import { ejecutarAction } from './_wrapper';
import {
    configurarPinSupervisor, revocarPinSupervisor, cancelarAutorizacion
} from '../repositories/supervisor.repo';

const APROBADORES = ['admin', 'propietario'];

export async function configurarPinSupervisorAction(datos) {
    return ejecutarAction(APROBADORES, usuario =>
        configurarPinSupervisor(usuario.id, datos?.password, datos?.pin));
}

export async function revocarPinSupervisorAction(datos) {
    return ejecutarAction(APROBADORES, usuario =>
        revocarPinSupervisor(usuario.id, datos?.password));
}

export async function cancelarAutorizacionAction(autorizacionId) {
    return ejecutarAction(['user'], usuario =>
        cancelarAutorizacion(usuario.id, usuario.deviceId, autorizacionId));
}
