const { redondear2, numeroNoNegativo } = require('./db');
const { validarFormatoFechaYYYYMMDD } = require('../domain/fechas');

// El llamador mantiene abierta la transacción y entrega su cliente operativo.
async function crearInsumoEnTransaccion(client, {
    nombre, unidadMedida, stockInicial = 0, costoPorUnidad = 0,
    stockSeguridad = 0, tiempoEntregaDias = 1, fechaVencimiento = null,
    proveedor = null, usuarioId = null
}) {
    if (!client || typeof client.query !== 'function') {
        throw new Error('La creación del insumo requiere un cliente transaccional.');
    }
    if (!nombre || String(nombre).trim() === '') {
        throw new Error('El nombre del insumo es obligatorio.');
    }
    const stock = Number(numeroNoNegativo(stockInicial ?? 0, 'El stock inicial del insumo').toFixed(4));
    const cpp = Number(numeroNoNegativo(costoPorUnidad ?? 0, 'El costo por unidad del insumo').toFixed(6));
    const minimo = Number(numeroNoNegativo(stockSeguridad ?? 0, 'El stock de seguridad').toFixed(4));
    const entrega = numeroNoNegativo(tiempoEntregaDias ?? 1, 'El tiempo de entrega en días');
    const unidad = unidadMedida ? String(unidadMedida).trim().toLowerCase() : 'unidades';
    const { rows: [{ id }] } = await client.query(
        `INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad, stock_seguridad, tiempo_entrega_dias, fecha_vencimiento)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [String(nombre).trim(), unidad, stock, cpp, minimo, entrega, validarFormatoFechaYYYYMMDD(fechaVencimiento)]
    );
    if (stock > 0) {
        const provNombre = proveedor && String(proveedor).trim() !== '' ? String(proveedor).trim() : null;
        const motivo = provNombre ? `Inventario inicial (Proveedor: ${provNombre})` : 'Inventario inicial';
        await client.query(
            `INSERT INTO movimientos_insumos (
                insumo_id, usuario_id, tipo, cantidad, stock_resultante, costo_unitario,
                costo_promedio_resultante, monto_total_compra, proveedor_nombre, motivo, stock_antes, cpp_antes
             ) VALUES ($1, $2, 'inventario_inicial', $3, $3, $4, $4, $5, $6, $7, 0, 0)`,
            [id, usuarioId ? Number(usuarioId) : null, stock, cpp, redondear2(stock * cpp), provNombre, motivo]
        );
    }
    return id;
}

module.exports = { crearInsumoEnTransaccion };
