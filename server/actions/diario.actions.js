'use server';

import { validarSesionAccion } from './_wrapper';
import { consultarDiario, guardarProgramacion } from '../repositories/diario.repo';

const roles = ['propietario', 'developer'];

async function accionDiario(operacion) {
    const resultado = await validarSesionAccion(roles, operacion);
    if (!resultado.ok && resultado.status >= 500) {
        return { ...resultado, error: 'No se pudo procesar el reporte diario.' };
    }
    return resultado;
}

export async function consultarDiarioAction(fecha) {
    return accionDiario(usuario => consultarDiario(usuario, fecha));
}

export async function guardarProgramacionDiarioAction(datos) {
    return accionDiario(usuario => guardarProgramacion(usuario, datos));
}
