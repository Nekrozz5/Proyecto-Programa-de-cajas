'use client';

import { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import {
    bolivianosACentavos,
    centavosABolivianos,
    proporcionRedondeadaCentavos,
    restarCentavos,
    sumarCentavos
} from '@/lib/dinero';

export function leerImporteCentavos(valor) {
    try {
        return bolivianosACentavos(valor, { permitirComa: true });
    } catch {
        return null;
    }
}

export function cantidadEnDiezMilesimas(cantidad) {
    const partes = /^(\d+)(?:\.(\d{1,4})0*)?$/.exec(String(cantidad));
    if (!partes) return null;
    const escalada = Number(partes[1] + (partes[2] || '').padEnd(4, '0'));
    return Number.isSafeInteger(escalada) ? escalada : null;
}

export function subtotalLineaCentavos({ precio, cantidad }) {
    const diezMilesimas = cantidadEnDiezMilesimas(cantidad);
    if (diezMilesimas === null) return null;
    try {
        return proporcionRedondeadaCentavos(bolivianosACentavos(precio), diezMilesimas, 10000);
    } catch {
        return null;
    }
}

export function cantidadInvalida(item) {
    return item.cantidadTexto === '' || !(cantidadEnDiezMilesimas(item.cantidad) > 0);
}

export function maximoProducto(prod) {
    return prod.tipo_inventario !== 'libre' && prod.unidades_disponibles != null
        ? Number(prod.unidades_disponibles)
        : Infinity;
}

export function precioUnitarioCentavos(base, opciones) {
    const precio = opciones.reduce((total, opcion) => sumarCentavos(
        total, bolivianosACentavos(opcion.precio_adicional ?? 0, { permitirNegativos: true })
    ), bolivianosACentavos(base));
    if (precio < 0) throw new RangeError('El precio unitario es negativo.');
    return precio;
}

export function claveLinea(productoId, opciones) {
    return `${productoId}__${opciones.map(o => o.id).sort((a, b) => a - b).join('_')}`;
}

export function crearLineaCarrito(prod, opciones, cantidad = 1) {
    return {
        itemKey: claveLinea(prod.id, opciones),
        productoId: prod.id,
        fechaVencimiento: prod.fecha_vencimiento || null,
        nombre: prod.nombre,
        precio: centavosABolivianos(precioUnitarioCentavos(prod.precio, opciones)),
        precioBase: prod.precio,
        cantidad,
        cantidadTexto: String(cantidad),
        maximoDisponible: maximoProducto(prod),
        modificadores: opciones
    };
}

function claveItem(item) {
    return item.itemKey || String(item.productoId);
}

/**
 * Hook para la gestión integral del estado del carrito de ventas en el POS.
 * Maneja adición con modificadores, cantidades editables por teclado con debounce,
 * límites de inventario físico y cálculo exacto de subtotales y descuentos.
 */
export function useCarrito({ onError, onLimpiarAlertas, bloqueado } = {}) {
    const [carrito, publicarCarrito] = useState([]);
    const [descuentoVenta, publicarDescuento] = useState('');
    const carritoActual = useRef(carrito);
    const descuentoActual = useRef(descuentoVenta);
    const typingTimers = useRef({});

    const setCarrito = useCallback((cambio) => {
        carritoActual.current = typeof cambio === 'function' ? cambio(carritoActual.current) : cambio;
        publicarCarrito(carritoActual.current);
    }, []);

    const setDescuentoVenta = useCallback((valor) => {
        if (bloqueado?.current) return;
        descuentoActual.current = valor;
        publicarDescuento(valor);
    }, [bloqueado]);

    const cancelarEdiciones = useCallback(() => {
        Object.values(typingTimers.current).forEach(clearTimeout);
        typingTimers.current = {};
    }, []);

    useEffect(() => cancelarEdiciones, [cancelarEdiciones]);

    const emitError = useCallback((msg) => {
        if (typeof onError === 'function') onError(msg);
    }, [onError]);

    const emitLimpiarAlertas = useCallback(() => {
        if (typeof onLimpiarAlertas === 'function') onLimpiarAlertas();
    }, [onLimpiarAlertas]);

    // La disponibilidad es común a todas las combinaciones de opciones del producto.
    const errorStockAlAgregar = useCallback(prod => {
        const maximo = maximoProducto(prod);
        const cantidad = carritoActual.current
            .filter(item => item.productoId === prod.id)
            .reduce((total, item) => total + (Number(item.cantidad) || 0), 0);
        return cantidad + 1 > maximo
            ? `Stock máximo alcanzado para "${prod.nombre}" (${maximo} productos disponibles).`
            : null;
    }, []);

    /**
     * Agrega un producto con sus opciones de modificadores seleccionadas al carrito.
     */
    const agregarAlCarrito = useCallback((prod, opcionesElegidas = []) => {
        if (bloqueado?.current) return { error: 'El pedido está bloqueado.' };
        emitLimpiarAlertas();

        function rechazar(error) {
            emitError(error);
            return { error };
        }

        let linea;
        try {
            linea = crearLineaCarrito(prod, opcionesElegidas);
        } catch {
            return rechazar(`El precio de "${prod.nombre}" no se puede cobrar en centavos.`);
        }

        const { itemKey, maximoDisponible: maxDisponible } = linea;
        const errorStock = errorStockAlAgregar(prod);
        if (errorStock) return rechazar(errorStock);

        clearTimeout(typingTimers.current[itemKey]);
        delete typingTimers.current[itemKey];
        setCarrito((prev) => {
            const existe = prev.find((item) => (item.itemKey || String(item.productoId)) === itemKey);
            const cantidadActual = existe ? (Number(existe.cantidad) || 0) : 0;
            const nuevaCantidad = cantidadActual + 1;

            if (existe) {
                return prev.map((item) =>
                    (item.itemKey || String(item.productoId)) === itemKey
                        ? { ...item, cantidad: nuevaCantidad, cantidadTexto: String(nuevaCantidad), maximoDisponible: maxDisponible }
                        : item
                );
            }

            return [...prev, linea];
        });
        return { agregado: true };
    }, [bloqueado, emitError, emitLimpiarAlertas, errorStockAlAgregar, setCarrito]);

    /**
     * Incrementa o decrementa la cantidad de un ítem existente en el pedido.
     */
    const cambiarCantidad = useCallback((itemKey, delta, productos = []) => {
        if (bloqueado?.current) return;
        emitLimpiarAlertas();
        if (typingTimers.current[itemKey]) {
            clearTimeout(typingTimers.current[itemKey]);
            delete typingTimers.current[itemKey];
        }

        setCarrito((prev) => {
            const item = prev.find((i) => (i.itemKey || String(i.productoId)) === String(itemKey));
            if (!item) return prev;

            const prodOriginal = productos.find((p) => p.id === item.productoId);
            const maxDisponible = prodOriginal ? maximoProducto(prodOriginal) : (item.maximoDisponible ?? Infinity);

            const nuevaCantidad = (Number(item.cantidad) || 0) + delta;

            if (nuevaCantidad <= 0) {
                return prev.filter((i) => (i.itemKey || String(i.productoId)) !== String(itemKey));
            }

            const totalProdEnCarrito = prev
                .filter((it) => it.productoId === item.productoId)
                .reduce((sum, it) => (it.itemKey || String(it.productoId)) === String(itemKey) ? sum + nuevaCantidad : sum + (Number(it.cantidad) || 0), 0);

            if (maxDisponible !== Infinity && totalProdEnCarrito > maxDisponible) {
                emitError(`Límite alcanzado: La cantidad máxima disponible para "${item.nombre}" es de ${maxDisponible} productos.`);
                return prev;
            }

            return prev.map((i) =>
                (i.itemKey || String(i.productoId)) === String(itemKey)
                    ? { ...i, cantidad: nuevaCantidad, cantidadTexto: String(nuevaCantidad), maximoDisponible: maxDisponible }
                    : i
            );
        });
    }, [bloqueado, emitError, emitLimpiarAlertas, setCarrito]);

    /**
     * Valida y fija la cantidad tras culminar la edición por teclado.
     */
    const finalizarEdicionCantidad = useCallback((itemKey, valor, productos = []) => {
        if (bloqueado?.current) return;
        if (typingTimers.current[itemKey]) {
            clearTimeout(typingTimers.current[itemKey]);
            delete typingTimers.current[itemKey];
        }

        setCarrito((prev) => {
            const item = prev.find((i) => (i.itemKey || String(i.productoId)) === String(itemKey));
            if (!item) return prev;

            const prodOriginal = productos.find((p) => p.id === item.productoId);
            const maxDisponible = prodOriginal ? maximoProducto(prodOriginal) : (item.maximoDisponible ?? Infinity);
            if (valor === String(item.cantidad) && !cantidadInvalida(item)) return prev;

            if (valor === '' || valor === null || valor === undefined) {
                return prev.map((i) =>
                    (i.itemKey || String(i.productoId)) === String(itemKey)
                        ? { ...i, cantidadTexto: valor, cantidad: 0 }
                        : i
                );
            }

            const num = /^\d+$/.test(valor) ? Number(valor) : NaN;

            if (cantidadEnDiezMilesimas(num) === null || num <= 0) {
                emitError(`Ingresa una cantidad entera mayor a 0 para "${item.nombre}".`);
                return prev.map((i) =>
                    (i.itemKey || String(i.productoId)) === String(itemKey)
                        ? { ...i, cantidadTexto: valor, cantidad: 0 }
                        : i
                );
            }

            const totalProdEnCarrito = prev
                .filter((it) => it.productoId === item.productoId)
                .reduce((sum, it) => (it.itemKey || String(it.productoId)) === String(itemKey) ? sum + num : sum + (Number(it.cantidad) || 0), 0);

            if (maxDisponible !== Infinity && totalProdEnCarrito > maxDisponible) {
                emitError(`Cantidad máxima superada: Para "${item.nombre}" el límite máximo disponible es de ${maxDisponible} productos.`);
                return prev.map((i) =>
                    (i.itemKey || String(i.productoId)) === String(itemKey)
                        ? { ...i, cantidadTexto: valor, cantidad: 0 }
                        : i
                );
            }

            emitLimpiarAlertas();
            return prev.map((i) =>
                (i.itemKey || String(i.productoId)) === String(itemKey)
                    ? { ...i, cantidad: num, cantidadTexto: String(num), maximoDisponible: maxDisponible }
                    : i
            );
        });
    }, [bloqueado, emitError, emitLimpiarAlertas, setCarrito]);

    /**
     * Refleja de inmediato el texto tipeado para fluidez total del teclado.
     */
    const handleInputCantidad = useCallback((itemKey, rawValor, productos = []) => {
        if (bloqueado?.current) return;
        emitLimpiarAlertas();

        setCarrito((prev) =>
            prev.map((item) =>
                (item.itemKey || String(item.productoId)) === String(itemKey)
                    ? { ...item, cantidadTexto: rawValor }
                    : item
            )
        );

        if (typingTimers.current[itemKey]) {
            clearTimeout(typingTimers.current[itemKey]);
        }

        const timer = setTimeout(() => {
            if (typingTimers.current[itemKey] !== timer) return;
            delete typingTimers.current[itemKey];
            finalizarEdicionCantidad(itemKey, rawValor, productos);
        }, 500);
        typingTimers.current[itemKey] = timer;
    }, [bloqueado, emitLimpiarAlertas, finalizarEdicionCantidad, setCarrito]);

    /**
     * Elimina un ítem específico del carrito.
     */
    const eliminarDelCarrito = useCallback((itemKey) => {
        if (bloqueado?.current) return;
        emitLimpiarAlertas();
        if (typingTimers.current[itemKey]) {
            clearTimeout(typingTimers.current[itemKey]);
            delete typingTimers.current[itemKey];
        }
        setCarrito((prev) => prev.filter((i) => (i.itemKey || String(i.productoId)) !== String(itemKey)));
    }, [bloqueado, emitLimpiarAlertas, setCarrito]);

    const reemplazarCarrito = useCallback((lineas, descuento = '') => {
        cancelarEdiciones();
        setCarrito(lineas);
        descuentoActual.current = descuento;
        publicarDescuento(descuento);
    }, [cancelarEdiciones, setCarrito]);

    const vaciarCarrito = useCallback(() => reemplazarCarrito([]), [reemplazarCarrito]);

    const leerCarrito = useCallback(() => ({
        carrito: carritoActual.current,
        descuentoVenta: descuentoActual.current
    }), []);

    const finalizarCarrito = useCallback((productos = [], { validarStock = true } = {}) => {
        cancelarEdiciones();
        const catalogo = new Map(productos.map(prod => [prod.id, prod]));
        const cantidades = new Map();
        const lineas = carritoActual.current.map(item => {
            const texto = item.cantidadTexto ?? String(item.cantidad);
            // El teclado admite enteros. Una línea restaurada puede tener hasta cuatro decimales.
            const cantidad = texto === String(item.cantidad) || /^\d+$/.test(texto) ? Number(texto) : 0;
            const unidades = cantidadEnDiezMilesimas(cantidad);
            if (!(unidades > 0)) throw new Error(`Revisa la cantidad de "${item.nombre}".`);
            cantidades.set(item.productoId, (cantidades.get(item.productoId) ?? 0) + unidades);
            const prod = catalogo.get(item.productoId);
            return { ...item, cantidad, cantidadTexto: String(cantidad),
                maximoDisponible: prod ? maximoProducto(prod) : (item.maximoDisponible ?? Infinity) };
        });
        if (validarStock) {
            for (const item of lineas) {
                if (cantidades.get(item.productoId) / 10000 > item.maximoDisponible) {
                    throw new Error(`La cantidad de "${item.nombre}" supera las unidades disponibles (${item.maximoDisponible}).`);
                }
            }
        }
        setCarrito(lineas);
        return { carrito: lineas, descuentoVenta: descuentoActual.current };
    }, [cancelarEdiciones, setCarrito]);

    // Cálculos monetarios y validaciones reactivas
    const subtotalCentavos = useMemo(() => {
        // Agregar al carrito ya agrupa por producto y opciones ordenadas.
        let total = 0;
        try {
            for (const item of carrito) {
                const subtotal = subtotalLineaCentavos(item);
                if (subtotal === null) return null;
                total = sumarCentavos(total, subtotal);
            }
        } catch {
            return null;
        }
        return total;
    }, [carrito]);
    const descuentoCentavos = String(descuentoVenta ?? '').trim() === '' ? 0 : leerImporteCentavos(descuentoVenta);
    const subtotalBrutoCarrito = centavosABolivianos(subtotalCentavos ?? 0);
    const descuentoAplicadoNum = centavosABolivianos(descuentoCentavos ?? 0);
    let descuentoInvalido = descuentoCentavos === null ||
        (subtotalCentavos !== null && descuentoCentavos > subtotalCentavos);
    let totalCarrito = subtotalBrutoCarrito;
    if (!descuentoInvalido && subtotalCentavos !== null) {
        try {
            totalCarrito = centavosABolivianos(restarCentavos(subtotalCentavos, descuentoCentavos));
        } catch {
            descuentoInvalido = true;
        }
    }
    const hayCantidadInvalida = carrito.some(cantidadInvalida);

    return {
        carrito,
        setCarrito,
        descuentoVenta,
        setDescuentoVenta,
        agregarAlCarrito,
        errorStockAlAgregar,
        cambiarCantidad,
        handleInputCantidad,
        finalizarEdicionCantidad,
        eliminarDelCarrito,
        vaciarCarrito,
        reemplazarCarrito,
        leerCarrito,
        finalizarCarrito,
        subtotalBrutoCarrito,
        descuentoAplicadoNum,
        descuentoInvalido,
        totalCarrito,
        hayCantidadInvalida
    };
}
