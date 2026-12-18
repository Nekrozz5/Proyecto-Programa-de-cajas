'use server';

import { ejecutarAction } from './_wrapper';
import { registrarOperacionPropina, obtenerPropinasTurno, listarBeneficiariosPropina } from '../repositories/propinas.repo';

const responsables = ['admin', 'propietario'];

async function conResponsable(fn) {
    return ejecutarAction(responsables, async (usuario) => {
        try {
            return await fn(usuario.id);
        } catch (error) {
            if (error.status) throw error;
            throw new Error('No se pudo consultar o registrar la propina. Verifica el historial antes de repetir.');
        }
    });
}

export async function registrarOperacionPropinaAction(datos) {
    return conResponsable((actorId) => registrarOperacionPropina(actorId, datos));
}

export async function obtenerPropinasTurnoAction(cajaId) {
    return conResponsable((actorId) => obtenerPropinasTurno(actorId, cajaId));
}

export async function listarBeneficiariosPropinaAction() {
    return conResponsable(listarBeneficiariosPropina);
}
