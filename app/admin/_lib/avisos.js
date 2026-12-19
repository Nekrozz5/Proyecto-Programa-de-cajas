import { useCallback, useEffect, useRef, useState } from 'react';
import {
    contarAvisosAction, listarAvisosAction, detalleAvisoAction, marcarAvisosLeidosAction
} from '../../../server/actions/avisos.actions';

export const FILTROS_INICIALES = { estado: 'activos', origen: '', prioridad: '' };

export function useAvisos(alOcultar) {
    const [totales, setTotales] = useState(null);
    const [pagina, setPagina] = useState(null);
    const [detalle, setDetalle] = useState(null);
    const [ocupado, setOcupado] = useState(true);
    const [error, setError] = useState(null);
    const vista = useRef(null);
    const solicitud = useRef(0);
    const sesionInvalidada = useRef(false);

    const ejecutar = useCallback(async (operacion) => {
        if (sesionInvalidada.current) return;
        const id = ++solicitud.current;
        setOcupado(true);
        setError(null);

        async function consultar(accion, datos) {
            const resultado = await accion(datos);
            if (solicitud.current !== id) return null;
            if (!resultado.ok) throw Object.assign(new Error('Falló la consulta de avisos.'), { status: resultado.status });
            if (vista.current && resultado.data.vista !== vista.current) {
                throw Object.assign(new Error('Cambió la vista de avisos.'), { status: 409 });
            }
            vista.current = resultado.data.vista;
            return resultado.data;
        }

        try {
            await operacion(consultar);
        } catch (fallo) {
            if (solicitud.current !== id) return;
            const cambioSesion = [401, 403, 409].includes(fallo?.status);
            sesionInvalidada.current = cambioSesion;
            setTotales(null);
            setPagina(null);
            setDetalle(null);
            setError({
                cambioSesion,
                mensaje: cambioSesion
                    ? 'La sesión de avisos cambió o dejó de estar disponible.'
                    : fallo?.status === 404
                        ? 'El aviso o su objeto ya no está disponible.'
                        : 'No se pudieron cargar o actualizar los avisos.'
            });
        } finally {
            if (solicitud.current === id) setOcupado(false);
        }
    }, []);

    const contar = useCallback(() => ejecutar(async consultar => {
        const datos = await consultar(contarAvisosAction);
        if (datos) setTotales(datos);
    }), [ejecutar]);

    useEffect(() => {
        function ocultar() {
            ++solicitud.current;
            setTotales(null);
            setPagina(null);
            setDetalle(null);
            alOcultar();
        }
        function alCambiarVisibilidad() {
            if (document.hidden) ocultar();
            else contar();
        }
        function alRestaurar(evento) {
            if (evento.persisted) contar();
        }

        if (!document.hidden) contar();
        document.addEventListener('visibilitychange', alCambiarVisibilidad);
        window.addEventListener('pagehide', ocultar);
        window.addEventListener('pageshow', alRestaurar);
        return () => {
            ++solicitud.current;
            document.removeEventListener('visibilitychange', alCambiarVisibilidad);
            window.removeEventListener('pagehide', ocultar);
            window.removeEventListener('pageshow', alRestaurar);
        };
    }, [alOcultar, contar]);

    async function cargarPagina(consultar, filtros, antesDe) {
        const datos = await consultar(contarAvisosAction);
        if (!datos) return;
        const { estado, origen, prioridad } = filtros;
        const lista = await consultar(listarAvisosAction, {
            vista: datos.vista, estado,
            ...(origen && { origen }),
            ...(prioridad && { prioridad }),
            ...(antesDe && { antesDe })
        });
        if (!lista) return;
        setTotales(datos);
        setPagina({ ...lista, antesDe });
    }

    function actualizar(filtros, antesDe = null) {
        setPagina(null);
        setDetalle(null);
        return ejecutar(consultar => cargarPagina(consultar, filtros, antesDe));
    }

    function verDetalle(id) {
        setDetalle(null);
        if (detalle?.id === id) return;
        return ejecutar(async consultar => {
            const datos = await consultar(detalleAvisoAction, { vista: vista.current, id });
            if (datos) setDetalle(datos.aviso);
        });
    }

    function marcarLeidos(ids, filtros) {
        setPagina(null);
        setDetalle(null);
        return ejecutar(async consultar => {
            const datos = await consultar(marcarAvisosLeidosAction, { vista: vista.current, ids });
            if (datos) await cargarPagina(consultar, filtros, null);
        });
    }

    return { totales, pagina, detalle, ocupado, error, actualizar, verDetalle, marcarLeidos };
}
