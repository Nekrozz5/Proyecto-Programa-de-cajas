'use server';

import { ejecutarAction } from './_wrapper';
import { crearMesa, listarMesas, guardarCuentaMesa, cobrarMesa } from '../repositories/mesas.repo';

const ADMINISTRACION = ['admin', 'propietario'];
const OPERADORES = ['user', ...ADMINISTRACION];

function operar(roles, operacion, datos) {
    return ejecutarAction(roles, async usuario => {
        try {
            return await operacion(usuario.id, datos);
        } catch (error) {
            if (error.status) throw error;
            if (error.code || error instanceof TypeError) {
                throw new Error('No se pudo verificar la operación de mesa. Consulta el estado antes de reintentar.');
            }
            throw Object.assign(error, { status: 422 });
        }
    });
}

export async function crearMesaAction(datos) {
    return operar(ADMINISTRACION, crearMesa, datos);
}

export async function listarMesasAction(datos) {
    return operar(OPERADORES, listarMesas, datos);
}

export async function guardarCuentaMesaAction(datos) {
    return operar(OPERADORES, guardarCuentaMesa, datos);
}

export async function cobrarMesaAction(datos) {
    return operar(OPERADORES, cobrarMesa, datos);
}
