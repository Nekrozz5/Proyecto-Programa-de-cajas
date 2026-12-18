'use server';

import { ejecutarAction } from './_wrapper.js';
import division from '../repositories/division.repo.js';

const OPERADORES = ['user', 'admin', 'propietario'];

function operar(operacion, datos) {
    return ejecutarAction(OPERADORES, async usuario => {
        try {
            return await operacion(usuario.id, datos);
        } catch (error) {
            if (error.status) throw error;
            if (error.code === 'P1801') {
                throw Object.assign(new Error('Los pagos o las líneas de la cuenta requieren conciliación.'), { status: 409 });
            }
            if (error.code || error instanceof TypeError) {
                throw new Error('No se pudo verificar el cobro. Consulta el estado y conserva la clave original.');
            }
            throw Object.assign(error, { status: 422 });
        }
    });
}

export async function consultarDivisionMesaAction(datos) {
    return operar(division.consultarDivisionMesa, datos);
}

export async function cobrarParteMesaAction(datos) {
    return operar(division.cobrarParteMesa, datos);
}
