'use server';

import { revalidatePath } from 'next/cache.js';
import { ejecutarAction } from './_wrapper.js';
import { prepararEtiquetas, asignarCodigos } from '../repositories/etiquetas.repo.js';

async function gestionar(operacion) {
    const resultado = await ejecutarAction(['admin', 'propietario', 'developer'], operacion);
    if (resultado.ok || [400, 401, 403, 404, 409].includes(resultado.status)) return resultado;
    return { ok: false, success: false, data: null, status: 503, error: 'Catálogo no disponible. Vuelve a intentar.' };
}

export async function prepararEtiquetasAction(solicitud) {
    return gestionar(usuario => prepararEtiquetas(solicitud, usuario.tenantId));
}

export async function asignarCodigosAction(solicitud, confirmacion) {
    return gestionar(async usuario => {
        const lote = await asignarCodigos(solicitud, confirmacion, usuario.tenantId);
        revalidatePath('/admin');
        revalidatePath('/caja');
        return lote;
    });
}
