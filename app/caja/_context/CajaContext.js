'use client';

import { createContext, useContext, useState, useEffect, useCallback, useLayoutEffect, useRef, useMemo } from 'react';
import { useCarrito } from '../_hooks/useCarrito';
import { identidadEspera, useVentasEnEspera } from '../_hooks/useVentasEnEspera';
import { useInactividad } from '../_hooks/useInactividad';
import { useConectividad } from '../_hooks/useConectividad';
import { useOfflineSync } from '../_hooks/useOfflineSync';
import { guardarCatalogoCache, obtenerCatalogoCache, sedeLocal, vincularCaja } from '../_lib/offline-db';
import { claveFavoritosPos } from '../_lib/favoritos';
import { cambiarPasswordAction } from '@/server/actions/admin.actions';

const CajaContext = createContext(null);

function esIdMovimiento(id) {
    return /^[1-9]\d*$/.test(String(id));
}

function avisarSalida(tenantId) {
    if (!tenantId) return;
    try {
        localStorage.setItem('pos-salida', tenantId);
        localStorage.removeItem('pos-salida');
    } catch { /* El foco vuelve a verificar la sesión con el servidor. */ }
}

export function CajaProvider({ children }) {
    const [cargando, setCargando] = useState(true);

    // Datos del negocio y del turno
    const [cajaAbierta, setCajaAbierta] = useState(null);
    const [cajasFisicas, setCajasFisicas] = useState([]);
    const [productos, setProductos] = useState([]);
    const [catalogoServidor, setCatalogoServidor] = useState(null);
    const [categorias, setCategorias] = useState([]);
    const [usuarios, setUsuarios] = useState([]);
    const [movimientos, setMovimientos] = useState([]);
    const [configuracionNegocio, setConfiguracionNegocio] = useState(null);
    const [usuarioActual, setUsuarioActual] = useState(null);
    const [siguienteNumeroFactura, setSiguienteNumeroFactura] = useState(1);

    // Estados de modales
    const [mostrarModalCobro, setMostrarModalCobro] = useState(false);
    const modalCobroAbierto = useRef(false);
    const mesasAbiertas = useRef(false);
    const retiroAbierto = useRef(false);
    const [origenFocoCobro, setOrigenFocoCobro] = useState(null);
    const origenFocoModificadores = useRef(null);
    const enviandoCobro = useRef(false);
    const bloqueoEspera = useRef(false);
    const [productoParaPersonalizar, setProductoParaPersonalizar] = useState(null);
    const [mostrarModalArqueo, setMostrarModalArqueo] = useState(false);
    const [modalMovimientosConfig, setModalMovimientosConfig] = useState({ isOpen: false, tipo: 'ingreso' });

    // Comprobante de cierre ciego y último ticket
    const [confirmacionCierreCiego, setConfirmacionCierreCiego] = useState(null);
    const [registroTicket, setRegistroTicket] = useState(null);
    const [cerrandoSesion, setCerrandoSesion] = useState(false);

    // Cambio de PIN propio para cajeros
    const [mostrarFormPin, setMostrarFormPin] = useState(false);
    const [pinActualCajero, setPinActualCajero] = useState('');
    const [nuevoPinCajero, setNuevoPinCajero] = useState('');

    // Mensajes y alertas
    const [mensaje, setMensaje] = useState(null);
    const [error, setError] = useState(null);
    const [claveEsperaVerificada, setClaveEsperaVerificada] = useState(null);

    useEffect(() => {
        if (!mensaje) return;
        const temporizador = setTimeout(() => setMensaje(null), 7000);
        return () => clearTimeout(temporizador);
    }, [mensaje]);

    const limpiarAlertas = useCallback(() => {
        setMensaje(null);
        setError(null);
    }, []);

    // ModalCobro llama a este callback al enviar y comunica el resultado mediante
    // onError u onVentaExitosa. No se puede cerrar entre esos puntos.
    const limpiarAlertasVista = useCallback(() => {
        if (modalCobroAbierto.current) enviandoCobro.current = true;
        limpiarAlertas();
    }, [limpiarAlertas]);

    const mostrarErrorVista = useCallback(mensaje => {
        if (modalCobroAbierto.current) enviandoCobro.current = false;
        setError(mensaje);
    }, []);

    // Hook de gestión integral del Carrito
    const carritoHook = useCarrito({
        onError: setError,
        onLimpiarAlertas: limpiarAlertas,
        bloqueado: bloqueoEspera
    });

    const cargaActual = useRef(0);
    const reiniciarModalesPedido = useCallback(() => {
        modalCobroAbierto.current = false;
        enviandoCobro.current = false;
        setMostrarModalCobro(false);
        setMostrarModalArqueo(false);
        setProductoParaPersonalizar(null);
    }, []);

    // Hook de Cierre por Inactividad para roles de alta seguridad (15 minutos)
    useInactividad(usuarioActual, (mensajeInactividad) => {
        avisarSalida(usuarioActual?.tenantId);
        cargaActual.current++;
        reiniciarModalesPedido();
        setClaveEsperaVerificada(null);
        setUsuarioActual(null);
        carritoHook.vaciarCarrito();
        setError(mensajeInactividad);
    });

    // Conectividad y sincronización offline
    const { estaOffline, ultimaVerificacion } = useConectividad();
    const tenantId = usuarioActual?.tenantId ?? null;
    const operadorId = usuarioActual?.id;
    const cajaId = cajaAbierta?.id;
    const rol = usuarioActual?.rol;
    const conectado = Boolean(ultimaVerificacion) && !estaOffline;
    const sedeId = sedeLocal(usuarioActual);
    const deviceId = usuarioActual?.deviceId ?? null;
    const cajaFisicaId = cajaAbierta?.caja_fisica_id;
    const apertura = cajaAbierta?.veces_reabierta;
    const verificado = !cerrandoSesion && usuarioActual && usuarioActual === catalogoServidor?.sesion;
    const origenLocal = useMemo(() => verificado ? {
        tenantId, sedeId, deviceId, rol, usuarioId: operadorId, cajaId, cajaFisicaId, apertura
    } : null, [verificado, tenantId, sedeId, deviceId, rol, operadorId, cajaId, cajaFisicaId, apertura]);
    useLayoutEffect(() => vincularCaja(origenLocal), [origenLocal]);
    const sincronizacion = useOfflineSync(origenLocal, conectado);
    const sinConfirmar = useRef(new Set());
    const secuenciaTicket = useRef(0);
    const ambitoPedido = JSON.stringify([tenantId, sedeId, operadorId, cajaId, cajaAbierta?.caja_fisica_id,
        cajaAbierta?.veces_reabierta, usuarioActual?.deviceId, rol]);
    const ambitoTicket = useMemo(() => {
        if (cerrandoSesion || !tenantId || !operadorId || !cajaId) return null;
        return { clave: ambitoPedido };
    }, [cerrandoSesion, tenantId, operadorId, cajaId, ambitoPedido]);
    const ambitoVigente = useRef(null);
    const sesionLocal = JSON.stringify([tenantId, sedeId, deviceId, operadorId, rol]);
    useLayoutEffect(() => {
        setConfirmacionCierreCiego(null);
        setRegistroTicket(null);
        sinConfirmar.current.clear();
    }, [sesionLocal]);
    const ambitoPedidoPrevio = useRef(ambitoPedido);
    const { vaciarCarrito } = carritoHook;

    useLayoutEffect(() => {
        if (ambitoPedidoPrevio.current === ambitoPedido) return;
        ambitoPedidoPrevio.current = ambitoPedido;
        reiniciarModalesPedido();
        setModalMovimientosConfig({ isOpen: false, tipo: 'ingreso' });
        setMostrarFormPin(false);
        setPinActualCajero('');
        setNuevoPinCajero('');
        vaciarCarrito();
    }, [ambitoPedido, reiniciarModalesPedido, vaciarCarrito]);

    const claveEsperaActual = JSON.stringify(identidadEspera(usuarioActual, cajaAbierta));
    const identidad = useMemo(() => {
        if (cerrandoSesion || claveEsperaActual !== claveEsperaVerificada) return null;
        return JSON.parse(claveEsperaActual);
    }, [cerrandoSesion, claveEsperaActual, claveEsperaVerificada]);
    const identidadVigente = useRef(null);

    useLayoutEffect(() => {
        identidadVigente.current = identidad;
        return () => { identidadVigente.current = null; };
    }, [identidad]);

    const aplicarDatosCaja = useCallback(datos => {
        const sesion = datos.usuarioSesion || null;
        setConfiguracionNegocio(datos.configuracionNegocio);
        setCajaAbierta(datos.cajaAbierta);
        setCajasFisicas(datos.cajasFisicas || []);
        setProductos(datos.productos || []);
        setCatalogoServidor({ sesion, productos: datos.productos });
        setCategorias(datos.categorias || []);
        setUsuarios(datos.usuarios || []);
        setMovimientos(datos.cajaAbierta ? (datos.movimientos || []) : []);
        setUsuarioActual(sesion);
        setClaveEsperaVerificada(JSON.stringify(identidadEspera(datos.usuarioSesion, datos.cajaAbierta)));
        setSiguienteNumeroFactura(datos.siguienteNumeroFactura || 1);
    }, []);

    const invalidarSesion = useCallback(() => {
        cargaActual.current++;
        identidadVigente.current = null;
        ambitoVigente.current = null;
        setClaveEsperaVerificada(null);
        setUsuarioActual(null);
        setCargando(false);
        reiniciarModalesPedido();
        vaciarCarrito();
    }, [reiniciarModalesPedido, vaciarCarrito]);

    useEffect(() => {
        const alSalir = evento => {
            if (evento.key === 'pos-salida' && evento.newValue === tenantId) invalidarSesion();
        };
        window.addEventListener('storage', alSalir);
        return () => window.removeEventListener('storage', alSalir);
    }, [tenantId, invalidarSesion]);

    const verificarCatalogo = useCallback(async origen => {
        const respuesta = await fetch('/api/caja', { cache: 'no-store' });
        if (identidadVigente.current !== origen) throw new Error('La sesión o el turno cambió.');
        if ([401, 403].includes(respuesta.status)) invalidarSesion();
        if (!respuesta.ok) throw new Error('No se pudo verificar el catálogo y el turno.');
        const datos = await respuesta.json();
        if (identidadVigente.current !== origen) throw new Error('La sesión o el turno cambió.');
        const clave = JSON.stringify(identidadEspera(datos.usuarioSesion, datos.cajaAbierta));
        if (clave !== JSON.stringify(origen)) {
            cargaActual.current++;
            identidadVigente.current = null;
            ambitoVigente.current = null;
            setCargando(false);
            aplicarDatosCaja(datos);
            throw new Error('La sesión, la terminal o el turno cambió.');
        }
        if (!Array.isArray(datos.productos)) throw new Error('El catálogo vigente no está disponible.');
        setProductos(datos.productos);
        setCatalogoServidor(actual => ({ ...actual, productos: datos.productos }));
        return { productos: datos.productos, movimientos: datos.movimientos ?? [] };
    }, [aplicarDatosCaja, invalidarSesion]);

    const posOcupado = () => mesasAbiertas.current || retiroAbierto.current || modalCobroAbierto.current || enviandoCobro.current ||
        Boolean(productoParaPersonalizar || mostrarModalArqueo || modalMovimientosConfig.isOpen);
    const ventasEnEspera = useVentasEnEspera({
        identidad, conectado, verificarCatalogo, carritoHook, bloqueo: bloqueoEspera, posOcupado,
        onError: setError, onMensaje: setMensaje
    });
    const controlPerdido = ventasEnEspera.activo?.perdido;

    useEffect(() => {
        if (!controlPerdido || !modalCobroAbierto.current || enviandoCobro.current) return;
        reiniciarModalesPedido();
        setError('Se perdió el control del borrador antes de enviar el cobro.');
    }, [controlPerdido, reiniciarModalesPedido]);

    async function verificarCierre() {
        if (!ambitoTicket || ambitoVigente.current !== ambitoTicket) throw new Error('Verifica la sesión y el turno.');
        if (identidad) {
            const { movimientos } = await verificarCatalogo(identidad);
            await ventasEnEspera.conciliar(identidad, movimientos);
        } else {
            // Otros roles pueden cerrar según sus permisos, sin leer pedidos del titular.
            const respuesta = await fetch('/api/caja', { cache: 'no-store' });
            const datos = await respuesta.json();
            if (!respuesta.ok || datos.usuarioSesion?.tenantId !== tenantId ||
                sedeLocal(datos.usuarioSesion) !== sedeId || (datos.usuarioSesion.deviceId ?? null) !== deviceId ||
                String(datos.usuarioSesion.id) !== String(operadorId) || datos.usuarioSesion.rol !== rol ||
                String(datos.cajaAbierta?.id) !== String(cajaId) || datos.cajaAbierta.estado !== 'abierta' ||
                datos.cajaAbierta.veces_reabierta !== cajaAbierta.veces_reabierta) {
                throw new Error('Verifica la sesión y la apertura antes de cerrar.');
            }
        }
        if (ambitoVigente.current !== ambitoTicket) throw new Error('Cambió la sesión o el turno.');
    }

    useLayoutEffect(() => {
        ambitoVigente.current = ambitoTicket;
        return () => { ambitoVigente.current = null; };
    }, [ambitoTicket]);

    useEffect(() => {
        setRegistroTicket(actual => actual?.ambito === ambitoTicket ? actual : null);
    }, [ambitoTicket]);

    const ultimoRegistro = registroTicket?.ambito === ambitoTicket ? registroTicket : null;
    const ticketCola = ultimoRegistro?.local && sincronizacion.tickets.find(v =>
        v.claveVenta === ultimoRegistro.claveVenta && String(v.cajaId) === String(cajaId)
    );
    const movimientoConfirmado = ticketCola?.estado === 'sincronizada'
        ? ticketCola.movimientoId
        : null;
    const movimientoEnHistorial = ticketCola?.estado === 'sincronizada' && !esIdMovimiento(movimientoConfirmado)
        ? movimientos.find(m => m.clave_venta === ultimoRegistro.claveVenta &&
            String(m.usuario_id) === String(operadorId) && String(m.caja_id) === String(cajaId) &&
            m.tipo === 'ingreso' && m.categoria_contable === 'venta' && m.estado === 'completado')
        : null;
    const idRecuperado = esIdMovimiento(movimientoConfirmado) ? movimientoConfirmado : movimientoEnHistorial?.id;
    const movimientoId = ultimoRegistro?.movimientoId ?? idRecuperado;
    const ultimoTicket = ultimoRegistro && {
        ...ultimoRegistro,
        movimientoId,
        estadoLocal: ticketCola?.estado ?? (sincronizacion.error ? 'sin_verificar' : 'pendiente')
    };

    // Una vez asociado el movimiento, conservarlo aunque falle una lectura posterior de IndexedDB.
    useEffect(() => {
        if (!esIdMovimiento(idRecuperado)) return;
        setRegistroTicket(actual => actual === ultimoRegistro && !actual.movimientoId
            ? { ...actual, movimientoId: idRecuperado }
            : actual);
    }, [idRecuperado, ultimoRegistro]);

    const cargarDatos = useCallback(async ({ enSegundoPlano = false } = {}) => {
        const carga = ++cargaActual.current;
        try {
            // Si no hay conexión, intentar cargar catálogo desde cache local
            if (estaOffline) {
                const tid = usuarioActual?.tenantId;
                if (tid) {
                    const cache = await obtenerCatalogoCache(tid, sedeId).catch(() => null);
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

            // La reconexión no debe desmontar un cobro que conserva su clave de recuperación.
            if (!enSegundoPlano && !mesasAbiertas.current && !retiroAbierto.current && !modalCobroAbierto.current) setCargando(true);
            const res = await fetch('/api/caja');
            const data = await res.json();
            if (carga !== cargaActual.current) return;
            if ([401, 403].includes(res.status)) invalidarSesion();
            if (!res.ok) throw new Error(data.error || 'Error al cargar datos de caja');

            aplicarDatosCaja(data);

            // Guardar catálogo en cache para uso offline
            const tid = data.usuarioSesion?.tenantId;
            if (tid) {
                guardarCatalogoCache(tid, {
                    configuracionNegocio: data.configuracionNegocio,
                    productos: data.productos || [],
                    categorias: data.categorias || []
                }, sedeLocal(data.usuarioSesion)).catch(() => {
                    // Fallo silencioso — el cache es un complemento, no bloquea
                });
            }
        } catch (err) {
            if (carga === cargaActual.current) setError(err.message);
        } finally {
            if (carga === cargaActual.current) setCargando(false);
        }
    }, [aplicarDatosCaja, estaOffline, usuarioActual?.tenantId, sedeId, invalidarSesion]);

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
        if (enviandoCobro.current) return;
        limpiarAlertas();
        ambitoVigente.current = null;
        identidadVigente.current = null;
        cargaActual.current++;
        reiniciarModalesPedido();
        setClaveEsperaVerificada(null);
        setCerrandoSesion(true);
        setRegistroTicket(null);
        try {
            await fetch('/api/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accion: 'logout' })
            });
        } catch (err) {
            console.error('Error al cerrar sesión:', err);
        }
        avisarSalida(tenantId);
        setUsuarioActual(null);
        setCerrandoSesion(false);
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
        if (bloqueoEspera.current || modalCobroAbierto.current) return;
        limpiarAlertas();
        if (prod.grupos_modificadores && prod.grupos_modificadores.length > 0) {
            origenFocoModificadores.current = document.activeElement;
            setProductoParaPersonalizar(prod);
        } else {
            carritoHook.agregarAlCarrito(prod, []);
        }
    }

    function handleConfirmarModificadores(prod, opcionesElegidas) {
        carritoHook.agregarAlCarrito(prod, opcionesElegidas);
    }

    // Callbacks de éxito
    function registrarTicket(datosVenta) {
        const local = Boolean(datosVenta.offline);
        const idConfirmado = !local && esIdMovimiento(datosVenta.movimientoId) ? datosVenta.movimientoId : null;
        setRegistroTicket({
            ambito: ambitoTicket,
            secuencia: ++secuenciaTicket.current,
            claveVenta: datosVenta.claveVenta,
            movimientoId: idConfirmado,
            local,
            ejemplar: local || datosVenta.repetida ? 'copia' : 'original',
            montoTotal: datosVenta.montoTotal ?? datosVenta.monto,
            propina: datosVenta.propina,
            totalConPropina: datosVenta.totalConPropina,
            repetida: datosVenta.repetida,
            descuentoTotal: datosVenta.descuentoTotal ?? datosVenta.descuento,
            metodoPago: datosVenta.metodoPago,
            montoEfectivo: datosVenta.montoEfectivo,
            montoQr: datosVenta.montoQr,
            recibido: datosVenta.recibido ?? datosVenta.montoRecibido,
            cambio: datosVenta.cambio
        });
    }

    function handleCobroPersistente(venta, turnoId) {
        if (!ambitoTicket || ambitoVigente.current !== ambitoTicket) return;
        // Administración puede cobrar en otro turno. El ticket pertenece al turno de origen.
        if (String(turnoId) === String(cajaId)) registrarTicket(venta);
        void cargarDatos({ enSegundoPlano: true });
    }

    async function handleVentaExitosa(datosVenta) {
        if (!ambitoTicket || ambitoVigente.current !== ambitoTicket) return;
        enviandoCobro.current = false;
        registrarTicket(datosVenta);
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

    function marcarIntentoOriginal(secuencia) {
        setRegistroTicket(actual => actual?.secuencia === secuencia
            ? { ...actual, ejemplar: 'copia' }
            : actual);
    }

    async function handleCierreExitoso(datosArqueo) {
        if (ambitoVigente.current !== ambitoTicket) return;
        cargaActual.current++;
        identidadVigente.current = null;
        ambitoVigente.current = null;
        reiniciarModalesPedido();
        try {
            localStorage.setItem('pos-espera-cambio', crypto.randomUUID());
        } catch { /* Las demás pestañas verificarán el turno al recuperar el foco. */ }
        setRegistroTicket(null);
        setClaveEsperaVerificada(null);
        setCajaAbierta(null);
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
        setRegistroTicket(null);
        setConfirmacionCierreCiego(null);
        setMensaje(msg);
        await cargarDatos();
    }

    // Funciones de control de modales
    const abrirModalCobro = () => {
        if (bloqueoEspera.current || posOcupado()) return;
        limpiarAlertas();
        const origenFoco = document.activeElement;
        const abrir = () => {
            setOrigenFocoCobro(origenFoco);
            modalCobroAbierto.current = true;
            setMostrarModalCobro(true);
        };
        if (ventasEnEspera.activo) {
            if (!ventasEnEspera.activo.fila.intento && !ventasEnEspera.activo.perdido) {
                void ventasEnEspera.antesDeCobrar(abrir);
            }
            return;
        }
        try {
            if (carritoHook.finalizarCarrito(productos).carrito.length) abrir();
        } catch (err) {
            setError(err.message);
        }
    };
    const cerrarModalCobro = () => {
        if (enviandoCobro.current || ambitoVigente.current !== ambitoTicket) return;
        if (ventasEnEspera.activo?.fila.intento) setError(null);
        ventasEnEspera.retirarIntento();
        modalCobroAbierto.current = false;
        setMostrarModalCobro(false);
    };

    const abrirModalArqueo = () => {
        if (bloqueoEspera.current || modalCobroAbierto.current) return;
        limpiarAlertas();
        setMostrarModalArqueo(true);
    };
    const cerrarModalArqueo = () => setMostrarModalArqueo(false);

    const abrirModalMovimientos = (tipo = 'ingreso') => {
        if (bloqueoEspera.current || modalCobroAbierto.current) return;
        limpiarAlertas();
        setModalMovimientosConfig({ isOpen: true, tipo });
    };
    const cerrarModalMovimientos = () => setModalMovimientosConfig({ isOpen: false, tipo: 'ingreso' });

    const claveFavoritos = !cerrandoSesion && usuarioActual === catalogoServidor?.sesion
        ? claveFavoritosPos(usuarioActual)
        : null;

    const value = {
        cargando,
        setCargando,
        cajaAbierta,
        setCajaAbierta,
        cajasFisicas,
        setCajasFisicas,
        productos,
        // Una copia offline puede mostrar productos, pero no confirma sus bajas.
        catalogoConfirmado: productos === catalogoServidor?.productos,
        claveFavoritos,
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
        error: error || (!mostrarModalArqueo && !mostrarModalCobro && ventasEnEspera.aviso) || null,
        setError: mostrarErrorVista,
        limpiarAlertas: limpiarAlertasVista,
        // Offline
        estaOffline,
        conectado,
        sincronizacion,
        ultimaVerificacion,
        // Modales y sus configuraciones
        mostrarModalCobro,
        origenFocoCobro,
        origenFocoModificadores,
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
        ambitoTicket: ambitoTicket?.clave ?? null,
        marcarIntentoOriginal,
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
        handleMesaCobrada: handleCobroPersistente,
        handleRetiroCobrado: handleCobroPersistente,
        mesasAbiertas,
        retiroAbierto,
        handleCierreExitoso,
        verificarCierre,
        invalidarSesion,
        turnoVigente: () => Boolean(ambitoTicket && ambitoVigente.current === ambitoTicket),
        cobroVigente: () => modalCobroAbierto.current && ambitoVigente.current === ambitoTicket,
        handleMovimientoExitoso,
        handleTurnoAbierto,
        siguienteNumeroFactura,
        setSiguienteNumeroFactura,
        ventasEnEspera,
        posOcupado: mostrarModalCobro || Boolean(productoParaPersonalizar || mostrarModalArqueo || modalMovimientosConfig.isOpen),
        // Estado y métodos del carrito
        ...carritoHook,
        setDescuentoVenta: valor => {
            if (!enviandoCobro.current) carritoHook.setDescuentoVenta(valor);
        }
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
