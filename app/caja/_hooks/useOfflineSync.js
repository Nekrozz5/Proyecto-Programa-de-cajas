'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { contarVentasPendientes } from '../_lib/offline-db';
import { sincronizarVentasPendientes } from '../_lib/offline-sync';
import { verificarConexion } from '../_lib/conectividad';

export function useOfflineSync(tenantId, estaOffline) {
    const [sincronizando, setSincronizando] = useState(false);
    const [progreso, setProgreso] = useState({ actual: 0, total: 0 });
    const [totalPendientes, setTotalPendientes] = useState(0);
    const [ultimoError, setUltimoError] = useState(null);
    const enCurso = useRef(false);

    const actualizarTotal = useCallback(async () => {
        if (!tenantId) return;
        try {
            setTotalPendientes(await contarVentasPendientes(tenantId));
        } catch (error) {
            setUltimoError(error.message);
        }
    }, [tenantId]);

    useEffect(() => {
        if (!tenantId) return;
        void actualizarTotal();
        const alCambiar = (evento) => {
            if (evento.detail?.tenantId === tenantId) void actualizarTotal();
        };
        window.addEventListener('pos:ventas-pendientes', alCambiar);
        return () => window.removeEventListener('pos:ventas-pendientes', alCambiar);
    }, [tenantId, actualizarTotal]);

    useEffect(() => {
        if (!tenantId || estaOffline || enCurso.current) return;
        let vigente = true;
        enCurso.current = true;
        verificarConexion().then(async (conectado) => {
            if (!conectado || !vigente) return null;
            const pendientes = await contarVentasPendientes(tenantId);
            if (!pendientes || !vigente) return null;
            setSincronizando(true);
            setUltimoError(null);
            setProgreso({ actual: 0, total: pendientes });
            return sincronizarVentasPendientes(tenantId, (actual, total) => {
                if (vigente) setProgreso({ actual, total });
            });
        }).then((resultado) => {
            if (vigente && resultado?.errores) {
                setUltimoError(`${resultado.errores} venta(s) no se pudieron sincronizar.`);
            }
        }).catch((error) => {
            if (vigente) setUltimoError(error.message);
        }).finally(() => {
            enCurso.current = false;
            if (vigente) {
                setSincronizando(false);
                void actualizarTotal();
            }
        });
        return () => { vigente = false; };
    }, [tenantId, estaOffline, actualizarTotal]);

    return { sincronizando, progreso, totalPendientes, ultimoError };
}
