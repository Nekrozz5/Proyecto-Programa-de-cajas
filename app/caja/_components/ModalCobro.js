'use client';

import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { registrarVentaAction } from '../../../server/actions/ventas.actions';
import { Supervisor, GestionPinSupervisor } from './Supervisor';
import { useSupervisor } from '../_lib/supervisor';
import { useCaja } from '../_context/CajaContext';
import { calcularCobroConPropina } from '../_lib/propinas';
import {
    Banknote,
    QrCode,
    Split,
    CheckCircle2,
    ArrowRight,
    X,
    AlertCircle,
    Tag,
    Receipt,
    CreditCard,
    Smartphone,
    Bike,
    User,
    MapPin,
    Phone
} from 'lucide-react';
import { PasswordInput } from '@/components/ui/password-input';
import { crearPruebaDispositivo } from '../_lib/dispositivo-pos';
import { guardarVentaPendiente, listarVentas } from '../_lib/offline-db';
import { buscarEvidencia, evidenciaRespuesta } from '../_lib/ventas-en-espera';
import { cantidadInvalida, leerImporteCentavos } from '../_hooks/useCarrito';
import {
    bolivianosACentavos,
    centavosABolivianos,
    proporcionRedondeadaCentavos,
    restarCentavos
} from '@/lib/dinero';

const sinPropina = { importe: '0', medio: 'efectivo', confirmada: false };

function diferenciaCentavos(total, parte) {
    if (parte === null || parte > total) return null;
    try {
        return restarCentavos(total, parte);
    } catch {
        return null;
    }
}

export default function ModalCobro(props) {
    let contextCaja = null;
    try {
        contextCaja = useCaja();
    } catch {
        // En caso de montaje sin provider
    }
    const id = contextCaja?.ventasEnEspera?.activo?.fila.id ?? '';
    return <FormularioCobro key={`${contextCaja?.ambitoTicket}:${id}`} {...props} contextCaja={contextCaja} />;
}

