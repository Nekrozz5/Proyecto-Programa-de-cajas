'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
    cambiarBorrador, conciliarEspera, leerBorrador, listarBorradores, nuevoIdBorrador, resolverIntento
} from '../_lib/espera-db';
import { ambitoEspera, esEditable, huellaVenta, MAX_BORRADORES } from '../_lib/ventas-en-espera';
import { sedeLocal } from '../_lib/offline-db';
import {
    cantidadEnDiezMilesimas, crearLineaCarrito, leerImporteCentavos, maximoProducto,
    precioUnitarioCentavos, subtotalLineaCentavos
} from './useCarrito';
import { centavosABolivianos, proporcionRedondeadaCentavos, sumarCentavos } from '@/lib/dinero';

export const ALIAS_ESPERA = Array.from({ length: MAX_BORRADORES }, (_, i) => `Mesa ${i + 1}`);
const AVISO_ESPERA = 'pos-espera-cambio';
const INTERVALO_CONTROL = 20_000;

export function identidadEspera(usuario, caja) {
    if (usuario?.rol !== 'user' || caja?.estado !== 'abierta' || String(caja.usuario_id) !== String(usuario.id)) return null;
    try {
        const ambito = ambitoEspera({
            verificado: true, turnoAbierto: true,
            tenantId: usuario.tenantId, deviceId: Number(usuario.deviceId), usuarioId: Number(usuario.id),
            cajaFisicaId: Number(caja.caja_fisica_id), cajaId: Number(caja.id),
            vecesReabierta: caja.veces_reabierta ?? NaN
        });
        return { ...ambito, sedeId: sedeLocal(usuario) };
    } catch {
        return null;
    }
}

// El formato de espera valida una lista cerrada de campos. El vínculo de sede
// se escribe antes del alta, sin modificar el UUID ni la huella del intento.
function ambitoAlmacen({ sedeId, ...origen }) {
    return { ...origen, verificado: true, turnoAbierto: true };
}

function verificarSedeBorrador(origen, id, alta = false) {
    const clave = `pos-espera-origen:${id}`;
    const anterior = localStorage.getItem(clave);
    const esperado = JSON.stringify(origen);
    if (anterior === esperado) return;
    if (anterior === null && alta) {
        localStorage.setItem(clave, esperado);
        return;
    }
    // v28 sin extensión ya acreditaba terminal, titular, estación y apertura.
    // Nunca atribuir esos borradores a una sede numerada después del corte.
    if (anterior === null && origen.sedeId === 'unica') return;
    throw new Error('Borrador sin sede acreditada. Conserva el perfil y solicita conciliación.');
}

async function listarEnSede(origen) {
    const filas = await listarBorradores(ambitoAlmacen(origen));
    for (const fila of filas) verificarSedeBorrador(origen, fila.id);
    return filas;
}

function claveAlias(id) {
    return `pos-espera-alias:${id}`;
}

export function aliasEspera(id) {
    try {
        const alias = localStorage.getItem(claveAlias(id));
        return ALIAS_ESPERA.includes(alias) ? alias : '';
    } catch {
        return '';
    }
}

function avisarCambio() {
    try {
        localStorage.setItem(AVISO_ESPERA, crypto.randomUUID());
    } catch {
        // La verificación por foco y la revisión en IndexedDB siguen funcionando.
    }
}

function subtotal(lineas) {
    return lineas.reduce((suma, linea) => {
        const importe = subtotalLineaCentavos(linea);
        if (importe === null) throw new Error('Revisa los precios y las cantidades del pedido.');
        return sumarCentavos(suma, importe);
    }, 0);
}

function brutoDeReferencia(lineas) {
    return subtotal(lineas.map(linea => ({
        cantidad: linea.cantidad,
        precio: centavosABolivianos(precioUnitarioCentavos(linea.precioBase, linea.modificadores))
    })));
}

export function totalEstimado(contenido) {
    return centavosABolivianos(brutoDeReferencia(contenido.lineas) - leerImporteCentavos(contenido.descuentoPropuesto));
}

