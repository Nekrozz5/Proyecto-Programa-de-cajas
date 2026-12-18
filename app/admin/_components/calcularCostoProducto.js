function escalarDecimal(valor, decimales, campo) {
    const partes = /^(\d+)(?:\.(\d+))?$/.exec(String(valor ?? '').trim());
    if (!partes || /[1-9]/.test((partes[2] || '').slice(decimales))) {
        throw new Error(`${campo} debe ser un decimal no negativo de hasta ${decimales} decimales.`);
    }
    const unidades = BigInt(partes[1] + (partes[2] || '').slice(0, decimales).padEnd(decimales, '0'));
    if (!Number.isSafeInteger(Number(unidades))) throw new Error(`${campo} excede el rango seguro.`);
    const [entero, fraccion = ''] = String(Number(unidades) / 10 ** decimales).split('.');
    if (BigInt(entero + fraccion.padEnd(decimales, '0')) !== unidades) {
        throw new Error(`${campo} pierde precisión.`);
    }
    return unidades;
}

export function calcularCostoProducto({ tipo, insumos = [], productos = [], filasReceta = [], filasCombo = [], insumoUnitarioId, crearInsumoReventa = false, costoInsumoNuevo = 0, costoActual = 0, convertirMedida, rendimiento }) {
    if (tipo === 'unitario') {
        if (crearInsumoReventa) return Number(costoInsumoNuevo || 0);
        const insumo = insumos.find((i) => String(i.id) === String(insumoUnitarioId));
        return Number(insumo?.costo_por_unidad || 0);
    }
    if (tipo === 'receta') {
        // El simulador solicita una valoración estricta por tanda. Los formularios
        // de catálogo conservan su vista previa tolerante mientras se completan.
        const simular = rendimiento !== undefined;
        const total = filasReceta.reduce((total, fila) => {
            if (!simular && (!fila.insumoId || !fila.cantidad)) return total;
            const insumo = insumos.find((i) => String(i.id) === String(fila.insumoId));
            if (simular) {
                if (!insumo) throw new Error('Falta un ingrediente del catálogo.');
                const cantidad = escalarDecimal(fila.cantidad, 4, `Cantidad de ${insumo.nombre}`);
                if (cantidad === 0n) throw new Error(`Cantidad de ${insumo.nombre} debe ser mayor a cero.`);
                if (insumo.costo_por_unidad == null || String(insumo.costo_por_unidad).trim() === '') {
                    throw new Error(`Falta costo de ${insumo.nombre}.`);
                }
                return total + cantidad * escalarDecimal(insumo.costo_por_unidad, 6, `Costo de ${insumo.nombre}`);
            }
            if (!insumo) return total;
            const cantidad = Number(fila.cantidad) || 0;
            const convertida = fila.unidadReceta
                ? convertirMedida(cantidad, fila.unidadReceta, insumo.unidad_medida)
                : cantidad;
            return convertida === null ? total : total + convertida * Number(insumo.costo_por_unidad || 0);
        }, simular ? 0n : 0);
        if (!simular) return total;
        const unidades = escalarDecimal(rendimiento, 4, 'Rendimiento');
        if (unidades === 0n) throw new Error('El rendimiento debe ser mayor a cero.');
        // Suma a escala 10, dividida por rendimiento a escala 4.
        // Redondear una sola vez a 4 decimales, como el costo congelado de venta.
        const divisor = unidades * 100n;
        const costo4 = (total + divisor / 2n) / divisor;
        const costo = Number(costo4) / 10000;
        if (escalarDecimal(costo, 4, 'Costo de producto') !== costo4) {
            throw new Error('El costo de producto pierde precisión.');
        }
        return costo;
    }
    if (tipo === 'combo') {
        return filasCombo.reduce((total, fila) => {
            if (!fila.productoId || !fila.cantidad) return total;
            const producto = productos.find((p) => String(p.id) === String(fila.productoId));
            return producto ? total + (Number(fila.cantidad) || 0) * Number(producto.costo || 0) : total;
        }, 0);
    }
    return Number(costoActual || 0);
}
