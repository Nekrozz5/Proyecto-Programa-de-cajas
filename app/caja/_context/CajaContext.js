'use client';

import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { useCarrito } from '../_hooks/useCarrito';
import { useInactividad } from '../_hooks/useInactividad';
import { useConectividad } from '../_hooks/useConectividad';
import { useOfflineSync } from '../_hooks/useOfflineSync';
import { guardarCatalogoCache, obtenerCatalogoCache } from '../_lib/offline-db';
import { cambiarPasswordAction } from '@/server/actions/admin.actions';

const CajaContext = createContext(null);

export function CajaProvider({ children }) {
    const [cargando, setCargando] = useState(true);

    // Datos del negocio y del turno
    const [cajaAbierta, setCajaAbierta] = useState(null);
    const [cajasFisicas, setCajasFisicas] = useState([]);
    const [productos, setProductos] = useState([]);
    const [categorias, setCategorias] = useState([]);
    const [usuarios, setUsuarios] = useState([]);
    const [movimientos, setMovimientos] = useState([]);
    const [configuracionNegocio, setConfiguracionNegocio] = useState(null);
    const [usuarioActual, setUsuarioActual] = useState(null);
    const [siguienteNumeroFactura, setSiguienteNumeroFactura] = useState(1);

    // Estados de modales
    const [mostrarModalCobro, setMostrarModalCobro] = useState(false);
    const [productoParaPersonalizar, setProductoParaPersonalizar] = useState(null);
    const [mostrarModalArqueo, setMostrarModalArqueo] = useState(false);
    const [modalMovimientosConfig, setModalMovimientosConfig] = useState({ isOpen: false, tipo: 'ingreso' });

    // Comprobante de cierre ciego y último ticket
    const [confirmacionCierreCiego, setConfirmacionCierreCiego] = useState(null);
    const [ultimoTicket, setUltimoTicket] = useState(null);

    // Cambio de PIN propio para cajeros
    const [mostrarFormPin, setMostrarFormPin] = useState(false);
    const [pinActualCajero, setPinActualCajero] = useState('');
    const [nuevoPinCajero, setNuevoPinCajero] = useState('');

    // Mensajes y alertas
    const [mensaje, setMensaje] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
        if (!mensaje) return;
        const temporizador = setTimeout(() => setMensaje(null), 7000);
        return () => clearTimeout(temporizador);
    }, [mensaje]);

    const limpiarAlertas = useCallback(() => {
        setMensaje(null);
        setError(null);
    }, []);

    // Hook de gestión integral del Carrito
    const carritoHook = useCarrito({
        onError: setError,
        onLimpiarAlertas: limpiarAlertas
    });

    // Hook de Cierre por Inactividad para roles de alta seguridad (15 minutos)
    useInactividad(usuarioActual, (mensajeInactividad) => {
        setUsuarioActual(null);
        carritoHook.vaciarCarrito();
        setError(mensajeInactividad);
    });

    // Conectividad y sincronización offline
    const { estaOffline, ultimaVerificacion } = useConectividad();
    const tenantId = usuarioActual?.tenantId ?? null;
    const sincronizacion = useOfflineSync(tenantId, usuarioActual?.id, Boolean(ultimaVerificacion) && !estaOffline);
    const cargaActual = useRef(0);
    const sinConfirmar = useRef(new Set());

    useEffect(() => {
        setUltimoTicket(null);
    }, [tenantId, usuarioActual?.id]);

    useEffect(() => {
        if (!ultimoTicket?.offline) return;
        const ticket = sincronizacion.tickets.find(v => v.claveVenta === ultimoTicket.claveVenta);
        if (ticket?.estado === 'sincronizada') {
            setUltimoTicket({ ...ultimoTicket, offline: false, movimientoId: ticket.movimientoId });
        } else if (ticket?.estado === 'con_error') {
            setUltimoTicket(null);
        }
    }, [ultimoTicket, sincronizacion.tickets]);

    const cargarDatos = useCallback(async ({ enSegundoPlano = false } = {}) => {
        const carga = ++cargaActual.current;
        try {
            // Si no hay conexión, intentar cargar catálogo desde cache local
            if (estaOffline) {
                const tid = usuarioActual?.tenantId;
                if (tid) {
                    const cache = await obtenerCatalogoCache(tid).catch(() => null);
                    if (carga !== cargaActual.current) return;
                    if (cache) {
                        setConfiguracionNegocio(cache.configuracionNegocio);
                        setProductos(cache.productos || []);
                        setCategorias(cache.categorias || []);
                        // cajaAbierta, movimientos y usuarios no se actualizan offline
                        return;
                    }
                }
                // Sin cache y sin conexión — no hay nada que cargar
                setError('Sin conexión. Esperando reconexión para cargar datos.');
                return;
            }

            if (!enSegundoPlano) setCargando(true);
            const res = await fetch('/api/caja');
            const data = await res.json();
            if (carga !== cargaActual.current) return;
            if (!res.ok) throw new Error(data.error || 'Error al cargar datos de caja');

            setConfiguracionNegocio(data.configuracionNegocio);
            setCajaAbierta(data.cajaAbierta);
            setCajasFisicas(data.cajasFisicas || []);
            setProductos(data.productos || []);
            setCategorias(data.categorias || []);
            setUsuarios(data.usuarios || []);
            setMovimientos(data.cajaAbierta ? (data.movimientos || []) : []);
            setUsuarioActual(data.usuarioSesion || null);
            setSiguienteNumeroFactura(data.siguienteNumeroFactura || 1);

            // Guardar catálogo en cache para uso offline
            const tid = data.usuarioSesion?.tenantId;
            if (tid) {
                guardarCatalogoCache(tid, {
                    configuracionNegocio: data.configuracionNegocio,
                    productos: data.productos || [],
                    categorias: data.categorias || []
                }).catch(() => {
                    // Fallo silencioso — el cache es un complemento, no bloquea
                });
            }
        } catch (err) {
            if (carga === cargaActual.current) setError(err.message);
        } finally {
            if (carga === cargaActual.current) setCargando(false);
        }
    }, [estaOffline, usuarioActual?.tenantId]);

    useEffect(() => {
        cargarDatos();
    }, [cargarDatos]);

    // La consulta de reconexión puede terminar antes del commit del lote.
    useEffect(() => {
        const nuevas = sincronizacion.tickets.some(v =>
            v.estado === 'sincronizada' && sinConfirmar.current.has(v.claveVenta)
        );
        sinConfirmar.current = new Set(sincronizacion.tickets
            .filter(v => v.estado !== 'sincronizada').map(v => v.claveVenta));
        if (nuevas && !estaOffline) void cargarDatos({ enSegundoPlano: true });
    }, [sincronizacion.tickets, estaOffline, cargarDatos]);

    async function cerrarSesion() {
        limpiarAlertas();
        try {
            await fetch('/api/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accion: 'logout' })
            });
        } catch (err) {
            console.error('Error al cerrar sesión:', err);
        }
        setUsuarioActual(null);
        carritoHook.vaciarCarrito();
    }

    async function handleCambiarMiPin(e) {
        if (e && e.preventDefault) e.preventDefault();
        limpiarAlertas();
        try {
            const res = await cambiarPasswordAction({
                usuarioObjetivoId: usuarioActual.id,
                pinActual: pinActualCajero,
                nuevoPin: nuevoPinCajero
            });
            if (!res.ok) throw new Error(res.error || 'Error al cambiar la contraseña / PIN.');
            setMensaje('Tu contraseña / PIN se actualizó correctamente.');
            setMostrarFormPin(false);
            setPinActualCajero('');
            setNuevoPinCajero('');
        } catch (err) {
            setError(err.message);
        }
    }

    // Manejo de selección de productos desde el Catálogo
    function handleSeleccionarProducto(prod) {
        limpiarAlertas();
        if (prod.grupos_modificadores && prod.grupos_modificadores.length > 0) {
            setProductoParaPersonalizar(prod);
        } else {
            carritoHook.agregarAlCarrito(prod, []);
        }
    }

    function handleConfirmarModificadores(prod, opcionesElegidas) {
        carritoHook.agregarAlCarrito(prod, opcionesElegidas);
    }

    // Callbacks de éxito
    async function handleVentaExitosa(datosVenta) {
        setUltimoTicket({ ...datosVenta, operador: usuarioActual?.nombre || 'Cajero' });
        carritoHook.vaciarCarrito();
        if (datosVenta.offline) {
            setMensaje('Venta guardada localmente. Se enviará al servidor cuando vuelva la conexión.');
            // No recargamos datos del servidor — estamos offline
            return;
        }
        const avisoFiscal = datosVenta.tipoComprobante === 'factura'
            ? ` Estado fiscal: ${datosVenta.estadoFiscal?.estado || 'pendiente'}. ${datosVenta.estadoFiscal?.motivo || ''}`
            : '';
        setMensaje(`Venta #${datosVenta.movimientoId} registrada exitosamente. Cambio entregado: Bs ${Number(datosVenta.cambio || 0).toFixed(2)}.${avisoFiscal}`);
        await cargarDatos();
    }

    async function handleCierreExitoso(datosArqueo) {
        setConfirmacionCierreCiego(datosArqueo);
        carritoHook.vaciarCarrito();
        setMensaje('Caja cerrada con Arqueo Ciego. Los resultados de diferencias fueron enviados a Administración.');
        await cargarDatos();
    }

    async function handleMovimientoExitoso(msg) {
        setMensaje(msg);
        await cargarDatos();
    }

    async function handleTurnoAbierto(cajaId, msg) {
        setConfirmacionCierreCiego(null);
        setMensaje(msg);
        await cargarDatos();
    }

    // Funciones de control de modales
    const abrirModalCobro = () => {
        limpiarAlertas();
        setMostrarModalCobro(true);
    };
    const cerrarModalCobro = () => setMostrarModalCobro(false);

    const abrirModalArqueo = () => {
        limpiarAlertas();
        setMostrarModalArqueo(true);
    };
    const cerrarModalArqueo = () => setMostrarModalArqueo(false);

    const abrirModalMovimientos = (tipo = 'ingreso') => {
        limpiarAlertas();
        setModalMovimientosConfig({ isOpen: true, tipo });
    };
    const cerrarModalMovimientos = () => setModalMovimientosConfig({ isOpen: false, tipo: 'ingreso' });

    const value = {
        cargando,
        setCargando,
        cajaAbierta,
        setCajaAbierta,
        cajasFisicas,
        setCajasFisicas,
        productos,
        setProductos,
        categorias,
        setCategorias,
        usuarios,
        setUsuarios,
        movimientos,
        setMovimientos,
        configuracionNegocio,
        setConfiguracionNegocio,
        usuarioActual,
        setUsuarioActual,
        cargarDatos,
        cerrarSesion,
        // Alertas
        mensaje,
        setMensaje,
        error,
        setError,
        limpiarAlertas,
        // Offline
        estaOffline,
        sincronizacion,
        ultimaVerificacion,
        // Modales y sus configuraciones
        mostrarModalCobro,
        setMostrarModalCobro,
        abrirModalCobro,
        cerrarModalCobro,
        productoParaPersonalizar,
        setProductoParaPersonalizar,
        mostrarModalArqueo,
        setMostrarModalArqueo,
        abrirModalArqueo,
        cerrarModalArqueo,
        modalMovimientosConfig,
        setModalMovimientosConfig,
        abrirModalMovimientos,
        cerrarModalMovimientos,
        // Comprobantes
        confirmacionCierreCiego,
        setConfirmacionCierreCiego,
        ultimoTicket,
        setUltimoTicket,
        // PIN cajero
        mostrarFormPin,
        setMostrarFormPin,
        pinActualCajero,
        setPinActualCajero,
        nuevoPinCajero,
        setNuevoPinCajero,
        handleCambiarMiPin,
        // Handlers de negocio y catálogo
        handleSeleccionarProducto,
        handleConfirmarModificadores,
        handleVentaExitosa,
        handleCierreExitoso,
        handleMovimientoExitoso,
        handleTurnoAbierto,
        siguienteNumeroFactura,
        setSiguienteNumeroFactura,
        // Estado y métodos del carrito
        ...carritoHook
    };

    return <CajaContext.Provider value={value}>{children}</CajaContext.Provider>;
}

export function useCaja() {
    const context = useContext(CajaContext);
    if (!context) {
        throw new Error('useCaja debe usarse dentro de un CajaProvider');
    }
    return context;
}

export const useCajaContext = useCaja;

export default CajaContext;
