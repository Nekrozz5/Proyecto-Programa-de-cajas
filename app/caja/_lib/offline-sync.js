'use client';

import { esId, guardarResultado, listarVentas } from './offline-db.js';

const ESPERAS = [5000, 15000];

export function puedeEnviar(venta, ahora, claveManual) {
    if (venta.estado === 'sincronizada') return false;
    if (claveManual) return venta.claveVenta === claveManual;
    return venta.estado === 'pendiente' || (venta.estado === 'con_error' && venta.tipoError === 'temporal' &&
        Number.isFinite(venta.proximoIntento) && venta.proximoIntento <= ahora);
}

export async function enviarVenta(venta, identidad, enviar, reloj = Date.now) {
    const { payload, claveVenta, tenantId, usuarioId, cajaId, timestamp } = venta;
    const intentos = (venta.intentos || 0) + 1;
    function fallo(tipoError, errorMensaje) {
        const espera = tipoError === 'temporal' && ESPERAS[intentos - 1];
        return { estado: 'con_error', tipoError, errorMensaje, intentos, proximoIntento: espera ? reloj() + espera : null };
    }

    if (!esId(usuarioId) || !esId(cajaId) || tenantId !== identidad.tenantId ||
        String(usuarioId) !== String(identidad.usuarioId) || String(payload?.usuarioId) !== String(usuarioId) ||
        String(payload?.cajaId) !== String(cajaId) || (payload?.tenantId != null && payload.tenantId !== tenantId) ||
        !claveVenta || payload?.claveVenta !== claveVenta || !Number.isFinite(Date.parse(timestamp))) {
        return fallo('negocio', 'Revisar la identidad, clave, turno o fecha de la venta local.');
    }

    let respuesta;
    let limite;
    try {
        respuesta = await Promise.race([
            enviar({ ...payload, tenantId, origen_offline: true, created_at: timestamp }),
            new Promise((_, reject) => { limite = setTimeout(reject, 30000); })
        ]);
    } catch {
        return fallo('temporal', 'Sin respuesta del servidor. La venta sigue guardada.');
    } finally {
        clearTimeout(limite);
    }

    const { status, error } = respuesta || {};
    if (status === 401 || status === 403) {
        return fallo('sesion', 'Inicia sesión con el operador y negocio originales y reintenta.');
    }
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return fallo('negocio', error || 'Revisa el rechazo del servidor antes de reintentar.');
    }
    const confirmacion = respuesta?.data?.venta;
    if (respuesta?.ok !== true || !esId(confirmacion?.movimientoId) || confirmacion.claveVenta !== claveVenta.toLowerCase()) {
        return fallo('temporal', 'El servidor no confirmó la venta.');
    }
    return {
        estado: 'sincronizada', movimientoId: confirmacion.movimientoId, errorMensaje: null,
        tipoError: null, proximoIntento: null, intentos
    };
}

export async function sincronizarVentasPendientes(identidad, enviar, { claveManual, vigente, onProgreso }) {
    async function procesar() {
        if (!vigente()) return;
        const ventas = await listarVentas(identidad.tenantId);
        const pendientes = ventas.filter(v => String(v.usuarioId) === String(identidad.usuarioId) &&
            puedeEnviar(v, Date.now(), claveManual));
        pendientes.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
        for (const [indice, venta] of pendientes.entries()) {
            if (!vigente()) break;
            onProgreso(indice + 1, pendientes.length);
            const resultado = await enviarVenta(venta, identidad, enviar);
            await guardarResultado(venta, resultado);
        }
    }

    // Releer dentro del bloqueo evita enviar el lote ya confirmado por otra pestaña.
    if (navigator.locks) {
        return navigator.locks.request(`pos:ventas:${identidad.tenantId}:${identidad.usuarioId}`, procesar);
    }
    return procesar();
}
