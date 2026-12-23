'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

const Conexion = createContext(null);

export function useConectividad() {
    return useContext(Conexion);
}

// El navegador puede tener red sin alcanzar el POS (portal cautivo o servidor caído).
async function respondeServidor() {
    if (!navigator.onLine) return false;
    try {
        const respuesta = await fetch('/api/health', {
            cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000)
        });
        return respuesta.ok && (await respuesta.json()).status === 'ok';
    } catch {
        return false;
    }
}

function Bloqueo({ comprobar }) {
    const dialogo = useRef(null);
    const [verificando, setVerificando] = useState(false);
    useLayoutEffect(() => {
        const aviso = dialogo.current;
        aviso.showModal();
        // Evita también los atajos globales de caja y los lectores de barras.
        const detener = evento => evento.stopPropagation();
        window.addEventListener('keydown', detener, true);
        return () => {
            window.removeEventListener('keydown', detener, true);
            aviso.close();
        };
    }, []);
    return (
        <dialog ref={dialogo} aria-labelledby="conexion-titulo" aria-describedby="conexion-mensaje"
            onCancel={evento => evento.preventDefault()}
            className="m-auto w-[calc(100%_-_2rem)] max-w-sm rounded-2xl bg-white p-6 text-slate-900 shadow-xl backdrop:bg-slate-950/75">
            <h2 id="conexion-titulo" className="text-xl font-bold">Sin conexión</h2>
            <p id="conexion-mensaje" className="my-4 text-sm leading-6">
                El sistema está en pausa hasta recuperar la conexión con el servidor.
                Si estabas cobrando, revisa el historial antes de volver a cobrar.
            </p>
            <button type="button" disabled={verificando}
                onClick={async () => {
                    setVerificando(true);
                    await comprobar();
                    setVerificando(false);
                }}
                className="min-h-11 w-full rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white disabled:opacity-60">
                {verificando ? 'Comprobando…' : 'Comprobar conexión'}
            </button>
        </dialog>
    );
}

export default function ConexionServidor({ children }) {
    const [estado, setEstado] = useState(null);
    const enCurso = useRef(null);
    const comprobar = useCallback(() => {
        // El sondeo y la comprobación previa a cobrar pueden coincidir.
        if (enCurso.current) return enCurso.current;
        const solicitud = respondeServidor().then(disponible => {
            if (enCurso.current !== solicitud) return false;
            enCurso.current = null;
            setEstado(disponible);
            return disponible;
        });
        enCurso.current = solicitud;
        return solicitud;
    }, []);
    useEffect(() => {
        const verificar = () => { void comprobar(); };
        const interrumpir = () => {
            enCurso.current = null;
            setEstado(false);
        };
        verificar();
        window.addEventListener('online', verificar);
        window.addEventListener('offline', interrumpir);
        return () => {
            enCurso.current = null;
            window.removeEventListener('online', verificar);
            window.removeEventListener('offline', interrumpir);
        };
    }, [comprobar]);
    useEffect(() => {
        const intervalo = window.setInterval(comprobar, estado === false ? 7000 : 30000);
        return () => window.clearInterval(intervalo);
    }, [comprobar, estado]);

    return (
        <Conexion.Provider value={{ conectado: estado === true, estaOffline: estado === false, comprobar }}>
            {children}
            {estado === false && <Bloqueo comprobar={comprobar} />}
        </Conexion.Provider>
    );
}
