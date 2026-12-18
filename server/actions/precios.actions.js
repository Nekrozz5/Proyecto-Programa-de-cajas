'use server';

import { ejecutarAction } from './_wrapper';
import { obtenerHistorialPrecios } from '../repositories/precios.repo';

export async function obtenerHistorialPreciosAction(filtros) {
    return ejecutarAction(['admin', 'propietario', 'developer'], usuario => obtenerHistorialPrecios(usuario, filtros));
}
