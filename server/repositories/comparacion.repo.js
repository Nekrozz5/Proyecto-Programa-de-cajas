const { allQuery } = require('./db');
const { prepararComparacion, resumirComparacion } = require('../domain/comparacion');

async function obtenerComparacionVentas(datos) {
    const consulta = prepararComparacion(datos);
    const { actual, base, filtros, corte } = consulta;
    // Los límites se convierten a instantes en PostgreSQL; fecha_hora conserva su índice.
    // Ambos agregados se leen en una sola sentencia y comparten el mismo snapshot.
    const filas = await allQuery(`
        WITH periodos (nombre, inicio, fin) AS (
            VALUES ('actual', $1::date, $2::date), ('base', $3::date, $4::date)
        )
        SELECT p.nombre, resumen.*,
            ($5::bigint IS NULL OR EXISTS (SELECT 1 FROM cajas_fisicas WHERE id = $5)) AS caja_valida
        FROM periodos p
        CROSS JOIN LATERAL (
            SELECT
                ROUND(COALESCE(SUM(m.monto) FILTER (WHERE m.tipo = 'ingreso'), 0), 2)::text AS ventas,
                ROUND(COALESCE(SUM(m.monto) FILTER (WHERE m.tipo = 'egreso'), 0), 2)::text AS devoluciones,
                COUNT(*) FILTER (WHERE m.tipo = 'ingreso') AS tickets
            FROM movimientos m
            JOIN cajas c ON c.id = m.caja_id
            LEFT JOIN devoluciones d ON d.movimiento_id = m.id
            LEFT JOIN movimientos v ON v.id = d.venta_id
            WHERE m.fecha_hora >= (p.inicio::timestamp AT TIME ZONE 'America/La_Paz')
              AND m.fecha_hora < (p.fin::timestamp AT TIME ZONE 'America/La_Paz')
              AND m.fecha_hora < $7::timestamptz
              AND m.estado = 'completado'
              AND ($5::bigint IS NULL OR c.caja_fisica_id = $5)
              AND ($6::text IS NULL OR COALESCE(CASE WHEN m.tipo = 'egreso' THEN v.canal_venta
                    ELSE m.canal_venta END, 'local') = $6)
              AND ((m.tipo = 'ingreso' AND COALESCE(m.categoria_contable, 'venta') = 'venta'
                    AND EXISTS (SELECT 1 FROM detalle_movimientos dm WHERE dm.movimiento_id = m.id))
                OR (m.tipo = 'egreso' AND m.categoria_contable = 'devolucion' AND d.venta_id IS NOT NULL))
        ) resumen
    `, [actual.desde, actual.hastaExclusivo, base.desde, base.hastaExclusivo,
        filtros.cajaFisicaId, filtros.canal, corte]);

    if (!filas[0].caja_valida) throw Object.assign(new Error('Caja física inexistente en el negocio.'), { status: 400 });
    return resumirComparacion(consulta, Object.fromEntries(filas.map(fila => [fila.nombre, fila])));
}

module.exports = { obtenerComparacionVentas };
