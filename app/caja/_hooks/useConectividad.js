'use client';

import { useEffect, useState } from 'react';
import { verificarConexion } from '../_lib/conectividad';

export function useConectividad() {
    const [estaOffline, setEstaOffline] = useState(false);
    const [ultimaVerificacion, setUltimaVerificacion] = useState(null);

    useEffect(() => {
        let vigente = true;
        let secuencia = 0;
        setEstaOffline(!navigator.onLine);

        async function comprobar() {
            const intento = ++secuencia;
            const conectado = await verificarConexion();
            if (vigente && intento === secuencia) {
                setEstaOffline(!conectado);
                setUltimaVerificacion(new Date().toISOString());
            }
        }

        const alCambiarRed = () => { void comprobar(); };
        void comprobar();
        const intervalo = window.setInterval(comprobar, 30000);
        window.addEventListener('online', alCambiarRed);
        window.addEventListener('offline', alCambiarRed);
        return () => {
            vigente = false;
            window.clearInterval(intervalo);
            window.removeEventListener('online', alCambiarRed);
            window.removeEventListener('offline', alCambiarRed);
        };
    }, []);

    return { estaOffline, ultimaVerificacion };
}
