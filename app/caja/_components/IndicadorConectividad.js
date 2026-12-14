'use client';

import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, LoaderCircle } from 'lucide-react';

export default function IndicadorConectividad({ estaOffline, ventasPendientes = 0, sincronizando = false, progreso = { actual: 0, total: 0 } }) {
    const [mostrarCompletado, setMostrarCompletado] = useState(false);
    const sincronizaba = useRef(false);

    useEffect(() => {
        if (sincronizando) {
            sincronizaba.current = true;
            setMostrarCompletado(false);
            return;
        }
        if (estaOffline) {
            sincronizaba.current = false;
            setMostrarCompletado(false);
            return;
        }
        if (!sincronizaba.current || ventasPendientes > 0) return;
        sincronizaba.current = false;
        setMostrarCompletado(true);
        const temporizador = window.setTimeout(() => setMostrarCompletado(false), 5000);
        return () => window.clearTimeout(temporizador);
    }, [sincronizando, estaOffline, ventasPendientes]);

    if (sincronizando) {
        return (
            <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-sm font-medium text-sky-700">
                <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                Sincronizando {progreso.actual} de {progreso.total} ventas...
            </span>
        );
    }

    if (estaOffline) {
        return (
            <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-sm font-medium text-red-700">
                <span className="h-2 w-2 rounded-full bg-red-500" aria-hidden="true" />
                Sin conexión{ventasPendientes > 0 && ` · ${ventasPendientes} venta${ventasPendientes === 1 ? '' : 's'} guardada${ventasPendientes === 1 ? '' : 's'}`}
            </span>
        );
    }

    if (mostrarCompletado) {
        return (
            <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-sm font-medium text-emerald-700">
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                Sincronización completada
            </span>
        );
    }

    return (
        <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-sm text-slate-500">
            <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
            En línea
        </span>
    );
}
