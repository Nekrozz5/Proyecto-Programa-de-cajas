'use server';

import { ejecutarAction } from './_wrapper.js';
import { obtenerServicios, guardarServicio, obtenerProyeccionServicios } from '../repositories/servicios.repo.js';

const editores = ['admin', 'propietario'];

async function ejecutarServicios(roles, operacion) {
    const respuesta = await ejecutarAction(roles, operacion);
    if (respuesta.status === 500) respuesta.error = 'No se pudieron procesar los costos de servicios.';
    return respuesta;
}

export async function obtenerServiciosAction(datos = {}) {
    return ejecutarServicios([...editores, 'developer'], async usuario => ({
        ...await obtenerServicios(datos), editable: editores.includes(usuario.rol)
    }));
}

export async function guardarServicioAction(datos) {
    return ejecutarServicios(editores, usuario => guardarServicio(datos, usuario));
}

export async function obtenerProyeccionServiciosAction(datos = {}) {
    return ejecutarServicios([...editores, 'developer'], () => obtenerProyeccionServicios(datos));
}
