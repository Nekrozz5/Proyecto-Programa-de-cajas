const { getQuery, allQuery, runQuery, enTransaccion } = require('./db');
const { destinatarioGestionAnomalias, emitirAviso } = require('./avisos.repo');
const { validarVista } = require('../domain/avisos');
const {
    PREFIJO_ANOMALIA, HORA_MS, validarPeriodoAnomalias, validarReglasAnomalias, evaluarIndicadores
} = require('../domain/anomalias');

const LIMITE_CASOS = 50;
const ESPACIO_BLOQUEO_AVISOS_HORARIOS = 26007;

// La fecha de anulación de la cabecera coincide con la transición auditada
// del POS y también permite contar anulaciones históricas previas a la bitácora.
const INDICADORES = `
    WITH ventas AS (
        SELECT m.id, m.usuario_id, m.anulado_por, m.fecha_hora, m.fecha_anulacion,
               m.subtotal_bruto, m.descuento_total,
               m.fecha_hora >= $2 AND m.fecha_hora < $3 AS en_periodo,
               m.estado = 'anulado' AND m.fecha_anulacion >= $2 AND m.fecha_anulacion < $3 AS anulada,
               m.subtotal_bruto > 0 AND m.subtotal_bruto < 'Infinity'::numeric
                   AND m.descuento_total >= 0 AND m.descuento_total < m.subtotal_bruto
                   AND trunc(m.subtotal_bruto, 2) = m.subtotal_bruto
                   AND trunc(m.descuento_total, 2) = m.descuento_total
                   AND m.monto = m.subtotal_bruto - m.descuento_total AS comparable
        FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id AND u.tenant_id = $1
        WHERE m.tipo = 'ingreso' AND m.categoria_contable = 'venta'
          AND m.estado IN ('completado', 'anulado')
          AND ((m.fecha_hora >= $2 AND m.fecha_hora < $3)
               OR (m.estado = 'anulado' AND m.fecha_anulacion >= $2 AND m.fecha_anulacion < $3))
    ), descuentos AS (
        SELECT * FROM ventas
        WHERE en_periodo AND comparable AND descuento_total * 10000 >= subtotal_bruto * $4::int
    )
    SELECT count(*) FILTER (WHERE en_periodo)::int AS "ventasPeriodo",
           count(*) FILTER (WHERE anulada)::int AS anuladas,
           count(*) FILTER (WHERE anulada AND en_periodo IS NOT TRUE)::int AS "anuladasFueraDeCohorte",
           count(*) FILTER (WHERE en_periodo AND comparable)::int AS "ventasEvaluables",
           (SELECT count(*)::int FROM descuentos) AS "descuentosSobreUmbral",
           (
               SELECT jsonb_agg(jsonb_build_object(
                   'movimientoId', v.id::text, 'vendedorId', v.usuario_id::text,
                   'ejecutorId', coalesce(a.actor_id, v.anulado_por)::text, 'aprobadorId', NULL::text,
                   'instante', to_char(v.fecha_anulacion AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                   'origenHistorial', CASE WHEN a.id IS NULL THEN 'movimientos' ELSE 'eventos_auditoria' END,
                   'idHistorial', coalesce(a.id, v.id)::text
               ) ORDER BY v.fecha_anulacion, v.id)
               FROM (
                   SELECT * FROM ventas WHERE anulada ORDER BY fecha_anulacion, id LIMIT $5
               ) v LEFT JOIN LATERAL (
                   SELECT id, actor_id FROM eventos_auditoria
                   WHERE entidad = 'movimientos' AND entidad_id = v.id AND evento = 'anulacion'
                   ORDER BY id LIMIT 1
               ) a ON true
           ) AS "casosAnulacion",
           (
               SELECT jsonb_agg(jsonb_build_object(
                   'movimientoId', v.id::text, 'vendedorId', v.usuario_id::text,
                   'ejecutorId', v.usuario_id::text, 'aprobadorId', a.aprobador_id::text,
                   'instante', to_char(v.fecha_hora AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                   'brutoCentavos', trunc(v.subtotal_bruto * 100)::text,
                   'descuentoCentavos', trunc(v.descuento_total * 100)::text,
                   'origenHistorial', CASE WHEN a.movimiento_id IS NULL THEN 'movimientos' ELSE 'autorizaciones_descuento' END,
                   'idHistorial', v.id::text
               ) ORDER BY v.fecha_hora, v.id)
               FROM (
                   SELECT * FROM descuentos ORDER BY fecha_hora, id LIMIT $5
               ) v LEFT JOIN autorizaciones_descuento a
                 ON a.tenant_id = $1 AND a.movimiento_id = v.id
                 AND a.operador_id = v.usuario_id AND a.consumida_en IS NOT NULL
           ) AS "casosDescuento"
    FROM ventas`;

// Productor interno. El llamador de servidor aporta las reglas aprobadas
// para el negocio. El navegador no puede suministrar reglas ni identidades.
async function recalcularAnomalias(usuario, datos, reglasConfiguradas) {
    return enTransaccion(async () => {
        const { vista, params: [tenantId, actorId] } = await destinatarioGestionAnomalias(usuario);
        validarVista(datos, vista, ['desde']);
        const periodo = validarPeriodoAnomalias(datos.desde);
        const reglas = validarReglasAnomalias(reglasConfiguradas);
        const incidencia = `${PREFIJO_ANOMALIA}${periodo.desde}`;

        // En la base operativa solo se serializan recalculaciones de la misma hora.
        // La primera evidencia se conserva incluso si luego aparecen ventas tardías.
        await getQuery('SELECT pg_advisory_xact_lock($1::int, $2::int)',
            [ESPACIO_BLOQUEO_AVISOS_HORARIOS, Date.parse(periodo.desde) / HORA_MS]);
        const previos = await allQuery(`
            SELECT origen, id FROM avisos
            WHERE tenant_id = $1 AND incidencia = $2 AND origen IN ('anulacion', 'descuento')`,
        [tenantId, incidencia]);
        const totales = await getQuery(INDICADORES,
            [tenantId, periodo.desde, periodo.hasta, reglas.descuentoMinimoPuntosBase, LIMITE_CASOS]);
        const indicadores = evaluarIndicadores(periodo, reglas, totales);
        const casosPorOrigen = { anulacion: totales.casosAnulacion, descuento: totales.casosDescuento };
        const avisos = [];
        for (const [origen, indicador] of Object.entries(indicadores)) {
            const previo = previos.find(aviso => aviso.origen === origen);
            if (previo) {
                avisos.push({ origen, id: previo.id, creado: false });
            } else if (indicador.cumple) {
                const casos = casosPorOrigen[origen];
                const emitido = await emitirAviso({ origen, incidencia, prioridad: 'media', objetoId: casos[0].movimientoId });
                if (emitido.creado) {
                    const evidencia = { ...indicador, casos, casosOmitidos: indicador.valorObservado - casos.length };
                    await runQuery(`
                        INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, despues)
                        VALUES ('avisos', $1, 'anomalia_detectada', $2, $3::jsonb)`,
                    [emitido.id, actorId, JSON.stringify(evidencia)]);
                }
                avisos.push({ origen, ...emitido });
            }
        }
        return { vista, indicadores, avisos };
    });
}

module.exports = { recalcularAnomalias };
