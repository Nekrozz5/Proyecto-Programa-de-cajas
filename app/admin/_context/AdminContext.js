'use client';

import { createContext, useContext, useState, useEffect, useRef } from 'react';
import { obtenerMetricasInteligenciaAction } from '@/server/actions/admin.actions';
import { panelSedesAction } from '@/server/actions/sucursales.actions';
import { MARGEN_INICIAL } from '@/lib/rentabilidad-servicios';

const AdminContext = createContext(null);

export function AdminProvider({ children, soloSedes = false }) {
    const [cargando, setCargando] = useState(true);
    const [datos, setDatos] = useState({
        configuracionNegocio: null,
        cajasFisicas: [],
        cajasAbiertas: [],
        cajaAbierta: null,
        cajaAuditada: null,
        historialCajas: [],
        estadisticas: null,
        movimientos: [],
        desglosePagos: [],
        productos: [],
        insumos: [],
        presentacionesStock: [],
        usuarios: [],
        prediccionInsumos: [],
        kardexDetallado: { kardexInsumos: [] }
    });
    const [tendencias, setTendencias] = useState(null);
    const [metricasInteligencia, setMetricasInteligencia] = useState(null);
    const [cargandoMetricas, setCargandoMetricas] = useState(false);
    const [adminAutenticado, setAdminAutenticado] = useState(null);
    const [turnoAuditadoId, setTurnoAuditadoId] = useState(null);
    const [margenObjetivo, setMargenObjetivo] = useState(MARGEN_INICIAL);
    const [mensaje, setMensaje] = useState(null);
    const [error, setError] = useState(null);
    const [actualizadoResumen, setActualizadoResumen] = useState(null);
    const [errorResumen, setErrorResumen] = useState(null);
    const [errorMetricas, setErrorMetricas] = useState(null);
    const solicitudResumen = useRef(0);
    const solicitudMetricas = useRef(0);

    useEffect(() => {
        if (!mensaje) return;
        const temporizador = setTimeout(() => setMensaje(null), 7000);
        return () => clearTimeout(temporizador);
    }, [mensaje]);

    function limpiarAlertas() {
        setMensaje(null);
        setError(null);
    }

    async function cargarMetricasInteligencia(dias = 30) {
        const id = ++solicitudMetricas.current;
        setErrorMetricas(null);
        try {
            setCargandoMetricas(true);
            const res = await obtenerMetricasInteligenciaAction({ dias });
            if (id !== solicitudMetricas.current) return null;
            if ((res?.ok || res?.success) && res?.data) {
                setMetricasInteligencia(res.data);
                return res.data;
            }
            setErrorMetricas(res?.error || 'No se pudieron consultar las alertas.');
        } catch (err) {
            if (id === solicitudMetricas.current) setErrorMetricas('No se pudieron consultar las alertas.');
        } finally {
            if (id === solicitudMetricas.current) setCargandoMetricas(false);
        }
        return null;
    }

    async function cargarTodo(cajaAuditadaOpcional = turnoAuditadoId, { mostrarCarga = true } = {}) {
        const id = ++solicitudResumen.current;
        setActualizadoResumen(null);
        setErrorResumen(null);
        setTendencias(null);
        try {
            if (mostrarCarga) setCargando(true);
            if (soloSedes) {
                // El paso 2 cierra las consultas generales, incluso con una sede.
                setAdminAutenticado(null);
                const panel = await panelSedesAction();
                if (id !== solicitudResumen.current) return false;
                if (!panel.ok) throw new Error('Se requiere una sesión administrativa con acceso a la sede del ensayo.');
                setDatos(panel.data);
                setAdminAutenticado(panel.data.usuario);
                setError(null);
                return true;
            }
            const urlCaja = cajaAuditadaOpcional ? `/api/caja?cajaAuditadaId=${cajaAuditadaOpcional}` : '/api/caja';
            const resCaja = await fetch(urlCaja);
            const dataCaja = await resCaja.json();
            if (id !== solicitudResumen.current) return false;

            if (!resCaja.ok) {
                if (resCaja.status === 401 || resCaja.status === 403) setAdminAutenticado(null);
                throw new Error(dataCaja.error || 'Error al consultar /api/caja');
            }

            setDatos(dataCaja);
            setError(null);

            const sesionAdminValida = dataCaja.usuarioSesion && ['admin', 'propietario', 'developer'].includes(dataCaja.usuarioSesion.rol);
            if (sesionAdminValida) {
                setAdminAutenticado(dataCaja.usuarioSesion);
                const resRep = await fetch('/api/reportes').catch(() => null);
                if (id !== solicitudResumen.current) return false;
                if (resRep?.ok) {
                    const dataRep = await resRep.json();
                    if (id !== solicitudResumen.current) return false;
                    setTendencias(dataRep);
                }
                setActualizadoResumen(new Date().toISOString());
                // Carga asíncrona de métricas de inteligencia bajo demanda / al inicio
                cargarMetricasInteligencia(30);
            } else {
                setAdminAutenticado(null);
            }
            return true;
        } catch (err) {
            if (id === solicitudResumen.current) {
                setError(err.message);
                setErrorResumen(err.message || 'No se pudo actualizar el resumen.');
            }
            return false;
        } finally {
            if (id === solicitudResumen.current) setCargando(false);
        }
    }

    useEffect(() => {
        cargarTodo();
        if (!soloSedes) return;
        const revisar = () => void cargarTodo();
        window.addEventListener('focus', revisar);
        return () => {
            ++solicitudResumen.current;
            window.removeEventListener('focus', revisar);
        };
    }, []);

    // Cierre automático de sesión por inactividad para developer y administradores
    useEffect(() => {
        if (!adminAutenticado) return;

        const MINUTOS_INACTIVIDAD = adminAutenticado.rol === 'developer' ? 15 : 20;
        const TIEMPO_LIMITE_MS = MINUTOS_INACTIVIDAD * 60 * 1000;
        let timerInactividad = null;

        const reiniciarTemporizador = () => {
            if (timerInactividad) clearTimeout(timerInactividad);
            timerInactividad = setTimeout(async () => {
                try {
                    await fetch('/api/auth', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ accion: 'logout' })
                    });
                } catch (_) {}
                setAdminAutenticado(null);
                const rolLabel = adminAutenticado.rol === 'propietario' ? 'Propietario(a)' : adminAutenticado.rol === 'admin' ? 'Administrador' : adminAutenticado.rol === 'developer' ? 'Desarrollador' : adminAutenticado.rol;
                setError(`Tu sesión de ${rolLabel} se ha cerrado automáticamente tras ${MINUTOS_INACTIVIDAD} minutos de inactividad por seguridad.`);
            }, TIEMPO_LIMITE_MS);
        };

        const eventos = ['mousedown', 'mousemove', 'keydown', 'scroll', 'touchstart'];
        eventos.forEach((ev) => window.addEventListener(ev, reiniciarTemporizador, { passive: true }));
        reiniciarTemporizador();

        return () => {
            if (timerInactividad) clearTimeout(timerInactividad);
            eventos.forEach((ev) => window.removeEventListener(ev, reiniciarTemporizador));
        };
    }, [adminAutenticado]);

    async function handleLogout() {
        ++solicitudResumen.current;
        ++solicitudMetricas.current;
        try {
            await fetch('/api/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accion: 'logout' })
            });
        } catch (err) {
            console.error('Error al cerrar sesión:', err);
        }
        setAdminAutenticado(null);
    }

    async function seleccionarTurnoParaAuditar(cajaId) {
        setTurnoAuditadoId(cajaId);
        if (await cargarTodo(cajaId)) {
            setMensaje(`Auditando Turno #${cajaId}. Los indicadores, movimientos y el botón de descarga PDF ahora apuntan a este turno.`);
        }
    }

    const value = {
        datos,
        setDatos,
        tendencias,
        setTendencias,
        metricasInteligencia,
        setMetricasInteligencia,
        cargandoMetricas,
        actualizadoResumen,
        errorResumen,
        errorMetricas,
        cargarMetricasInteligencia,
        recargarMetricasInteligencia: cargarMetricasInteligencia,
        cargando,
        setCargando,
        adminAutenticado,
        setAdminAutenticado,
        turnoAuditadoId,
        setTurnoAuditadoId,
        margenObjetivo,
        setMargenObjetivo,
        cargarTodo,
        mensaje,
        setMensaje,
        error,
        setError,
        limpiarAlertas,
        seleccionarTurnoParaAuditar,
        handleLogout
    };

    return <AdminContext.Provider value={value}>{children}</AdminContext.Provider>;
}

export function useAdmin() {
    const context = useContext(AdminContext);
    if (!context) {
        throw new Error('useAdmin debe usarse dentro de un AdminProvider');
    }
    return context;
}

export const useAdminContext = useAdmin;

export default AdminContext;
