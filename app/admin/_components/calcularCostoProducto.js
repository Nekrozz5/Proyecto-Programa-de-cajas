export function calcularCostoProducto({ tipo, insumos = [], productos = [], filasReceta = [], filasCombo = [], insumoUnitarioId, crearInsumoReventa = false, costoInsumoNuevo = 0, costoActual = 0, convertirMedida }) {
    if (tipo === 'unitario') {
        if (crearInsumoReventa) return Number(costoInsumoNuevo || 0);
        const insumo = insumos.find((i) => String(i.id) === String(insumoUnitarioId));
        return Number(insumo?.costo_por_unidad || 0);
    }
    if (tipo === 'receta') {
        return filasReceta.reduce((total, fila) => {
            if (!fila.insumoId || !fila.cantidad) return total;
            const insumo = insumos.find((i) => String(i.id) === String(fila.insumoId));
            if (!insumo) return total;
            const cantidad = Number(fila.cantidad) || 0;
            const convertida = fila.unidadReceta
                ? convertirMedida(cantidad, fila.unidadReceta, insumo.unidad_medida)
                : cantidad;
            return convertida === null ? total : total + convertida * Number(insumo.costo_por_unidad || 0);
        }, 0);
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
