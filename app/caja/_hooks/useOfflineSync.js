'use client';

import { useEffect, useRef, useState } from 'react';
import { registrarVentaAction } from '@/server/actions/ventas.actions';
import { escucharVentas, resumenCola, sedeLocal } from '../_lib/offline-db';
import { puedeEnviar, sincronizarVentasPendientes } from '../_lib/offline-sync';

export function useOfflineSync(ambito, conectado) {
    const { tenantId, usuarioId } = ambito || {};
    const [resumen, setResumen] = useState(null);
    const [progreso, setProgreso] = useState(null);
    const reintento = useRef(null);
    const origen = tenantId && usuarioId ? JSON.stringify(ambito) : null;

    useEffect(() => {
        setProgreso(null);
        if (!origen) {
            setResumen(null);
            return;
        }
        let activo = true;
        let procesando = false;
        let cambio = false;
        let reintentoPendiente;
        let temporizador;
        const vigente = () => activo;

        async function revisar(claveManual) {
            if (!activo) return;
            if (procesando) {
                if (claveManual) reintentoPendiente = claveManual;
                cambio = true;
                return;
            }
            procesando = true;
            clearTimeout(temporizador);
            try {
                const { propias, otras, conciliar } = await resumenCola(tenantId);
                if (!activo) return;
                // El estado de React no necesita guardar datos de clientes ni el detalle de pagos.
                const tickets = propias.map(({ claveVenta, cajaId, timestamp, estado, movimientoId, tipoError, errorMensaje, proximoIntento }) =>
                    ({ claveVenta, cajaId, timestamp, estado, movimientoId, tipoError, errorMensaje, proximoIntento }));
                setResumen({ origen, tickets, otras, conciliar });
                if (!conectado) return;

                const ahora = Date.now();
                if (propias.some(v => puedeEnviar(v, ahora, claveManual))) {
                    // Otra pestaña pudo cambiar la cookie desde la última carga.
                    const enviar = async payload => {
                        const respuesta = await fetch('/api/caja', { cache: 'no-store' });
                        const sesion = respuesta.ok && (await respuesta.json()).usuarioSesion;
                        if (!activo || !sesion || sesion.tenantId !== tenantId ||
                            String(sesion.id) !== String(usuarioId) || sedeLocal(sesion) !== ambito.sedeId ||
                            (sesion.deviceId ?? null) !== ambito.deviceId || sesion.rol !== ambito.rol) {
                            return { ok: false, status: 401, error: 'Verifica la sesión y terminal originales.' };
                        }
                        return registrarVentaAction(payload);
                    };
                    await sincronizarVentasPendientes({ tenantId, usuarioId }, enviar, {
                        claveManual, vigente,
                        onProgreso: (actual, total) => setProgreso({ actual, total })
                    });
                    cambio = true;
                } else {
                    const fechas = propias.filter(v => v.tipoError === 'temporal' && v.estado === 'con_error' &&
                        Number.isFinite(v.proximoIntento)).map(v => v.proximoIntento);
                    if (fechas.length) temporizador = setTimeout(revisar, Math.max(0, Math.min(...fechas) - ahora));
                }
            } catch {
                if (activo) setResumen({ origen, error: 'No se pudo verificar la cola local. Revisa el almacenamiento y reintenta.' });
                cambio = false;
            } finally {
                procesando = false;
                if (activo && cambio) {
                    cambio = false;
                    const siguiente = reintentoPendiente;
                    reintentoPendiente = undefined;
                    void revisar(siguiente);
                } else if (activo) {
                    setProgreso(null);
                }
            }
        }

        reintento.current = revisar;
        const dejarDeEscuchar = escucharVentas(tenantId, () => void revisar());
        void revisar();
        return () => {
            activo = false;
            clearTimeout(temporizador);
            reintento.current = null;
            dejarDeEscuchar();
        };
    }, [origen, tenantId, usuarioId, conectado, ambito]);

    const actual = resumen?.origen === origen ? resumen : null;
    return {
        tickets: actual?.tickets || [],
        otras: actual?.otras || 0,
        conciliar: actual?.conciliar,
        error: actual?.error,
        progreso,
        reintentar: clave => reintento.current?.(clave)
    };
}
