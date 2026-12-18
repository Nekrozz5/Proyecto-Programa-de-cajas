'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { solicitarAutorizacionDescuentoAction } from '../../../server/actions/ventas.actions';
import { cancelarAutorizacionAction } from '../../../server/actions/supervisor.actions';

async function cancelarPendiente(id) {
    try {
        return (await cancelarAutorizacionAction(id)).ok;
    } catch {
        // Sin red solo se puede retirar el permiso local. El servidor limita su vigencia.
        return false;
    }
}

export function useSupervisor(firma) {
    const actual = useRef(null);
    const [estado, setEstado] = useState(null);
    const [error, setError] = useState('');

    function cambiar(nuevo, mensaje = '') {
        actual.current = nuevo;
        setEstado(nuevo);
        setError(mensaje);
    }

    function descartar(mensaje) {
        const anterior = actual.current;
        cambiar(null, mensaje);
        if (anterior?.autorizacionId) void cancelarPendiente(anterior.autorizacionId);
    }

    useLayoutEffect(() => {
        setError('');
        return () => {
            const anterior = actual.current;
            // Una respuesta perdida puede corresponder a una venta ya confirmada.
            if (!anterior || anterior.enviado) return;
            descartar();
        };
    }, [firma]);

    useLayoutEffect(() => {
        if (!estado?.autorizacionId || estado.enviado) return;
        const timer = setTimeout(() => {
            if (actual.current === estado) descartar('La aprobación venció. Solicita otra.');
        }, Math.max(0, Date.parse(estado.expiraEn) - Date.now()));
        return () => clearTimeout(timer);
    }, [estado]);

    async function solicitar(venta, subtotalBruto, nombreUsuario, pin) {
        if (!firma || actual.current) return;
        const solicitud = { solicitando: true };
        cambiar(solicitud);
        try {
            const res = await solicitarAutorizacionDescuentoAction({ venta, subtotalBruto, nombreUsuario, pin });
            if (actual.current !== solicitud) {
                if (res.ok) void cancelarPendiente(res.data.autorizacionId);
                return;
            }
            if (!res.ok) {
                cambiar(null, res.error || 'No se pudo aprobar. Vuelve a intentarlo.');
                return;
            }
            cambiar({ ...res.data, venta });
        } catch {
            if (actual.current === solicitud) cambiar(null, 'Comprueba la conexión y vuelve a solicitar la aprobación.');
        }
    }

    function iniciarEnvio() {
        const aprobacion = actual.current;
        if (!aprobacion?.autorizacionId) return null;
        if (!aprobacion.enviado && Date.parse(aprobacion.expiraEn) <= Date.now()) {
            descartar('La aprobación venció. Solicita otra.');
            return null;
        }
        cambiar({ ...aprobacion, enviado: true });
        return { ...aprobacion.venta, autorizacionId: aprobacion.autorizacionId };
    }

    async function cancelarIncierto() {
        const pendiente = actual.current;
        if (!pendiente?.enviado) return true;
        // La cancelación y el consumo compiten por la misma fila en PostgreSQL.
        if (!await cancelarPendiente(pendiente.autorizacionId)) return false;
        cambiar(null);
        return true;
    }

    return {
        estado, error, solicitar, iniciarEnvio, descartar, cancelarIncierto,
        confirmar: () => cambiar(null)
    };
}
