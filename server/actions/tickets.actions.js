'use server';

import wrapper from './_wrapper.js';
import tickets from '../repositories/tickets.repo.js';

export async function obtenerTicketVentaAction(movimientoId, ejemplar = 'copia') {
    const resultado = await wrapper.ejecutarAction(['user', 'admin', 'propietario'], usuario =>
        tickets.obtenerTicketVenta(movimientoId, usuario, ejemplar)
    );
    if (resultado.ok && resultado.data) return resultado;

    // El wrapper también captura errores internos. No divulgar sus mensajes al cliente.
    const status = resultado.ok ? 404 : resultado.status;
    return { ok: false, success: false, data: null, error: 'Comprobante no disponible.', status };
}