function FormularioCobro({
    contextCaja,
    isOpen,
    origenFoco,
    onClose,
    cajaAbierta,
    usuarioActual,
    configuracionNegocio,
    carrito = [],
    subtotalBrutoCarrito = 0,
    descuentoVenta = '',
    setDescuentoVenta,
    descuentoAplicadoNum = 0,
    descuentoInvalido = false,
    totalCarrito = 0,
    siguienteNumeroFactura = 1,
    onVentaExitosa,
    onError,
    onLimpiarAlertas
}) {
    const espera = contextCaja?.ventasEnEspera;
    const borrador = espera?.activo?.fila;
    const enRevision = borrador?.estado === 'en_revision';
    const config = configuracionNegocio || contextCaja?.configuracionNegocio;
    const habilitaAppsComida = Number(config?.habilita_apps_comida ?? 0) === 1 || Boolean(config?.habilita_apps_comida);
    const habilitaDelivery = Number(config?.habilita_delivery ?? 0) === 1 || Boolean(config?.habilita_delivery);

    const [metodoPago, setMetodoPago] = useState('efectivo');
    const [propina, setPropina] = useState(sinPropina);
    const [cobroIncierto, setCobroIncierto] = useState(null);
    const [referenciaExterna, setReferenciaExterna] = useState('');
    const [esEnvioMototaxi, setEsEnvioMototaxi] = useState(false);
    const [clienteEntrega, setClienteEntrega] = useState('');
    const [direccionEntrega, setDireccionEntrega] = useState('');
    const [telefonoEntrega, setTelefonoEntrega] = useState('');
    const [parteMixtaEditada, setParteMixtaEditada] = useState(null);
    const [referenciaQr, setReferenciaQr] = useState('');
    const [montoRecibido, setMontoRecibido] = useState('');
    const [cambioManual, setCambioManual] = useState(null);
    const [descripcionVenta, setDescripcionVenta] = useState('Venta en mostrador');
    const [conFacturaVenta, setConFacturaVenta] = useState(false);
    const [nitClienteVenta, setNitClienteVenta] = useState('');
    const [razonSocialVenta, setRazonSocialVenta] = useState('');
    const [tipoDocumentoCliente, setTipoDocumentoCliente] = useState('CI');
    const [complementoCliente, setComplementoCliente] = useState('');
    const [correoCliente, setCorreoCliente] = useState('');
    const [motivoExcepcion, setMotivoExcepcion] = useState('');
    const [motivoDescuento, setMotivoDescuento] = useState('');
    const [guardando, setGuardando] = useState(false);
    const claveVentaRef = useRef(null);
    const enviando = useRef(false);
    const intento = useRef(null);
    const [errorLocal, setErrorLocal] = useState(null);
    const [sesionExpirada, setSesionExpirada] = useState(false);
    const [pinReconexion, setPinReconexion] = useState('');
    const [reautenticando, setReautenticando] = useState(false);
    const dialogoRef = useRef(null);
    const tituloRef = useRef(null);
    const formularioRef = useRef(null);

    useLayoutEffect(() => {
        if (!isOpen) return;
        const dialogo = dialogoRef.current;
        dialogo.showModal();
        tituloRef.current.focus();
        return () => {
            dialogo.close();
            queueMicrotask(() => {
                if (dialogo.open || document.querySelector('dialog:modal')) return;
                if (origenFoco instanceof HTMLElement && origenFoco !== document.body && origenFoco.isConnected) {
                    origenFoco.focus();
                    if (document.activeElement === origenFoco) return;
                }
                if (document.activeElement === document.body) {
                    document.querySelector('[data-pos-carrito]')?.focus();
                }
            });
        };
    }, [isOpen, origenFoco]);

    useEffect(() => {
        if (isOpen) {
            setErrorLocal(null);
            setSesionExpirada(false);
            setPinReconexion('');
            resetearFormularioCobro();
        }
    }, [isOpen]);

    // Cálculos para Efectivo, QR y Pagos Mixtos
    const usuario = usuarioActual || contextCaja?.usuarioActual;
    const esAdministrativo = Boolean(
        usuario && (usuario.rol === 'admin' || usuario.rol === 'propietario' || usuario.rol === 'developer')
    );
    const totalCentavos = bolivianosACentavos(totalCarrito);
    const maxDescuentoCentavos = proporcionRedondeadaCentavos(bolivianosACentavos(subtotalBrutoCarrito), 15, 100);
    const maxDescuentoCajero = centavosABolivianos(maxDescuentoCentavos);
    const superaLimiteCajero = !esAdministrativo && bolivianosACentavos(descuentoAplicadoNum) > maxDescuentoCentavos;
    const metodoEditado = parteMixtaEditada?.metodo ?? 'efectivo';
    const parteCentavos = parteMixtaEditada
        ? leerImporteCentavos(parteMixtaEditada.valor)
        : proporcionRedondeadaCentavos(totalCentavos, 1, 2);
    const complementoCentavos = diferenciaCentavos(totalCentavos, parteCentavos);
    const partesMixtas = metodoEditado === 'efectivo'
        ? { efectivo: parteCentavos, qr: complementoCentavos }
        : { efectivo: complementoCentavos, qr: parteCentavos };
    const efectivoCentavos = metodoPago === 'mixto' ? partesMixtas.efectivo : (metodoPago === 'efectivo' ? totalCentavos : 0);
    const qrCentavos = metodoPago === 'mixto' ? partesMixtas.qr : (metodoPago === 'qr' ? totalCentavos : 0);
    const mixtoDescuadrado = metodoPago === 'mixto' && (
        !(efectivoCentavos > 0) || !(qrCentavos > 0)
    );
    const montoEfectivoRequerido = centavosABolivianos(efectivoCentavos ?? 0);
    const montoQrRequerido = centavosABolivianos(qrCentavos ?? 0);
    const montoMixtoEfectivo = metodoEditado === 'efectivo' && parteMixtaEditada
        ? parteMixtaEditada.valor
        : (partesMixtas.efectivo === null ? '' : String(centavosABolivianos(partesMixtas.efectivo)));
    const montoMixtoQr = metodoEditado === 'qr' && parteMixtaEditada
        ? parteMixtaEditada.valor
        : (partesMixtas.qr === null ? '' : String(centavosABolivianos(partesMixtas.qr)));

    const cobro = calcularCobroConPropina(totalCentavos, efectivoCentavos ?? 0, qrCentavos ?? 0, propina);
    const efectivoFisico = cobro?.efectivo ?? efectivoCentavos;
    const usaEfectivo = metodoPago === 'efectivo' || metodoPago === 'mixto' || efectivoFisico > 0;
    const recibidoCentavos = usaEfectivo && montoRecibido !== '' ? leerImporteCentavos(montoRecibido) : null;
    const cambioCentavos = !usaEfectivo || montoRecibido === '' ? 0
        : (recibidoCentavos === null ? null : diferenciaCentavos(recibidoCentavos, efectivoFisico));
    const faltaDineroRecibido = cambioCentavos === null;
    const cambioInvalido = usaEfectivo && cambioManual !== null && cambioManual !== '' &&
        leerImporteCentavos(cambioManual) !== cambioCentavos;
    const cambioQueSaleDeCaja = centavosABolivianos(cambioCentavos ?? 0);
    const cambioVisible = cambioManual ?? (montoRecibido !== '' && !faltaDineroRecibido ? String(cambioQueSaleDeCaja) : '');

    useEffect(() => {
        setCambioManual(null);
    }, [metodoPago, montoRecibido, efectivoFisico]);

    function handleSeleccionarMetodoPago(nuevoMetodo) {
        setMetodoPago(nuevoMetodo);
        if (nuevoMetodo === 'mixto') {
            setParteMixtaEditada(null);
        } else if (nuevoMetodo === 'pedidos_ya' || nuevoMetodo === 'yango') {
            setMontoRecibido('');
            setCambioManual(null);
            setEsEnvioMototaxi(false);
            if (descripcionVenta === 'Venta en mostrador' || descripcionVenta === 'Despacho por mototaxi') {
                setDescripcionVenta(nuevoMetodo === 'pedidos_ya' ? 'Pedido por PedidosYa' : 'Pedido por Yango');
            }
        } else if (nuevoMetodo === 'efectivo' || nuevoMetodo === 'qr') {
            if (descripcionVenta === 'Pedido por PedidosYa' || descripcionVenta === 'Pedido por Yango') {
                setDescripcionVenta('Venta en mostrador');
            }
        }
    }

    function handleToggleMototaxi(activar) {
        setEsEnvioMototaxi(activar);
        if (activar) {
            if (descripcionVenta === 'Venta en mostrador') {
                setDescripcionVenta('Despacho por mototaxi');
            }
        } else {
            if (descripcionVenta === 'Despacho por mototaxi') {
                setDescripcionVenta('Venta en mostrador');
            }
        }
    }

    function resetearFormularioCobro() {
        setPropina(sinPropina);
        setCobroIncierto(null);
        setMetodoPago('efectivo');
        setMontoRecibido('');
        setCambioManual(null);
        setParteMixtaEditada(null);
        setReferenciaQr('');
        setReferenciaExterna('');
        setEsEnvioMototaxi(false);
        setClienteEntrega('');
        setDireccionEntrega('');
        setTelefonoEntrega('');
        setConFacturaVenta(false);
        setNitClienteVenta('');
        setRazonSocialVenta('');
        setTipoDocumentoCliente('CI');
        setComplementoCliente('');
        setCorreoCliente('');
        setMotivoExcepcion('');
        setMotivoDescuento('');
        setDescripcionVenta('Venta en mostrador');
    }

    async function finalizarIntento(evidencia) {
        if (!intento.current) return;
        try {
            await espera.resolverCobro(intento.current.fila, evidencia);
        } catch {
            // El movimiento o la cola ya confirmó. La revisión sigue bloqueada
            // y se conciliará por clave al volver al POS.
        }
    }

    function datosVenta() {
        const canalVentaCalculado = (metodoPago === 'pedidos_ya' || metodoPago === 'yango')
            ? metodoPago
            : (esEnvioMototaxi ? 'mototaxi' : 'local');

        const datosEntregaPayload = esEnvioMototaxi
            ? {
                cliente: clienteEntrega.trim(),
                direccion: direccionEntrega.trim(),
                telefono: telefonoEntrega.trim()
            }
            : null;

        const referenciaExternaPayload = (metodoPago === 'pedidos_ya' || metodoPago === 'yango')
            ? (referenciaExterna.trim() || null)
            : null;

        return {
            cajaId: cajaAbierta?.id,
            items: carrito.map((i) => ({
                productoId: i.productoId,
                cantidad: i.cantidad,
                modificadores: (i.modificadores || []).map((m) => m.id)
            })),
            descuento: descuentoAplicadoNum > 0 ? descuentoAplicadoNum : 0,
            metodoPago,
            montoEfectivo: montoEfectivoRequerido,
            montoQr: montoQrRequerido,
            ...(cobro?.importe > 0 && { propina: { ...propina, importe: String(cobro.importe) } }),
            referenciaQr: (metodoPago === 'qr' || metodoPago === 'mixto') && referenciaQr.trim() !== '' ? referenciaQr.trim() : null,
            montoRecibido: recibidoCentavos === null ? null : centavosABolivianos(recibidoCentavos),
            cambioEntregado: cambioQueSaleDeCaja,
            conFactura: conFacturaVenta,
            tipoComprobante: conFacturaVenta ? 'factura' : 'recibo',
            clienteNitCi: conFacturaVenta && nitClienteVenta.trim() !== '' ? nitClienteVenta.trim() : null,
            clienteRazonSocial: conFacturaVenta && razonSocialVenta.trim() !== '' ? razonSocialVenta.trim() : null,
            clienteTipoDocumento: conFacturaVenta ? tipoDocumentoCliente : null,
            clienteComplemento: conFacturaVenta ? complementoCliente.trim() : null,
            clienteCorreo: conFacturaVenta ? correoCliente.trim() : null,
            clienteExcepcionIdentificacion: conFacturaVenta ? motivoExcepcion.trim() : null,
            motivoDescuento: descuentoAplicadoNum > 0 ? motivoDescuento.trim() : null,
            descripcion: `${descripcionVenta} (Operador: ${usuarioActual?.nombre || 'Cajero'})`,
            canalVenta: canalVentaCalculado,
            datosEntrega: datosEntregaPayload,
            referenciaExterna: referenciaExternaPayload
        };
    }

    const sinRed = Boolean(contextCaja?.estaOffline);
    const requierePin = superaLimiteCajero && usuario?.rol === 'user' && !descuentoInvalido && totalCentavos > 0;
    const admitePropina = ['user', 'admin', 'propietario'].includes(usuario?.rol) && !sinRed &&
        !esEnvioMototaxi && !conFacturaVenta && !requierePin && ['efectivo', 'qr', 'mixto'].includes(metodoPago);
    const propinaValida = cobro && (!cobro.importe || (admitePropina && propina.confirmada));
    const firma = isOpen && requierePin && JSON.stringify([
        datosVenta(), subtotalBrutoCarrito, usuario.tenantId, usuario.id, usuario.deviceId, cajaAbierta?.veces_reabierta,
        descuentoVenta, motivoDescuento, cambioManual, montoRecibido, parteMixtaEditada
    ]);
    const supervisor = useSupervisor(firma);
    const pendiente = supervisor.estado?.enviado;
    const aprobado = Boolean(supervisor.estado?.autorizacionId);
    const descuentoBloqueado = descuentoInvalido || (superaLimiteCajero && (!aprobado || sinRed));
    const cierreBloqueado = Boolean(cobroIncierto) || (guardando && Boolean(borrador || requierePin || pendiente || cobro?.importe));

    function ventaConClave() {
        claveVentaRef.current ||= crypto.randomUUID();
        return { ...datosVenta(), claveVenta: claveVentaRef.current };
    }

    function solicitarAprobacion(nombreUsuario, pin) {
        if (!requierePin || !propinaValida || enviando.current || enRevision || !formularioRef.current.reportValidity()) return;
        setErrorLocal(null);
        if (sinRed || !navigator.onLine) {
            supervisor.descartar('Se necesita conexión para solicitar la aprobación.');
            return;
        }
        supervisor.solicitar(ventaConClave(), subtotalBrutoCarrito, nombreUsuario, pin);
    }

    async function cancelarCobro() {
        if (enviando.current || cobroIncierto) return;
        if (pendiente && !borrador) {
            enviando.current = true;
            setGuardando(true);
            const cancelada = await supervisor.cancelarIncierto();
            enviando.current = false;
            setGuardando(false);
            if (!cancelada) {
                setErrorLocal('No se pudo cancelar. Recupera el resultado antes de salir.');
                return;
            }
        } else if (!pendiente) {
            supervisor.descartar();
        }
        onClose?.();
    }

    async function handleConfirmarCobro(e) {
        e.preventDefault();
        if (enviando.current || (borrador && !contextCaja.cobroVigente())) return;
        if ((!pendiente && !cobroIncierto && intento.current?.fila.intento.via === 'linea') || (enRevision && !intento.current)) return;
        if (!propinaValida || (cobro.importe && !navigator.onLine)) {
            setErrorLocal('Revisa la propina y la conexión antes de cobrar.');
            return;
        }

        if (carrito.length === 0) {
            setErrorLocal('Agrega al menos un producto al carrito.');
            return;
        }
        const itemInvalido = carrito.find(cantidadInvalida);
        if (itemInvalido) {
            setErrorLocal(`El producto "${itemInvalido.nombre}" no tiene una cantidad válida.`);
            return;
        }
        if (descuentoInvalido) {
            setErrorLocal(`Ingresa un descuento en centavos de hasta Bs ${subtotalBrutoCarrito.toFixed(2)}.`);
            return;
        }
        if (superaLimiteCajero && !aprobado) {
            setErrorLocal(`Permiso denegado: como cajero no puedes aplicar más del 15% de descuento (Bs ${maxDescuentoCajero.toFixed(2)} máximo) sin autorización administrativa.`);
            return;
        }
        if (totalCentavos === 0 || mixtoDescuadrado || faltaDineroRecibido || cambioInvalido) {
            setErrorLocal('Revisa los importes antes de cobrar.');
            return;
        }

        if ((requierePin || pendiente) && (sinRed || !navigator.onLine)) {
            setErrorLocal('Recupera la conexión para continuar con el cobro supervisado.');
            return;
        }
        onLimpiarAlertas?.();
        enviando.current = true;
        try {
            setErrorLocal(null);
            setSesionExpirada(false);
            setGuardando(true);

            let payload = cobroIncierto ?? ventaConClave();

            const estaOffline = intento.current ? intento.current.fila.intento.via === 'cola'
                : contextCaja?.estaOffline || !navigator.onLine;
            if (estaOffline && (requierePin || pendiente)) throw new Error('La aprobación exige conexión.');
            if (estaOffline && payload.propina) throw new Error('La propina exige conexión.');
            if (estaOffline) {
                payload = {
                    ...payload, usuarioId: usuarioActual?.id,
                    cajaId: Number(payload.cajaId), origen_offline: true
                };
            }
            const reintento = intento.current;
            if (reintento) {
                payload = reintento.payload;
            } else if (borrador) {
                const fila = await espera.iniciarCobro(borrador.id, payload, carrito, estaOffline ? 'cola' : 'linea');
                intento.current = { fila, payload };
            }
            if (borrador && !contextCaja.cobroVigente()) return;

            if (estaOffline) {
                // Sin conexión — guardar en IndexedDB y mostrar ticket local
                const tenantId = usuarioActual?.tenantId;
                if (!tenantId) throw new Error('No se puede guardar la venta: sesión sin negocio.');
                let existente = null;
                if (reintento) {
                    const tickets = await listarVentas(tenantId);
                    existente = await buscarEvidencia(reintento.fila, [], tickets);
                    if (!existente && tickets.some(t => t.claveVenta === payload.claveVenta)) {
                        throw new Error('El ticket local no coincide con la solicitud original.');
                    }
                }
                if (!existente) {
                    if (borrador && !contextCaja.cobroVigente()) return;
                    const clave = await guardarVentaPendiente(tenantId, payload);
                    if (clave !== payload.claveVenta) throw new Error('Falta verificar la clave del ticket local.');
                }
                await finalizarIntento(existente || { claveVenta: payload.claveVenta, movimientoId: null });
                if (borrador && !contextCaja.cobroVigente()) return;
                resetearFormularioCobro();
                claveVentaRef.current = null;
                onVentaExitosa?.({
                    movimientoId: `offline-${payload.claveVenta.slice(0, 8)}`,
                    monto: totalCarrito,
                    descuento: payload.descuento,
                    montoEfectivo: payload.montoEfectivo,
                    montoQr: payload.montoQr,
                    montoRecibido: usaEfectivo ? (payload.montoRecibido ?? payload.montoEfectivo) : null,
                    cambio: payload.cambioEntregado,
                    metodoPago: payload.metodoPago,
                    tipoComprobante: payload.tipoComprobante,
                    offline: true,
                    claveVenta: payload.claveVenta
                });
                onClose?.();
                return;
            }

            // Con conexión — flujo normal
            if (requierePin || pendiente) {
                payload = supervisor.iniciarEnvio();
                if (!payload) return;
            }
            if (payload.propina) setCobroIncierto(payload);
            const res = await registrarVentaAction(payload);
            if (!res.ok) {
                if (payload.propina && res.status < 500 && !(cobroIncierto && res.status === 401)) {
                    setCobroIncierto(null);
                }
                if (payload.autorizacionId && [403, 422].includes(res.status)) {
                    supervisor.descartar(res.error);
                    if (!borrador) return;
                }
                if (borrador && (res.status === 401 || (res.status === 403 && !payload.autorizacionId))) {
                    if (contextCaja.cobroVigente()) contextCaja.invalidarSesion();
                    return;
                }
                const esErrorSesion = res.status === 401 ||
                    (res.error && (
                        res.error.toLowerCase().includes('sesión') ||
                        res.error.toLowerCase().includes('sesion') ||
                        res.error.toLowerCase().includes('expirada') ||
                        res.error.toLowerCase().includes('autenticado')
                    ));
                if (esErrorSesion && !borrador) {
                    setSesionExpirada(true);
                }
                throw new Error(res.error || 'Error al procesar la venta.');
            }

            if (borrador || payload.autorizacionId || payload.propina) {
                const evidencia = evidenciaRespuesta(payload.claveVenta, res);
                if (!evidencia) throw new Error('El servidor no confirmó la clave y el movimiento.');
                if (payload.autorizacionId) supervisor.confirmar();
                if (borrador) {
                    await finalizarIntento(evidencia);
                    if (!contextCaja.cobroVigente()) return;
                }
            }
            resetearFormularioCobro();
            claveVentaRef.current = null;
            onVentaExitosa?.(res.data.venta);
            onClose?.();
        } catch (err) {
            if (borrador && !contextCaja.cobroVigente()) return;
            let mensaje = err.message;
            if (intento.current) {
                mensaje += ` Cobro en revisión. No vuelvas a cobrar. Clave ${intento.current.payload.claveVenta}.`;
                if (intento.current.fila.intento.via === 'cola') {
                    mensaje += ' Reintenta el guardado antes de salir. Si falta el ticket, al salir perderás los datos del pago.';
                }
            }
            setErrorLocal(mensaje);
            onError?.(intento.current ? 'Cobro en revisión. No vuelvas a cobrar. Verifica la clave en Ventas en espera.' : mensaje);
        } finally {
            enviando.current = false;
            setGuardando(false);
        }
    }

    async function handleReautenticarYCobrar(e) {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (!pinReconexion.trim()) {
            setErrorLocal('Ingresa tu PIN o contraseña para reanudar la sesión.');
            return;
        }

        try {
            setReautenticando(true);
            setErrorLocal(null);
            const pruebaDispositivo = await crearPruebaDispositivo({ obligatoria: usuario?.rol === 'user' });

            const resAuth = await fetch('/api/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    accion: 'login',
                    nombreUsuario: usuario?.nombreUsuario,
                    pin: pinReconexion,
                    ...pruebaDispositivo
                })
            });

            const dataAuth = await resAuth.json();
            if (!resAuth.ok || !dataAuth.ok) {
                throw new Error(dataAuth.error || 'PIN o contraseña incorrectos.');
            }

            // Sesión restaurada con éxito, reintentar cobro de inmediato
            setSesionExpirada(false);
            setPinReconexion('');
            await handleConfirmarCobro(e || { preventDefault: () => {} });
        } catch (err) {
            setErrorLocal(err.message);
        } finally {
            setReautenticando(false);
        }
    }

    if (!isOpen) return null;

    const hayCantidadInvalida = carrito.some(cantidadInvalida);
    const importesValidos = propinaValida && carrito.length > 0 && totalCentavos > 0 && !faltaDineroRecibido &&
        !cambioInvalido && !hayCantidadInvalida && !mixtoDescuadrado && !descuentoInvalido;

    return (
        <dialog ref={dialogoRef} data-pos-cobro-dialogo aria-labelledby="titulo-modal-cobro"
            onCancel={(evento) => {
                evento.preventDefault();
                cancelarCobro();
            }}
            className="fixed inset-0 m-auto max-h-[92vh] w-[calc(100%_-_2rem)] max-w-[580px] overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl backdrop:bg-slate-900/60 backdrop:backdrop-blur-xs">
            <div className="flex max-h-[92vh] flex-col overflow-hidden">
                {/* Cabecera del Modal */}
                <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex justify-between items-center shrink-0">
                    <div>
                        <h3 id="titulo-modal-cobro" ref={tituloRef} tabIndex={-1} className="text-lg font-bold text-slate-900 flex items-center gap-2">
                            <CreditCard className="w-5 h-5 text-sky-600" />
                            <span>Cobro y Salida de Cambio</span>
                        </h3>
                        <div className="text-xs text-slate-500 mt-0.5">
                            {cajaAbierta ? `Turno #${cajaAbierta.id} • ${cajaAbierta.caja_fisica_nombre || 'Caja Principal'}` : ''}
                        </div>
                    </div>
                    <button
                        type="button"
                        data-pos-cancelar-cobro
                        onClick={cancelarCobro}
                        disabled={cierreBloqueado}
                        className="text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 rounded-md p-1.5 transition-colors cursor-pointer"
                        aria-label="Cerrar modal"
                    >
                        <X className="w-5 h-5" />
                    </button>
                </div>

                {/* Contenido / Formulario de Cobro */}
                <div className="p-4 sm:p-5 overflow-y-auto flex-1 flex flex-col gap-4 text-slate-800">
                    {/* Alerta de Error dentro del Modal */}
                    {errorLocal && (
                        <div className="bg-rose-50 border border-rose-200 rounded-lg p-3 text-rose-800 text-sm">
                            <div role="alert" className="font-semibold flex items-center gap-1.5">
                                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                                <span>Error al procesar: {errorLocal}</span>
                            </div>

                            {sesionExpirada && (
                                <div className="mt-3 pt-3 border-t border-rose-200">
                                    <div className="text-xs text-rose-900 mb-2">
                                        Ingresa el PIN de <strong>{usuarioActual?.nombre || 'tu usuario'}</strong> para restaurar la sesión y completar el cobro sin perder los productos:
                                    </div>
                                    <div className="flex gap-2 items-center">
                                        <PasswordInput
                                            placeholder="Ingresa tu PIN"
                                            value={pinReconexion}
                                            onChange={(e) => setPinReconexion(e.target.value)}
                                            containerClassName="flex-1"
                                            className="h-8 border-rose-300 bg-white text-sm focus-visible:ring-rose-400 focus-visible:border-rose-400"
                                            autoFocus
                                        />
                                        <button
                                            type="button"
                                            onClick={handleReautenticarYCobrar}
                                            disabled={reautenticando}
                                            className="px-3.5 py-1.5 text-xs font-semibold rounded-md bg-emerald-600 hover:bg-emerald-700 text-white transition-colors cursor-pointer disabled:opacity-60"
                                        >
                                            {reautenticando ? 'Reconectando...' : 'Reanudar y Cobrar'}
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    <form id="venta-pos" ref={formularioRef} onSubmit={handleConfirmarCobro} className="contents"
                        onChangeCapture={() => {
                            if (aprobado && !pendiente) supervisor.descartar();
                        }}>
                    <fieldset disabled={guardando || enRevision || pendiente || Boolean(cobroIncierto) || supervisor.estado?.solicitando} className="contents">
                    {/* CASILLAS SUPERIORES: TOTAL / CAMBIO REACTIVO */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="bg-sky-50/80 border-2 border-sky-500 rounded-xl p-3.5 flex flex-col justify-between">
                            <div>
                                <div className="text-xs font-bold text-sky-700 uppercase tracking-wide">
                                    Total a Cobrar
                                </div>
                                <div className="text-2xl font-black text-sky-950 mt-0.5">
                                    {cobro ? `Bs ${cobro.total.toFixed(2)}` : '—'}
                                </div>
                            </div>
                            {descuentoAplicadoNum > 0 && !descuentoBloqueado && (
                                <div className="text-xs text-slate-600 mt-1.5 flex items-center gap-1.5 flex-wrap">
                                    <span>Sub: Bs {subtotalBrutoCarrito.toFixed(2)}</span>
                                    <span className="text-rose-600 font-semibold bg-rose-100/70 px-1.5 py-0.5 rounded text-[11px]">
                                        Desc: -Bs {descuentoAplicadoNum.toFixed(2)}
                                    </span>
                                </div>
                            )}
                        </div>

                        <div className={`border-2 rounded-xl p-3.5 flex flex-col justify-between transition-colors ${
                            usaEfectivo
                                ? (faltaDineroRecibido ? 'bg-rose-50/80 border-rose-400' : 'bg-emerald-50/80 border-emerald-500')
                                : 'bg-slate-50 border-slate-300'
                        }`}>
                            <div id="etiqueta-cambio-caja" className={`text-xs font-bold uppercase tracking-wide ${
                                usaEfectivo
                                    ? (faltaDineroRecibido ? 'text-rose-700' : 'text-emerald-700')
                                    : 'text-slate-500'
                            }`}>
                                {usaEfectivo
                                    ? 'Cambio que Sale de Caja (Bs)'
                                    : (metodoPago === 'qr' ? 'Pago QR (Sin Cambio)' : 'Pago App (Sin Cambio)')}
                            </div>
                            {usaEfectivo ? (
                                <input
                                    type="number"
                                    aria-labelledby="etiqueta-cambio-caja"
                                    step="0.01"
                                    min="0"
                                    placeholder={cambioQueSaleDeCaja.toFixed(2)}
                                    value={cambioVisible}
                                    onChange={(e) => setCambioManual(e.target.value)}
                                    className="w-full mt-1 px-3 py-1 text-2xl font-black text-emerald-800 border-2 border-emerald-500 rounded-lg bg-white focus:outline-hidden focus:ring-2 focus:ring-emerald-400"
                                />
                            ) : (
                                <div className="text-2xl font-black text-slate-400 mt-1">
                                    Bs 0.00
                                </div>
                            )}
                            {cambioInvalido && (
                                <span className="mt-1 text-xs font-semibold text-rose-700">
                                    El vuelto debe ser Bs {cambioQueSaleDeCaja.toFixed(2)}.
                                </span>
                            )}
                        </div>
                    </div>

                    {/* Descuento sobre el Ticket */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                        <label className="text-xs font-bold text-slate-700 flex flex-col gap-1">
                            <span className="flex items-center gap-1.5">
                                <Tag className="w-3.5 h-3.5 text-slate-500" />
                                <span>Descuento Ticket (Bs, Opcional):</span>
                            </span>
                            <input
                                type="number"
                                step="0.01"
                                min="0"
                                placeholder="0.00"
                                value={descuentoVenta}
                                onChange={(e) => {
                                    setDescuentoVenta?.(e.target.value);
                                    setParteMixtaEditada(null);
                                }}
                                className={`w-full px-3 py-2 rounded-lg border text-sm transition-colors focus:outline-hidden focus:ring-2 ${
                                    descuentoBloqueado
                                        ? 'border-rose-400 bg-rose-50 text-rose-900 focus:ring-rose-300'
                                        : 'border-slate-300 bg-white text-slate-800 focus:ring-sky-400'
                                }`}
                            />
                        </label>
                        <div className="text-xs pb-2">
                            {descuentoInvalido ? (
                                <span className="font-semibold text-rose-600 flex items-center gap-1">
                                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                    <span>Ingresa un descuento en centavos de hasta Bs {subtotalBrutoCarrito.toFixed(2)}.</span>
                                </span>
                            ) : superaLimiteCajero && !aprobado && totalCentavos > 0 ? (
                                <span className="font-semibold text-rose-600 flex items-center gap-1">
                                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                    <span>Tope cajero superado: máx. 15% (Bs {maxDescuentoCajero.toFixed(2)}). Requiere autorización admin.</span>
                                </span>
                            ) : totalCentavos === 0 ? (
                                <span className="font-semibold text-rose-600">
                                    El total debe ser mayor a Bs 0.00 para confirmar el cobro.
                                </span>
                            ) : (
                                <div className="text-slate-500 space-y-0.5">
                                    <div>
                                        Subtotal bruto: <strong className="text-slate-700">Bs {subtotalBrutoCarrito.toFixed(2)}</strong>
                                    </div>
                                    {!esAdministrativo && (
                                        <div className="text-[11px] text-amber-700 font-medium">
                                            Límite cajero: máx. 15% (Bs {maxDescuentoCajero.toFixed(2)})
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Selector de Canal / Método de Pago */}
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                            <span className="text-xs font-bold text-slate-700 block">
                                Canal y Método de Pago:
                            </span>
                            {/* Apps de comida deshabilitadas en UI */}
                            {false && habilitaAppsComida && (
                                <span className="text-[10px] bg-amber-100 text-amber-800 font-semibold px-1.5 py-0.5 rounded">
                                    Apps de Comida Habilitadas
                                </span>
                            )}
                        </div>
                        <div className="grid gap-1.5 p-1 bg-slate-100 rounded-lg border border-slate-200 grid-cols-3">
                            <button
                                type="button"
                                onClick={() => handleSeleccionarMetodoPago('efectivo')}
                                className={`py-2 px-1.5 text-xs sm:text-sm font-bold rounded-md transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                                    metodoPago === 'efectivo'
                                        ? 'bg-white shadow-xs text-sky-700 border border-slate-200/80'
                                        : 'text-slate-600 hover:text-slate-900'
                                }`}
                            >
                                <Banknote className="w-4 h-4 shrink-0" />
                                <span>Efectivo</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => handleSeleccionarMetodoPago('qr')}
                                className={`py-2 px-1.5 text-xs sm:text-sm font-bold rounded-md transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                                    metodoPago === 'qr'
                                        ? 'bg-white shadow-xs text-sky-700 border border-slate-200/80'
                                        : 'text-slate-600 hover:text-slate-900'
                                }`}
                            >
                                <QrCode className="w-4 h-4 shrink-0" />
                                <span>QR</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => handleSeleccionarMetodoPago('mixto')}
                                disabled={totalCentavos < 2}
                                className={`py-2 px-1.5 text-xs sm:text-sm font-bold rounded-md transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1.5 ${
                                    metodoPago === 'mixto'
                                        ? 'bg-white shadow-xs text-sky-700 border border-slate-200/80'
                                        : 'text-slate-600 hover:text-slate-900'
                                }`}
                            >
                                <Split className="w-4 h-4 shrink-0" />
                                <span>Mixto</span>
                            </button>
                            {/* Soporte de Apps de comida conservado pero oculto visualmente */}
                            {false && habilitaAppsComida && (
                                <>
                                    <button
                                        type="button"
                                        onClick={() => handleSeleccionarMetodoPago('pedidos_ya')}
                                        className={`py-2 px-1.5 text-xs sm:text-sm font-bold rounded-md transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                                            metodoPago === 'pedidos_ya'
                                                ? 'bg-red-500 shadow-xs text-white border border-red-600'
                                                : 'text-red-700 hover:text-red-900 hover:bg-red-50'
                                        }`}
                                    >
                                        <Smartphone className="w-4 h-4 shrink-0" />
                                        <span>PedidosYa</span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleSeleccionarMetodoPago('yango')}
                                        className={`py-2 px-1.5 text-xs sm:text-sm font-bold rounded-md transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                                            metodoPago === 'yango'
                                                ? 'bg-rose-600 shadow-xs text-white border border-rose-700'
                                                : 'text-rose-700 hover:text-rose-900 hover:bg-rose-50'
                                        }`}
                                    >
                                        <Bike className="w-4 h-4 shrink-0" />
                                        <span>Yango</span>
                                    </button>
                                </>
                            )}
                        </div>
                    </div>

                    {(admitePropina || !cobro || cobro.importe > 0) && (
                        <div className="min-w-0 space-y-2 rounded-lg border border-slate-200 p-3 text-sm">
                            <div className="grid gap-2 sm:grid-cols-2">
                                <label>Propina voluntaria (Bs)
                                    <input inputMode="decimal" value={propina.importe} aria-invalid={!cobro}
                                        className="mt-1 block w-full rounded-lg border border-slate-300 p-2"
                                        onChange={e => setPropina({ ...propina, importe: e.target.value, confirmada: false })} />
                                </label>
                                {cobro?.importe > 0 && <label>Medio de la propina
                                    <select value={propina.medio} className="mt-1 block w-full rounded-lg border border-slate-300 p-2"
                                        onChange={e => setPropina({ ...propina, medio: e.target.value, confirmada: false })}>
                                        <option value="efectivo">Efectivo</option>
                                        <option value="qr">QR</option>
                                    </select>
                                </label>}
                            </div>
                            {!cobro && <p role="alert">Indica un importe no negativo en centavos exactos.</p>}
                            {!admitePropina && !cobroIncierto && <p role="alert">La propina requiere venta local en línea con recibo interno y sin PIN. Ponla en cero para continuar sin ella.</p>}
                            {cobro?.importe > 0 && !mixtoDescuadrado && (
                                <>
                                    <div aria-live="polite" className="break-words text-slate-700">
                                        Productos Bs {totalCarrito.toFixed(2)} · Propina Bs {cobro.importe.toFixed(2)}
                                        <p className="font-semibold">Efectivo Bs {centavosABolivianos(cobro.efectivo).toFixed(2)} · QR Bs {centavosABolivianos(cobro.qr).toFixed(2)}</p>
                                    </div>
                                    <label className="flex items-center gap-2 py-1">
                                        <input type="checkbox" disabled={!admitePropina} checked={propina.confirmada}
                                            onChange={e => setPropina({ ...propina, confirmada: e.target.checked })} />
                                        Confirmo la propina voluntaria en {propina.medio === 'qr' ? 'QR' : 'efectivo'}
                                    </label>
                                </>
                            )}
                        </div>
                    )}
                    {/* Inputs según Método de Pago */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                        {usaEfectivo && (
                            <label className="text-xs font-bold text-slate-700 flex flex-col gap-1 sm:col-span-2">
                                <span>Billete Recibido (Opcional):</span>
                                <input
                                    type="number"
                                    step="0.01"
                                    placeholder={`Ej. ${centavosABolivianos(efectivoFisico ?? 0).toFixed(2)}`}
                                    value={montoRecibido}
                                    onChange={(e) => setMontoRecibido(e.target.value)}
                                    className="w-full px-3 py-2 rounded-lg border-2 border-sky-400 bg-white text-base font-bold text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-sky-300"
                                />
                            </label>
                        )}

                        {metodoPago === 'qr' && (
                            <label className="text-xs font-bold text-slate-700 flex flex-col gap-1 sm:col-span-2">
                                <span>N° Ref. / Comprobante QR:</span>
                                <input
                                    type="text"
                                    placeholder="Ej. 849201"
                                    value={referenciaQr}
                                    onChange={(e) => setReferenciaQr(e.target.value)}
                                    className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-sky-400"
                                />
                            </label>
                        )}

                        {/* Campo de orden externa de apps - Oculto temporalmente */}
                        {false && (metodoPago === 'pedidos_ya' || metodoPago === 'yango') && (
                            <label className="text-xs font-bold text-slate-700 flex flex-col gap-1 sm:col-span-2">
                                <span className="flex items-center gap-1.5 text-slate-800">
                                    <Smartphone className="w-3.5 h-3.5 text-slate-500" />
                                    <span>N° de Orden / Pedido de la App ({metodoPago === 'pedidos_ya' ? 'PedidosYa' : 'Yango'}, Opcional):</span>
                                </span>
                                <input
                                    type="text"
                                    placeholder={`Ej. #${metodoPago === 'pedidos_ya' ? 'PY' : 'YA'}-9481`}
                                    value={referenciaExterna}
                                    onChange={(e) => setReferenciaExterna(e.target.value)}
                                    className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-sky-400 font-medium"
                                />
                            </label>
                        )}
                    </div>

                    {/* Botones rápidos de billetes en efectivo */}
                    {usaEfectivo && efectivoFisico > 0 && (
                        <div className="flex gap-1.5 flex-wrap items-center">
                            <span className="text-xs text-slate-500 font-semibold">Billetes rápidos:</span>
                            <button
                                type="button"
                                onClick={() => setMontoRecibido(String(centavosABolivianos(efectivoFisico)))}
                                className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-sky-50 border border-sky-200 text-sky-700 hover:bg-sky-100 hover:border-sky-300 transition-colors cursor-pointer shadow-xs"
                            >
                                Exacto
                            </button>
                            {[10, 20, 50, 100, 200].map((billete) => (
                                <button
                                    key={billete}
                                    type="button"
                                    onClick={() => setMontoRecibido(String(billete))}
                                    className="px-2.5 py-1 rounded-lg text-xs font-medium bg-slate-50 border border-slate-200 text-slate-700 hover:bg-slate-100 hover:border-slate-300 transition-colors cursor-pointer shadow-xs"
                                >
                                    Bs {billete}
                                </button>
                            ))}
                        </div>
                    )}

                    {/* Desglose de Pago Mixto */}
                    {metodoPago === 'mixto' && (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 flex flex-col gap-3">
                            <div className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                                <Split className="w-4 h-4 text-sky-600" />
                                <span>Desglose de Pago Mixto (Total: Bs {totalCarrito.toFixed(2)})</span>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                    <span className="flex items-center gap-1">
                                        <Banknote className="w-3.5 h-3.5 text-emerald-600" />
                                        <span>Parte en Efectivo (Bs):</span>
                                    </span>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0.01"
                                        required
                                        value={montoMixtoEfectivo}
                                        onChange={(e) => setParteMixtaEditada({ metodo: 'efectivo', valor: e.target.value })}
                                        className="w-full px-3 py-2 rounded-lg border-2 border-emerald-500 font-bold text-slate-800 text-sm bg-white focus:outline-hidden focus:ring-2 focus:ring-emerald-300"
                                    />
                                </label>
                                <label className="text-xs font-semibold text-slate-700 flex flex-col gap-1">
                                    <span className="flex items-center gap-1">
                                        <QrCode className="w-3.5 h-3.5 text-sky-600" />
                                        <span>Parte por QR (Bs):</span>
                                    </span>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0.01"
                                        required
                                        value={montoMixtoQr}
                                        onChange={(e) => setParteMixtaEditada({ metodo: 'qr', valor: e.target.value })}
                                        className="w-full px-3 py-2 rounded-lg border-2 border-sky-500 font-bold text-slate-800 text-sm bg-white focus:outline-hidden focus:ring-2 focus:ring-sky-300"
                                    />
                                </label>
                            </div>
                            <label className="text-xs text-slate-700 flex flex-col gap-1">
                                <span>N° Ref. / Comprobante QR (Opcional):</span>
                                <input
                                    type="text"
                                    placeholder="Código de transacción bancaria QR..."
                                    value={referenciaQr}
                                    onChange={(e) => setReferenciaQr(e.target.value)}
                                    className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-sm bg-white focus:outline-hidden focus:ring-2 focus:ring-sky-400"
                                />
                            </label>
                            {mixtoDescuadrado && totalCarrito > 0 && (
                                <div className="text-xs font-bold text-rose-600 flex items-center gap-1">
                                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                    <span>Ambas porciones deben ser positivas y sumar Bs {totalCarrito.toFixed(2)}.</span>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Opción de Despacho / Envío por Mototaxi (Condicionado a habilitación de delivery) */}
                    {habilitaDelivery && metodoPago !== 'pedidos_ya' && metodoPago !== 'yango' && (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2.5">
                            <div className="flex items-center justify-between">
                                <label className="flex items-center gap-2 text-xs font-bold text-slate-800 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={esEnvioMototaxi}
                                        onChange={(e) => handleToggleMototaxi(e.target.checked)}
                                        className="rounded border-slate-300 text-sky-600 focus:ring-sky-500 h-4 w-4"
                                    />
                                    <span className="flex items-center gap-1.5">
                                        <Bike className="w-4 h-4 text-slate-600" />
                                        <span>Envío / Mototaxi (El conductor paga en caja al retirar el pedido)</span>
                                    </span>
                                </label>
                                {esEnvioMototaxi && (
                                    <span className="text-[10px] bg-sky-100 text-sky-800 font-semibold px-2 py-0.5 rounded-full">
                                        Canal: Mototaxi
                                    </span>
                                )}
                            </div>

                            {esEnvioMototaxi && (
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                                    <label className="text-xs text-slate-700 flex flex-col gap-1">
                                        <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-600">
                                            <User className="w-3 h-3 text-slate-400" />
                                            <span>Cliente (Opcional):</span>
                                        </span>
                                        <input
                                            type="text"
                                            placeholder="Nombre cliente"
                                            value={clienteEntrega}
                                            onChange={(e) => setClienteEntrega(e.target.value)}
                                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white focus:outline-hidden focus:ring-2 focus:ring-sky-400"
                                        />
                                    </label>
                                    <label className="text-xs text-slate-700 flex flex-col gap-1">
                                        <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-600">
                                            <MapPin className="w-3 h-3 text-slate-400" />
                                            <span>Dirección (Opcional):</span>
                                        </span>
                                        <input
                                            type="text"
                                            placeholder="Dirección o ref."
                                            value={direccionEntrega}
                                            onChange={(e) => setDireccionEntrega(e.target.value)}
                                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white focus:outline-hidden focus:ring-2 focus:ring-sky-400"
                                        />
                                    </label>
                                    <label className="text-xs text-slate-700 flex flex-col gap-1">
                                        <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-600">
                                            <Phone className="w-3 h-3 text-slate-400" />
                                            <span>Teléfono (Opcional):</span>
                                        </span>
                                        <input
                                            type="text"
                                            placeholder="Ej. 70012345"
                                            value={telefonoEntrega}
                                            onChange={(e) => setTelefonoEntrega(e.target.value)}
                                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white focus:outline-hidden focus:ring-2 focus:ring-sky-400"
                                        />
                                    </label>
                                </div>
                            )}
                        </div>
                    )}

                    {descuentoAplicadoNum > 0 && (
                        <input type="text" required aria-label="Motivo del descuento" value={motivoDescuento} onChange={(e) => setMotivoDescuento(e.target.value)}
                            placeholder="Motivo del descuento" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs" />
                    )}
                    {/* Respaldo Fiscal / Factura (Régimen General) */}
                    {configuracionNegocio?.regimen_tributario === 'regimen_general' &&
                        Number(configuracionNegocio?.emite_factura) === 1 &&
                        Number(usuarioActual?.puede_registrar_respaldo_fiscal ?? 1) === 1 &&
                        Number(cajaAbierta?.habilita_respaldo_fiscal ?? 1) === 1 && (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2.5">
                            <label className="flex items-center gap-2 text-xs font-bold text-slate-800 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={conFacturaVenta}
                                    onChange={(e) => {
                                        const checked = e.target.checked;
                                        setConFacturaVenta(checked);
                                    }}
                                    className="rounded border-slate-300 text-sky-600 focus:ring-sky-500 h-4 w-4"
                                />
                                <span className="flex items-center gap-1.5">
                                    <Receipt className="w-4 h-4 text-slate-600" />
                                    <span>Registrar con Factura / Datos Fiscales del Cliente</span>
                                </span>
                            </label>
                            {conFacturaVenta && (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                                    <select value={tipoDocumentoCliente} onChange={(e) => setTipoDocumentoCliente(e.target.value)}
                                        className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs">
                                        <option value="CI">Cédula de identidad (CI)</option>
                                        <option value="NIT">NIT</option>
                                        <option value="EXCEPCION">Excepción con código individualizador</option>
                                    </select>
                                    <input
                                        type="text"
                                        required
                                        placeholder={tipoDocumentoCliente === 'EXCEPCION' ? 'Código individualizador' : 'NIT / CI del cliente'}
                                        value={nitClienteVenta}
                                        onChange={(e) => setNitClienteVenta(e.target.value)}
                                        className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs bg-white focus:outline-hidden focus:ring-2 focus:ring-sky-400"
                                    />
                                    <p className="text-xs text-amber-700">La solicitud fiscal queda pendiente hasta recibir CUF y número del proveedor. Un recibo interno no reemplaza la factura fiscal.</p>
                                    <input
                                        type="text"
                                        placeholder="Nombre / Razón Social del cliente"
                                        value={razonSocialVenta}
                                        onChange={(e) => setRazonSocialVenta(e.target.value)}
                                        className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs bg-white sm:col-span-2 focus:outline-hidden focus:ring-2 focus:ring-sky-400"
                                    />
                                    {tipoDocumentoCliente === 'CI' && <input type="text" placeholder="Complemento CI (si aplica)" value={complementoCliente} onChange={(e) => setComplementoCliente(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs" />}
                                    <input type="email" placeholder="Correo del comprador (opcional)" value={correoCliente} onChange={(e) => setCorreoCliente(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs" />
                                    {tipoDocumentoCliente === 'EXCEPCION' && <input type="text" required placeholder="Motivo de la excepción (hasta Bs 1.000; sujeto al proveedor)" value={motivoExcepcion} onChange={(e) => setMotivoExcepcion(e.target.value)} className="sm:col-span-2 rounded-lg border border-slate-300 px-3 py-1.5 text-xs" />}
                                </div>
                            )}
                        </div>
                    )}

                    </fieldset>
                    </form>
                    {requierePin && !enRevision && (
                        <Supervisor supervisor={supervisor} firma={firma} sinRed={sinRed} descuento={descuentoAplicadoNum}
                            total={totalCarrito} habilitado={importesValidos && Boolean(motivoDescuento.trim())}
                            solicitar={solicitarAprobacion} />
                    )}
                    {pendiente && !guardando && (
                        <p role="alert" className="break-words rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                            Cobro sin confirmar. No vuelvas a pedir el pago. Recupera el resultado con la misma clave{' '}
                            {supervisor.estado.venta.claveVenta}.
                        </p>
                    )}
                    {/* Botones de Acción */}
                    {cobroIncierto && !guardando && (
                        <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm [overflow-wrap:anywhere]">
                            No vuelvas a cobrar. Recupera el resultado en línea con la misma clave {cobroIncierto.claveVenta}.
                        </p>
                    )}
                    <div className="flex flex-wrap gap-2.5 pt-2 border-t border-slate-200 justify-end items-center shrink-0">
                        <button
                            type="button"
                            onClick={cancelarCobro}
                            disabled={cierreBloqueado}
                            className="px-4 py-2 text-sm font-semibold rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors cursor-pointer"
                        >
                            {enRevision ? 'Dejar en revisión' : 'Cancelar'}
                        </button>
                        {(guardando || pendiente || cobroIncierto || !enRevision || borrador.intento.via === 'cola') && (
                        <button
                            type="submit"
                            form="venta-pos"
                            disabled={guardando || !importesValidos || descuentoBloqueado || (pendiente && sinRed)}
                            className="px-5 py-2 text-sm font-bold rounded-lg bg-sky-600 hover:bg-sky-700 active:bg-sky-800 text-white shadow-xs transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                        >
                            {guardando ? (
                                <span>Procesando...</span>
                            ) : pendiente || cobroIncierto ? (
                                <span>Recuperar resultado</span>
                            ) : enRevision ? (
                                <span>Reintentar guardado local</span>
                            ) : (
                                <>
                                    <CheckCircle2 className="w-4 h-4" />
                                    <span>
                                        Confirmar Cobro ({
                                            metodoPago === 'pedidos_ya'
                                                ? 'PEDIDOSYA'
                                                : (metodoPago === 'yango' ? 'YANGO' : metodoPago.toUpperCase())
                                        })
                                    </span>
                                    <ArrowRight className="w-4 h-4" />
                                </>
                            )}
                        </button>
                        )}
                    </div>
                    {['admin', 'propietario'].includes(usuario?.rol) && !guardando && !enRevision && (
                        <GestionPinSupervisor sinRed={sinRed} />
                    )}
                </div>
            </div>
        </dialog>
    );
}