function bolivianos(centavos) {
    return `Bs ${centavosABolivianos(centavos).toFixed(2)}`;
}

function maxDescuento(bruto) {
    // Solo el cajero con terminal acreditada puede usar estos borradores.
    return Math.min(bruto - 1, proporcionRedondeadaCentavos(bruto, 15, 100));
}

function proyectar({ carrito, descuentoVenta }) {
    return {
        lineas: carrito.map(({ productoId, cantidad, precioBase, modificadores }) => ({
            productoId, cantidad, precioBase,
            modificadores: modificadores.map(({ id, precio_adicional }) => ({ id, precio_adicional }))
        })),
        descuentoPropuesto: descuentoVenta === '' ? 0 : descuentoVenta
    };
}

function normalizarCarrito(carrito) {
    return carrito.map(item => ({
        ...item, productoId: Number(item.productoId),
        modificadores: item.modificadores.map(op => ({ ...op, id: Number(op.id) }))
    }));
}

function revalidar(contenido, productos, omitidas = []) {
    // PostgreSQL entrega BIGINT como texto y el borrador local guarda IDs numéricos.
    const catalogo = new Map(productos.map(p => [String(p.id), p]));
    const cantidades = new Map();
    const insumos = new Map();
    const carrito = [];
    const cambios = [];
    const conflictos = [];
    const descuentoAnterior = leerImporteCentavos(contenido.descuentoPropuesto);
    const totalAnterior = descuentoAnterior === null ? null : brutoDeReferencia(contenido.lineas) - descuentoAnterior;

    const articulos = contenido.lineas.map((linea, indice) => {
        const prod = catalogo.get(String(linea.productoId));
        const nombre = prod?.nombre ?? `Producto #${linea.productoId}`;
        const grupos = prod?.grupos_modificadores ?? [];
        const opciones = new Map(grupos.flatMap(g => g.opciones.map(o => [Number(o.id), o])));
        const seleccion = linea.modificadores.map(op => opciones.get(Number(op.id)));
        const articulo = { nombre, cantidad: linea.cantidad, opciones: linea.modificadores.map((op, i) =>
            seleccion[i]?.nombre ?? `Opción #${op.id}`) };
        if (omitidas.includes(indice)) {
            cambios.push(`${nombre} × ${linea.cantidad} se retirará del pedido.`);
            return articulo;
        }
        if (!prod) {
            conflictos.push(`${nombre} ya no está en el catálogo.`);
            return articulo;
        }
        if (prod.tipo_inventario === 'combo' && prod.esta_vigente === false) {
            conflictos.push(`${nombre}: ${prod.motivo_no_vigente || 'el combo ya no está vigente'}.`);
        }
        if (seleccion.includes(undefined)) {
            conflictos.push(`${nombre}: hay opciones que ya no están disponibles.`);
            return articulo;
        }
        for (const grupo of grupos) {
            const elegidas = seleccion.filter(op => op.grupo_id === grupo.id).length;
            if ((grupo.es_obligatorio && elegidas === 0) || (grupo.tipo_seleccion === 'unica' && elegidas > 1)) {
                conflictos.push(`${nombre}: revisa las opciones de «${grupo.nombre}».`);
            }
        }
        let actual;
        try {
            actual = crearLineaCarrito(prod, seleccion, linea.cantidad);
        } catch {
            conflictos.push(`${nombre}: el precio vigente no se puede cobrar en centavos.`);
            return articulo;
        }
        carrito.push(actual);
        const unidades = cantidadEnDiezMilesimas(linea.cantidad);
        cantidades.set(prod.id, (cantidades.get(prod.id) ?? 0) + unidades);
        const baseAnterior = precioUnitarioCentavos(linea.precioBase, []);
        const baseActual = precioUnitarioCentavos(prod.precio, []);
        if (baseAnterior !== baseActual) {
            cambios.push(`${nombre}: precio base de ${bolivianos(baseAnterior)} a ${bolivianos(baseActual)}.`);
        }
        for (const [i, opcion] of seleccion.entries()) {
            const anterior = linea.modificadores[i].precio_adicional;
            if (Number(anterior) !== Number(opcion.precio_adicional)) {
                cambios.push(`${nombre} · ${opcion.nombre}: recargo de Bs ${Number(anterior).toFixed(2)} a Bs ${Number(opcion.precio_adicional).toFixed(2)}.`);
            }
            if (opcion.insumo_id && opcion.cantidad_insumo > 0) {
                const total = insumos.get(opcion.insumo_id)?.cantidad ?? 0;
                insumos.set(opcion.insumo_id, {
                    nombre: opcion.insumo_nombre ?? opcion.nombre,
                    stock: opcion.insumo_stock, cantidad: total + opcion.cantidad_insumo * linea.cantidad
                });
            }
        }
        return articulo;
    });

    for (const [id, unidades] of cantidades) {
        const prod = catalogo.get(String(id));
        const maximo = maximoProducto(prod);
        if (unidades / 10000 > maximo) {
            conflictos.push(`${prod.nombre}: ${unidades / 10000} solicitados y ${maximo} disponibles${prod.tipo_inventario === 'combo' ? ' según stock y cupo' : ''}.`);
        }
    }
    for (const { nombre, stock, cantidad } of insumos.values()) {
        if (stock !== null && Math.round(cantidad * 10000) > Math.round(stock * 10000)) {
            conflictos.push(`${nombre}: stock insuficiente para las opciones elegidas.`);
        }
    }
    const bruto = subtotal(carrito);
    if (bruto <= 0) conflictos.push('El pedido debe conservar artículos con un subtotal positivo.');
    const descuento = Math.max(0, Math.min(descuentoAnterior ?? 0, maxDescuento(bruto)));
    if (descuentoAnterior === null || descuentoAnterior !== descuento) {
        cambios.push(`Descuento ${descuentoAnterior === null ? 'inválido' : `de ${bolivianos(descuentoAnterior)}`} → ${bolivianos(descuento)}. El descuento del cajero admite hasta el 15 % con un neto positivo.`);
    }
    return {
        articulos, cambios, conflictos, carrito, descuentoVenta: descuento ? String(centavosABolivianos(descuento)) : '',
        totalAnterior, total: bruto - descuento
    };
}

