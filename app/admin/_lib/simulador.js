import { calcularCostoProducto } from '../_components/calcularCostoProducto.js';
import { bolivianosACentavos, centavosABolivianos, redondearBolivianosACentavos, restarCentavos } from '../../../lib/dinero.js';

export function crearEscenario(producto, insumos) {
    return {
        precio: String(producto.precio ?? ''),
        rendimiento: '1',
        ingredientes: (producto.receta || []).map(receta => {
            const insumo = insumos.find(i => String(i.id) === String(receta.insumo_id));
            return {
                id: String(receta.insumo_id),
                nombre: insumo?.nombre ?? receta.insumo_nombre ?? `Insumo #${receta.insumo_id}`,
                unidad: insumo?.unidad_medida ?? receta.insumo_unidad ?? '',
                cantidad: String(receta.cantidad_requerida ?? ''),
                costo: String(insumo?.costo_por_unidad ?? ''),
                disponible: Boolean(insumo)
            };
        })
    };
}

export function sustituirIngrediente(ingrediente, insumo) {
    return {
        id: String(insumo.id),
        nombre: insumo.nombre,
        unidad: insumo.unidad_medida,
        cantidad: insumo.unidad_medida === ingrediente.unidad ? ingrediente.cantidad : '',
        costo: String(insumo.costo_por_unidad ?? ''),
        disponible: true
    };
}

export function calcularEscenario({ precio, rendimiento, ingredientes }) {
    try {
        if (!ingredientes.length) throw new Error('La receta no tiene ingredientes registrados.');
        if (new Set(ingredientes.map(i => i.id)).size !== ingredientes.length) {
            throw new Error('Hay ingredientes duplicados. Selecciona un sustituto diferente.');
        }
        const faltante = ingredientes.find(i => !i.disponible || !i.unidad);
        if (faltante) throw new Error(`Falta el insumo o la unidad de ${faltante.nombre} en el catálogo disponible.`);
        let precioCentavos;
        try {
            precioCentavos = bolivianosACentavos(precio);
        } catch {
            throw new Error('El precio de venta debe ser no negativo y tener hasta dos decimales.');
        }
        const costoUnitario = calcularCostoProducto({
            tipo: 'receta',
            rendimiento,
            insumos: ingredientes.map(i => ({ id: i.id, nombre: i.nombre, costo_por_unidad: i.costo })),
            filasReceta: ingredientes.map(i => ({ insumoId: i.id, cantidad: i.cantidad }))
        });
        // Una venta de una unidad sin descuento liquida el CMV al centavo.
        const cmv = redondearBolivianosACentavos(String(costoUnitario));
        const ganancia = restarCentavos(precioCentavos, cmv);
        return {
            precio: centavosABolivianos(precioCentavos),
            costoUnitario,
            costoVenta: centavosABolivianos(cmv),
            ganancia: centavosABolivianos(ganancia),
            margen: precioCentavos > 0 ? ganancia / precioCentavos * 100 : null,
            recargo: cmv > 0 ? ganancia / cmv * 100 : null,
            costosCero: ingredientes.filter(i => Number(i.costo) === 0).map(i => i.nombre)
        };
    } catch (error) {
        return { error: error.message };
    }
}
