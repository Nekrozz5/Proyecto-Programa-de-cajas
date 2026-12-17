'use client';

import { useState, useRef, useMemo, useCallback } from 'react';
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

function cantidadEnDiezMilesimas(cantidad) {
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

/**
 * Hook para la gestión integral del estado del carrito de ventas en el POS.
 * Maneja adición con modificadores, cantidades editables por teclado con debounce,
 * límites de inventario físico y cálculo exacto de subtotales y descuentos.
 */
export function useCarrito({ onError, onLimpiarAlertas } = {}) {
    const [carrito, setCarrito] = useState([]);
    const [descuentoVenta, setDescuentoVenta] = useState('');
    const typingTimers = useRef({});

    const emitError = useCallback((msg) => {
        if (typeof onError === 'function') onError(msg);
    }, [onError]);

    const emitLimpiarAlertas = useCallback(() => {
        if (typeof onLimpiarAlertas === 'function') onLimpiarAlertas();
    }, [onLimpiarAlertas]);

    /**
     * Agrega un producto con sus opciones de modificadores seleccionadas al carrito.
     */
    const agregarAlCarrito = useCallback((prod, opcionesElegidas = []) => {
        emitLimpiarAlertas();
        const sortedModIds = opcionesElegidas.map((o) => o.id).sort((a, b) => a - b);
        const itemKey = `${prod.id}__${sortedModIds.join('_')}`;

        let precioUnitario;
        try {
            const precioCentavos = opcionesElegidas.reduce((total, opcion) => sumarCentavos(
                total, bolivianosACentavos(opcion.precio_adicional ?? 0, { permitirNegativos: true })
            ), bolivianosACentavos(prod.precio));
            if (precioCentavos < 0) throw new RangeError();
            precioUnitario = centavosABolivianos(precioCentavos);
        } catch {
            emitError(`El precio de "${prod.nombre}" no se puede cobrar en centavos.`);
            return;
        }

        setCarrito((prev) => {
            const existe = prev.find((item) => (item.itemKey || String(item.productoId)) === itemKey);
            const cantidadActual = existe ? (Number(existe.cantidad) || 0) : 0;
            const nuevaCantidad = cantidadActual + 1;
            const maxDisponible = (prod.tipo_inventario !== 'libre' && prod.unidades_disponibles !== null)
                ? prod.unidades_disponibles
                : Infinity;

            const totalProdEnCarrito = prev
                .filter((it) => it.productoId === prod.id)
                .reduce((sum, it) => sum + (Number(it.cantidad) || 0), 0);

            if (maxDisponible !== Infinity && (totalProdEnCarrito + 1) > maxDisponible) {
                emitError(`Stock máximo alcanzado para "${prod.nombre}" (${maxDisponible} productos disponibles).`);
                return prev;
            }

            if (existe) {
                return prev.map((item) =>
                    (item.itemKey || String(item.productoId)) === itemKey
                        ? { ...item, cantidad: nuevaCantidad, cantidadTexto: String(nuevaCantidad), maximoDisponible: maxDisponible }
                        : item
                );
            }

            return [
                ...prev,
                {
                    itemKey,
                    productoId: prod.id,
                    fechaVencimiento: prod.fecha_vencimiento || null,
                    nombre: prod.nombre,
                    precio: precioUnitario,
                    precioBase: prod.precio,
                    cantidad: 1,
                    cantidadTexto: '1',
                    maximoDisponible: maxDisponible,
                    modificadores: opcionesElegidas
                }
            ];
        });
    }, [emitError, emitLimpiarAlertas]);

    /**
     * Incrementa o decrementa la cantidad de un ítem existente en el pedido.
     */
    const cambiarCantidad = useCallback((itemKey, delta, productos = []) => {
        emitLimpiarAlertas();
        if (typingTimers.current[itemKey]) {
            clearTimeout(typingTimers.current[itemKey]);
            delete typingTimers.current[itemKey];
        }

        setCarrito((prev) => {
            const item = prev.find((i) => (i.itemKey || String(i.productoId)) === String(itemKey));
            if (!item) return prev;

            const prodOriginal = productos.find((p) => p.id === item.productoId);
            const maxDisponible = (prodOriginal && prodOriginal.tipo_inventario !== 'libre' && prodOriginal.unidades_disponibles !== null)
                ? prodOriginal.unidades_disponibles
                : (item.maximoDisponible ?? Infinity);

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
    }, [emitError, emitLimpiarAlertas]);

    /**
     * Valida y fija la cantidad tras culminar la edición por teclado.
     */
    const finalizarEdicionCantidad = useCallback((itemKey, valor, productos = []) => {
        if (typingTimers.current[itemKey]) {
            clearTimeout(typingTimers.current[itemKey]);
            delete typingTimers.current[itemKey];
        }

        setCarrito((prev) => {
            const item = prev.find((i) => (i.itemKey || String(i.productoId)) === String(itemKey));
            if (!item) return prev;

            const prodOriginal = productos.find((p) => p.id === item.productoId);
            const maxDisponible = (prodOriginal && prodOriginal.tipo_inventario !== 'libre' && prodOriginal.unidades_disponibles !== null)
                ? prodOriginal.unidades_disponibles
                : (item.maximoDisponible ?? Infinity);

            if (valor === '' || valor === null || valor === undefined) {
                return prev.map((i) =>
                    (i.itemKey || String(i.productoId)) === String(itemKey)
                        ? { ...i, cantidadTexto: '', cantidad: 0 }
                        : i
                );
            }

            const num = /^\d+$/.test(valor) ? Number(valor) : NaN;

            if (cantidadEnDiezMilesimas(num) === null || num <= 0) {
                emitError(`Ingresa una cantidad entera mayor a 0 para "${item.nombre}".`);
                return prev.map((i) =>
                    (i.itemKey || String(i.productoId)) === String(itemKey)
                        ? { ...i, cantidadTexto: '', cantidad: 0 }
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
                        ? { ...i, cantidadTexto: '', cantidad: 0 }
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
    }, [emitError, emitLimpiarAlertas]);

    /**
     * Refleja de inmediato el texto tipeado para fluidez total del teclado.
     */
    const handleInputCantidad = useCallback((itemKey, rawValor, productos = []) => {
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

        typingTimers.current[itemKey] = setTimeout(() => {
            finalizarEdicionCantidad(itemKey, rawValor, productos);
        }, 500);
    }, [emitLimpiarAlertas, finalizarEdicionCantidad]);

    /**
     * Elimina un ítem específico del carrito.
     */
    const eliminarDelCarrito = useCallback((itemKey) => {
        emitLimpiarAlertas();
        if (typingTimers.current[itemKey]) {
            clearTimeout(typingTimers.current[itemKey]);
            delete typingTimers.current[itemKey];
        }
        setCarrito((prev) => prev.filter((i) => (i.itemKey || String(i.productoId)) !== String(itemKey)));
    }, [emitLimpiarAlertas]);

    /**
     * Vacía completamente el carrito y limpia los timers pendientes.
     */
    const vaciarCarrito = useCallback(() => {
        Object.values(typingTimers.current).forEach((t) => clearTimeout(t));
        typingTimers.current = {};
        setCarrito([]);
        setDescuentoVenta('');
    }, []);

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
        cambiarCantidad,
        handleInputCantidad,
        finalizarEdicionCantidad,
        eliminarDelCarrito,
        vaciarCarrito,
        subtotalBrutoCarrito,
        descuentoAplicadoNum,
        descuentoInvalido,
        totalCarrito,
        hayCantidadInvalida
    };
}
