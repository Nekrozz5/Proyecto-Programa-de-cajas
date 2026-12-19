const { allQuery } = require('./db');
const { importesProrrateoSql, prorratearPorMovimiento } = require('./reportes.repo');
const { prepararMargenes, resumirMargenes } = require('../domain/margenes');

// Una sentencia obtiene las líneas completas de cada ticket y las salidas
// vinculadas, con un único snapshot. Las opciones y componentes ya están
// valorados en d.subtotal y d.costo_unitario; no se unen sus tablas 1:N.
async function leerMargenes({ periodo, filtros, corte, dimension, orden, dias = null }) {
    const filas = await allQuery(`
        WITH seleccion AS (
            SELECT m.id, m.tipo, m.fecha_hora, m.subtotal_bruto, m.descuento_total, m.monto
            FROM movimientos m
            JOIN cajas c ON c.id = m.caja_id
            LEFT JOIN devoluciones r ON r.movimiento_id = m.id
            LEFT JOIN movimientos v ON v.id = r.venta_id
            WHERE m.fecha_hora >= COALESCE($1::date::timestamp AT TIME ZONE 'America/La_Paz',
                      date_trunc('second', $3::timestamptz) - ($6::double precision * INTERVAL '24 hours'))
              AND ($2::date IS NULL OR m.fecha_hora < ($2::date::timestamp AT TIME ZONE 'America/La_Paz'))
              AND m.fecha_hora < $3::timestamptz
              AND m.estado = 'completado'
              AND ($4::bigint IS NULL OR c.caja_fisica_id = $4)
              AND ($5::text IS NULL OR COALESCE(CASE WHEN m.tipo = 'egreso' THEN v.canal_venta
                    ELSE m.canal_venta END, 'local') = $5)
              AND ((m.tipo = 'ingreso' AND COALESCE(m.categoria_contable, 'venta') = 'venta')
                OR (m.tipo = 'egreso' AND m.categoria_contable = 'devolucion' AND r.venta_id IS NOT NULL))
        ), lineas AS (
            SELECT d.id AS detalle_id, m.id AS movimiento_id, d.producto_id, d.cantidad::text::numeric AS cantidad,
                EXTRACT(HOUR FROM m.fecha_hora AT TIME ZONE 'America/La_Paz')::integer AS hora,
                ${importesProrrateoSql}, NULL::numeric AS ingreso_neto, FALSE AS devolucion
            FROM seleccion m JOIN detalle_movimientos d ON d.movimiento_id = m.id
            WHERE m.tipo = 'ingreso'
            UNION ALL
            SELECT d.id, m.id, d.producto_id, -r.cantidad,
                EXTRACT(HOUR FROM m.fecha_hora AT TIME ZONE 'America/La_Paz')::integer,
                CASE WHEN r.reponer THEN -r.costo ELSE 0 END,
                (-(r.neto + r.descuento))::text, (-m.subtotal_bruto)::text,
                (-m.descuento_total)::text, (-m.monto)::text, -r.neto, TRUE
            FROM seleccion m JOIN devoluciones_detalle r ON r.movimiento_id = m.id
            JOIN detalle_movimientos d ON d.id = r.detalle_id
            WHERE m.tipo = 'egreso'
        )
        SELECT l.detalle_id, l.movimiento_id, l.producto_id, ROUND(l.cantidad, 4)::text AS cantidad, l.hora,
            l.costo_total::text, l.subtotal, l.subtotal_bruto_mov, l.descuento_total_mov,
            l.monto_neto_mov, l.ingreso_neto::text, l.devolucion,
            p.nombre AS producto_nombre, p.categoria AS producto_categoria, p.activo, p.tipo_inventario,
            validacion.caja_valida
        FROM (SELECT ($4::bigint IS NULL OR EXISTS (SELECT 1 FROM cajas_fisicas WHERE id = $4)) AS caja_valida) validacion
        LEFT JOIN lineas l ON TRUE
        LEFT JOIN productos p ON p.id = l.producto_id
        ORDER BY l.movimiento_id, l.detalle_id
    `, [periodo?.desde ?? null, periodo?.hastaExclusivo ?? null, corte, filtros.cajaFisicaId, filtros.canal, dias]);

    if (!filas[0].caja_valida) throw Object.assign(new Error('Caja física inexistente en el negocio.'), { status: 400 });
    const lineas = filas.filter(fila => fila.detalle_id !== null);
    const grupos = prorratearPorMovimiento(lineas.filter(fila => !fila.devolucion), lineas.filter(fila => fila.devolucion));
    return resumirMargenes(grupos, dimension, orden);
}

async function obtenerRentabilidad(datos) {
    const consulta = prepararMargenes(datos);
    return { zonaHoraria: 'America/La_Paz', ...consulta, ...await leerMargenes(consulta) };
}

// Mantiene la ventana móvil de la matriz existente de inteligencia comercial.
function obtenerMargenesMatriz(dias) {
    return leerMargenes({ dias, corte: new Date().toISOString(), filtros: { cajaFisicaId: null, canal: null },
        dimension: 'producto', orden: { campo: 'unidadesNetas', direccion: 'desc' } });
}

module.exports = { obtenerRentabilidad, obtenerMargenesMatriz };