function mensajeError(error) {
    return error?.name === 'QuotaExceededError'
        ? 'El navegador agotó el espacio para guardar borradores. El pedido sigue disponible.'
        : error?.message || 'No se pudo completar la operación de ventas en espera.';
}

export function useVentasEnEspera({
    identidad, conectado, verificarCatalogo, carritoHook, bloqueo, posOcupado, onError, onMensaje
}) {
    const ambitoActual = useRef(null);
    const ultimoCatalogo = useRef(null);
    const activoRef = useRef(null);
    const pendienteAlta = useRef(null);
    const renovacion = useRef(null);
    const [ocupado, setOcupado] = useState(false);
    const [registro, setRegistro] = useState(null);
    const [consulta, setConsulta] = useState(null);
    const [activo, setActivo] = useState(null);
    const [revision, setRevision] = useState(null);
    const [error, setError] = useState(null);
    const lectura = useRef(0);
    const { vaciarCarrito } = carritoHook;

    useLayoutEffect(() => {
        ambitoActual.current = identidad;
        if (activoRef.current && activoRef.current.origen !== identidad) {
            activoRef.current = null;
            vaciarCarrito();
        }
        return () => { ambitoActual.current = null; };
    }, [identidad, vaciarCarrito]);

    const comprobarAmbito = useCallback(origen => {
        if (!origen || ambitoActual.current !== origen) {
            throw new Error('Cambió la sesión o el turno. Vuelve a abrir Ventas en espera.');
        }
    }, []);

    const verificar = useCallback(async origen => {
        comprobarAmbito(origen);
        const { productos } = await verificarCatalogo(origen);
        comprobarAmbito(origen);
        ultimoCatalogo.current = { origen, productos };
        return productos;
    }, [comprobarAmbito, verificarCatalogo]);

    const recargar = useCallback(async (origen) => {
        const solicitud = ++lectura.current;
        const filas = await listarEnSede(origen);
        comprobarAmbito(origen);
        if (solicitud === lectura.current) {
            setRegistro({ origen, filas: filas.sort((a, b) => b.creadoEn - a.creadoEn) });
        }
    }, [comprobarAmbito]);

    const conciliar = useCallback(async (origen, movimientos) => {
        comprobarAmbito(origen);
        await listarEnSede(origen);
        comprobarAmbito(origen);
        const claves = await conciliarEspera(ambitoAlmacen(origen), movimientos);
        comprobarAmbito(origen);
        setConsulta({ origen, claves });
    }, [comprobarAmbito]);

    const refrescar = useCallback(async () => {
        if (!identidad || !conectado || bloqueo.current) return;
        try {
            const { movimientos } = await verificarCatalogo(identidad);
            await conciliar(identidad, movimientos);
            if (!bloqueo.current) {
                await recargar(identidad);
                setError(null);
            }
        } catch (err) {
            if (ambitoActual.current === identidad && !bloqueo.current) {
                setRegistro(null);
                setError({ origen: identidad, mensaje: mensajeError(err) });
            }
        }
    }, [bloqueo, conectado, identidad, recargar, verificarCatalogo, conciliar]);

    useEffect(() => {
        if (!identidad || !conectado) return;
        void refrescar();
        const alGuardar = event => {
            if (event.key === AVISO_ESPERA) void refrescar();
        };
        window.addEventListener('focus', refrescar);
        window.addEventListener('storage', alGuardar);
        return () => {
            window.removeEventListener('focus', refrescar);
            window.removeEventListener('storage', alGuardar);
        };
    }, [conectado, identidad, refrescar]);

    const cambiar = useCallback(async (origen, operacion) => {
        verificarSedeBorrador(origen, operacion.id, operacion.tipo === 'guardar');
        return cambiarBorrador(ambitoAlmacen(origen), operacion);
    }, []);
    const leer = (origen, id) => {
        verificarSedeBorrador(origen, id);
        return leerBorrador(ambitoAlmacen(origen), id);
    };

    const publicarActivo = useCallback((origen, fila, estado = {}) => {
        const valor = fila && { origen, fila, ...estado };
        if (ambitoActual.current !== origen) return;
        activoRef.current = valor;
        setActivo(valor);
    }, []);

    const actualizarLista = useCallback(async origen => {
        avisarCambio();
        try {
            await recargar(origen);
        } catch (err) {
            if (ambitoActual.current === origen) {
                setRegistro(null);
                setError({ origen, mensaje: mensajeError(err) });
            }
        }
    }, [recargar]);

    useEffect(() => {
        if (!identidad) return;
        const timer = window.setInterval(() => {
            const actual = activoRef.current;
            if (actual?.origen !== identidad || actual.perdido || actual.fila.intento || bloqueo.current || renovacion.current) return;
            // La verificación de sesión no debe retener el control de edición
            // si se corta la red mientras se prepara el ticket local.
            if (conectado && navigator.onLine) void refrescar();
            const operacion = cambiar(identidad, { tipo: 'renovar', id: actual.fila.id, revision: actual.fila.revision })
                .then(fila => publicarActivo(identidad, fila));
            renovacion.current = operacion.catch(err => {
                if (ambitoActual.current !== identidad) return;
                if (Date.now() >= actual.fila.control.venceEn || /revisión cambió|control vigente|no admite/.test(err?.message ?? '')) {
                    publicarActivo(identidad, actual.fila, { perdido: true });
                }
                onError(mensajeError(err));
            }).finally(() => { renovacion.current = null; });
        }, INTERVALO_CONTROL);
        return () => window.clearInterval(timer);
    }, [bloqueo, cambiar, conectado, identidad, onError, publicarActivo, refrescar]);

    async function ejecutar(operacion, { cobroLocal = false } = {}) {
        if (bloqueo.current || posOcupado()) return false;
        if (!identidad || (!conectado && !cobroLocal)) {
            onError('Conéctate para verificar la sesión, la terminal y el turno.');
            return false;
        }
        bloqueo.current = true;
        setOcupado(true);
        setError(null);
        try {
            await renovacion.current;
            comprobarAmbito(identidad);
            return await operacion(identidad);
        } catch (err) {
            if (ambitoActual.current === identidad) {
                setError({ origen: identidad, mensaje: mensajeError(err) });
                onError(mensajeError(err));
            }
            return false;
        } finally {
            bloqueo.current = false;
            setOcupado(false);
        }
    }

    async function guardarActual(origen, catalogo, alias) {
        const pedido = carritoHook.finalizarCarrito(catalogo);
        if (!pedido.carrito.length) throw new Error('Agrega productos al pedido antes de ponerlo en espera.');
        const bruto = subtotal(pedido.carrito);
        const descuento = pedido.descuentoVenta === '' ? 0 : leerImporteCentavos(pedido.descuentoVenta);
        if (bruto <= 0 || descuento === null || descuento >= bruto || descuento > maxDescuento(bruto)) {
            throw new Error('Revisa el descuento. Debe dejar un neto positivo y respetar el límite del 15 %.');
        }
        const actual = activoRef.current?.origen === origen ? activoRef.current : null;
        if (actual?.fila.intento) throw new Error('El cobro está en revisión.');
        const huella = JSON.stringify(proyectar(pedido));
        if (!actual && (pendienteAlta.current?.origen !== origen || pendienteAlta.current.huella !== huella)) {
            pendienteAlta.current = { origen, huella, id: nuevoIdBorrador() };
        }
        const alta = pendienteAlta.current;
        const fila = await cambiar(origen, {
            tipo: actual ? 'devolver' : 'guardar',
            id: actual?.fila.id ?? alta.id,
            revision: actual?.fila.revision ?? 0,
            ...pedido,
            carrito: normalizarCarrito(pedido.carrito)
        });
        comprobarAmbito(origen);
        pendienteAlta.current = null;
        publicarActivo(origen, null);
        setRevision(null);
        carritoHook.vaciarCarrito();
        let aviso = 'Pedido guardado en espera.';
        if (!actual && ALIAS_ESPERA.includes(alias)) {
            try { localStorage.setItem(claveAlias(fila.id), alias); }
            catch { aviso = 'Pedido guardado en espera. El navegador no pudo guardar el alias.'; }
        }
        onMensaje(aviso);
        await actualizarLista(origen);
        return true;
    }

    const guardar = alias => ejecutar(async origen =>
        guardarActual(origen, await verificar(origen), alias));

    const preparar = (borrador, { guardarPrimero = false, alias } = {}) => ejecutar(async origen => {
        const catalogo = await verificar(origen);
        const fila = await leer(origen, borrador.id);
        comprobarAmbito(origen);
        if (!esEditable(fila)) throw new Error('El borrador ya no está disponible.');
        if (fila.control && fila.control.venceEn > Date.now()) throw new Error('El borrador está en uso.');
        const ocupadoPorPedido = carritoHook.leerCarrito().carrito.length > 0 || activoRef.current?.origen === origen;
        if (ocupadoPorPedido && !guardarPrimero) throw new Error('Pon en espera el pedido activo antes de recuperar otro.');
        if (ocupadoPorPedido) await guardarActual(origen, catalogo, alias);
        comprobarAmbito(origen);
        setRevision({
            origen, fila, contenido: fila.contenido, catalogo, omitidas: [],
            vista: revalidar(fila.contenido, catalogo)
        });
        return true;
    });

    const cambiarOmitida = indice => {
        if (bloqueo.current || revision?.origen !== identidad) return;
        const { omitidas, contenido, catalogo } = revision;
        const nuevas = omitidas.includes(indice) ? omitidas.filter(i => i !== indice) : [...omitidas, indice];
        setRevision({ ...revision, omitidas: nuevas, vista: revalidar(contenido, catalogo, nuevas) });
    };

    const aceptar = ({ revisar = false } = {}) => ejecutar(async origen => {
        if (revision?.origen !== origen) return false;
        const catalogo = await verificar(origen);
        const { contenido, omitidas, fila, paraCobro } = revision;
        const vista = revalidar(contenido, catalogo, omitidas);
        const cambio = JSON.stringify(vista) !== JSON.stringify(revision.vista);
        setRevision({ ...revision, catalogo, vista });
        if (revisar || cambio || vista.conflictos.length) {
            if (cambio && !revisar) onMensaje('El catálogo volvió a cambiar. Revisa el pedido actualizado.');
            return false;
        }
        if (paraCobro) {
            const actual = activoRef.current;
            if (actual?.origen !== origen || actual.perdido || actual.fila.intento) {
                throw new Error('Verifica el control del borrador antes de aplicar los cambios.');
            }
            const renovado = await cambiar(origen, { tipo: 'renovar', id: fila.id, revision: actual.fila.revision });
            comprobarAmbito(origen);
            publicarActivo(origen, renovado);
        } else {
            if (carritoHook.leerCarrito().carrito.length || activoRef.current?.origen === origen) {
                throw new Error('El carrito está ocupado. Ponlo en espera antes de recuperar el pedido.');
            }
            const reclamado = await cambiar(origen, { tipo: 'reclamar', id: fila.id, revision: fila.revision });
            try {
                comprobarAmbito(origen);
                const reanudado = await cambiar(origen, { tipo: 'reanudar', id: fila.id, revision: reclamado.revision });
                comprobarAmbito(origen);
                publicarActivo(origen, reanudado);
            } catch (err) {
                await cambiar(origen, { tipo: 'liberar', id: fila.id, revision: reclamado.revision }).catch(() => {});
                throw err;
            }
        }
        carritoHook.reemplazarCarrito(vista.carrito, vista.descuentoVenta);
        setRevision(null);
        onMensaje(paraCobro ? 'Cambios aplicados al pedido.' : 'Pedido recuperado.');
        await actualizarLista(origen);
        return true;
    });

    const descartar = borrador => ejecutar(async origen => {
        await verificar(origen);
        const actual = activoRef.current?.origen === origen ? activoRef.current : null;
        const propio = actual?.fila.id === borrador.id;
        const fila = propio ? actual.fila : borrador;
        if (propio && actual.fila.intento) throw new Error('El cobro está en revisión.');
        const reclamado = !propio && fila.control?.venceEn <= Date.now()
            ? await cambiar(origen, { tipo: 'reclamar', id: fila.id, revision: fila.revision })
            : null;
        try {
            comprobarAmbito(origen);
            await cambiar(origen, {
                tipo: 'descartar', id: fila.id, revision: reclamado?.revision ?? fila.revision, confirmado: true
            });
        } catch (err) {
            if (reclamado) {
                await cambiar(origen, { tipo: 'liberar', id: fila.id, revision: reclamado.revision }).catch(() => {});
            }
            throw err;
        }
        comprobarAmbito(origen);
        try { localStorage.removeItem(claveAlias(fila.id)); } catch { /* Alias auxiliar. */ }
        if (propio) {
            publicarActivo(origen, null);
            carritoHook.vaciarCarrito();
        }
        setRevision(null);
        onMensaje('Borrador descartado.');
        await actualizarLista(origen);
        return true;
    });

    const antesDeCobrar = abrir => ejecutar(async origen => {
        const actual = activoRef.current;
        if (actual?.origen !== origen || actual.perdido || actual.fila.intento) {
            throw new Error('Verifica el control del borrador antes de cobrar.');
        }
        const sinRed = !conectado || !navigator.onLine;
        if (sinRed && ultimoCatalogo.current?.origen !== origen) {
            throw new Error('Conéctate para verificar el pedido antes de cobrar.');
        }
        const catalogo = sinRed ? ultimoCatalogo.current.productos : await verificar(origen);
        const pedido = carritoHook.finalizarCarrito(catalogo, { validarStock: false });
        const contenido = proyectar(pedido);
        const vista = revalidar(contenido, catalogo);
        if (vista.cambios.length || vista.conflictos.length) {
            if (sinRed) throw new Error('Conéctate para revisar los cambios del pedido antes de cobrar.');
            setRevision({ origen, fila: actual.fila, contenido, catalogo, omitidas: [], vista, paraCobro: true });
            return false;
        }
        const fila = await cambiar(origen, { tipo: 'renovar', id: actual.fila.id, revision: actual.fila.revision });
        comprobarAmbito(origen);
        publicarActivo(origen, fila);
        abrir();
        return true;
    }, { cobroLocal: true });

    async function iniciarCobro(id, payload, carrito, via) {
        if (bloqueo.current) throw new Error('Hay una operación de espera en curso.');
        bloqueo.current = true;
        try {
            await renovacion.current;
            comprobarAmbito(identidad);
            const actual = activoRef.current;
            if (actual?.origen !== identidad || actual.fila.id !== id || actual.perdido || actual.fila.intento ||
                Number(payload.cajaId) !== identidad.cajaId ||
                (via === 'cola' && Number(payload.usuarioId) !== identidad.usuarioId)) {
                throw new Error('Verifica el control del borrador antes de cobrar.');
            }
            const pedido = { carrito: normalizarCarrito(carrito), descuentoVenta: payload.descuento };
            // La cola conserva la solicitud original para validarla al volver.
            if (via === 'linea') {
                const vista = revalidar(proyectar(pedido), await verificar(identidad));
                if (vista.cambios.length || vista.conflictos.length) {
                    throw new Error('El catálogo cambió. Cierra el cobro y vuelve a revisar el pedido.');
                }
            }
            const huella = await huellaVenta(payload);
            comprobarAmbito(identidad);
            const fila = await cambiar(identidad, {
                tipo: 'iniciar_cobro', id, revision: actual.fila.revision, ...pedido,
                claveVenta: payload.claveVenta, via, huella
            });
            comprobarAmbito(identidad);
            publicarActivo(identidad, fila);
            setRegistro(previo => previo?.origen === identidad
                ? { ...previo, filas: previo.filas.filter(f => f.id !== id) } : previo);
            avisarCambio();
            return fila;
        } finally {
            bloqueo.current = false;
        }
    }

    function retirarIntento() {
        const actual = activoRef.current;
        if (actual?.origen !== identidad || !actual.fila.intento) return;
        publicarActivo(identidad, null);
        carritoHook.vaciarCarrito();
        try { localStorage.removeItem(claveAlias(actual.fila.id)); } catch { /* Alias auxiliar. */ }
        avisarCambio();
        void refrescar();
    }

    const actual = activo?.origen === identidad ? activo : null;
    const claves = conectado && consulta?.origen === identidad ? consulta.claves : [];
    const aviso = claves.length ? `Cobro en revisión. No vuelvas a cobrar. Concilia con Administración: ${claves.join(', ')}` : null;
    return {
        disponible: Boolean(identidad && conectado),
        borradores: conectado && registro?.origen === identidad ? registro.filas : [],
        error: error?.origen === identidad ? error.mensaje : aviso,
        aviso, conciliar,
        resolverCobro: async (fila, evidencia) => {
            comprobarAmbito(identidad);
            verificarSedeBorrador(identidad, fila.id);
            return resolverIntento(ambitoAlmacen(identidad), fila, evidencia);
        },
        activo: actual,
        ocupado,
        revision: revision?.origen === identidad && conectado ? revision : null,
        cerrarCopia: () => {
            if (bloqueo.current || posOcupado() || !actual?.perdido) return;
            publicarActivo(identidad, null);
            setRevision(null);
            carritoHook.vaciarCarrito();
            void refrescar();
        },
        cancelarRevision: () => { if (!bloqueo.current) { setRevision(null); setError(null); } },
        guardar, preparar, refrescar, aceptar, cambiarOmitida, descartar, antesDeCobrar, iniciarCobro, retirarIntento
    };
}
