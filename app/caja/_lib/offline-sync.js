'use client';

import { registrarVentaAction } from '@/server/actions/ventas.actions';
import {
    listarVentasPendientes,
    marcarVentaConError,
    marcarVentaSincronizada
} from './offline-db';

export async function sincronizarVentasPendientes(tenantId, onProgreso = () => {}) {
    const pendientes = await listarVentasPendientes(tenantId);
    pendientes.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    let errores = 0;

    for (let i = 0; i < pendientes.length; i++) {
        const venta = pendientes[i];
        onProgreso(i + 1, pendientes.length);
        try {
            const resultado = await registrarVentaAction({
                ...venta.payload,
                origen_offline: true,
                created_at: venta.timestamp
            });
            if (!resultado?.ok) {
                throw new Error(resultado?.error || 'El servidor rechazó la venta.');
            }
            await marcarVentaSincronizada(venta.claveVenta);
        } catch (error) {
            errores += 1;
            await marcarVentaConError(venta.claveVenta, error?.message || 'Error desconocido');
        }
    }
    return { total: pendientes.length, sincronizadas: pendientes.length - errores, errores };
}
