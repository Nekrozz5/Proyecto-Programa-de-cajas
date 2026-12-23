const { getQuery, allQuery, runQuery, enTransaccion } = require('./db');
const { destinatarioGestionAnomalias, emitirAviso } = require('./avisos.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { validarVista, errorAviso } = require('../domain/avisos');
const {
    REGLAS_PROPUESTAS, iniciosReglas, siguienteHoraAnomalias,
    PREFIJO_ANOMALIA, HORA_MS, validarPeriodoAnomalias, validarReglasAnomalias, evaluarIndicadores
} = require('../domain/anomalias');

const LIMITE_CASOS = 50;
const ESPACIO_BLOQUEO_AVISOS_HORARIOS = 26007;
const ESPACIO_BLOQUEO_PROGRAMACION = 26008;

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

// Tanto el recálculo autorizado como el procesador entran con transacción y
// contexto de negocio. Solo la primera emisión registra evidencia.
async function evaluarHora({ periodo, reglas, actorId, origenes, versionReglas }) {
    const { tenantId } = exigirContextoTenant();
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
    for (const origen of origenes ?? Object.keys(indicadores)) {
        const indicador = indicadores[origen];
        const previo = previos.find(aviso => aviso.origen === origen);
        if (previo) {
            avisos.push({ origen, id: previo.id, creado: false });
        } else if (indicador.cumple) {
            const casos = casosPorOrigen[origen];
            const emitido = await emitirAviso({ origen, incidencia, prioridad: 'media', objetoId: casos[0].movimientoId });
            if (emitido.creado) {
                const evidencia = {
                    ...indicador, casos, casosOmitidos: indicador.valorObservado - casos.length,
                    ...(actorId === null ? { generacion: 'automatica', versionReglas } : { generacion: 'manual' })
                };
                await runQuery(`
                    INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, despues)
                    VALUES ('avisos', $1, 'anomalia_detectada', $2, $3::jsonb)`,
                [emitido.id, actorId, JSON.stringify(evidencia)]);
            }
            avisos.push({ origen, ...emitido });
        }
    }
    return { indicadores, avisos };
}

async function recalcularAnomalias(usuario, datos, reglasConfiguradas) {
    return enTransaccion(async () => {
        const { vista, params: [, actorId] } = await destinatarioGestionAnomalias(usuario);
        validarVista(datos, vista, ['desde']);
        const periodo = validarPeriodoAnomalias(datos.desde);
        const reglas = validarReglasAnomalias(reglasConfiguradas);
        return { vista, ...await evaluarHora({ periodo, reglas, actorId }) };
    });
}

// La configuración y el avance son dos historiales de un único negocio por base.
// El índice (entidad, entidad_id, id) permite recuperar solo la última entrada.
// El avance horario no cambia la versión de las preferencias de la pantalla.
async function ultimaEntrada(tenantId, entidad) {
    return getQuery(`
        SELECT id, despues FROM eventos_auditoria
        WHERE entidad = $1 AND entidad_id = 1 AND despues->>'tenantId' = $2
        ORDER BY id DESC LIMIT 1`, [entidad, tenantId]);
}

async function leerProgramacion(tenantId) {
    const fila = await ultimaEntrada(tenantId, 'reglas_anomalias');
    if (!fila) return { version: '0', reglas: REGLAS_PROPUESTAS, inicios: { anulacion: null, descuento: null } };
    return { version: fila.id, reglas: validarReglasAnomalias(fila.despues.reglas), inicios: fila.despues.inicios };
}

function presentarConfiguracion(vista, { version, reglas, inicios }) {
    return {
        vista, version, reglas,
        activas: { anulacion: Boolean(inicios.anulacion), descuento: Boolean(inicios.descuento) }
    };
}

async function consultarReglasAnomalias(usuario, datos) {
    return enTransaccion(async () => {
        const { vista, params: [tenantId] } = await destinatarioGestionAnomalias(usuario);
        validarVista(datos, vista, []);
        return presentarConfiguracion(vista, await leerProgramacion(tenantId));
    });
}

// La lectura del avance se hace DESPUÉS del bloqueo, también al cambiar las
// preferencias. Dos procesos no pueden avanzar con el mismo estado anterior.
async function bloquearProgramacion(tenantId) {
    await getQuery('SELECT pg_advisory_xact_lock($1::int, hashtext($2))',
        [ESPACIO_BLOQUEO_PROGRAMACION, tenantId]);
}

async function guardarReglasAnomalias(usuario, datos, { reloj = Date.now } = {}) {
    return enTransaccion(async () => {
        const { vista, params: [tenantId, actorId] } = await destinatarioGestionAnomalias(usuario);
        validarVista(datos, vista, ['reglas', 'activas', 'version']);
        const reglas = validarReglasAnomalias(datos.reglas);
        await bloquearProgramacion(tenantId);
        const anterior = await leerProgramacion(tenantId);
        if (datos.version !== anterior.version) {
            throw errorAviso(409, 'Las reglas cambiaron. Vuelve a consultarlas antes de guardar.');
        }
        const inicios = iniciosReglas(datos.activas, anterior.inicios, Number(reloj()));
        const { lastID: version } = await runQuery(`
            INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, despues)
            VALUES ('reglas_anomalias', 1, 'configuracion_guardada', $1, $2::jsonb) RETURNING id`,
        [actorId, JSON.stringify({ tenantId, reglas, inicios })]);
        return presentarConfiguracion(vista, { version, reglas, inicios });
    });
}

async function procesarHoraPendiente(ahora) {
    const { tenantId } = exigirContextoTenant();
    return enTransaccion(async () => {
        await runQuery("SET LOCAL statement_timeout = '30s'");
        await bloquearProgramacion(tenantId);
        const { version, reglas, inicios } = await leerProgramacion(tenantId);
        if (!inicios.anulacion && !inicios.descuento) return null;
        const avance = await ultimaEntrada(tenantId, 'avance_anomalias');
        const completadas = avance?.despues.completadas ?? {};
        const siguiente = siguienteHoraAnomalias(inicios, completadas, ahora);
        if (!siguiente) return null;

        const { avisos } = await evaluarHora({ ...siguiente, reglas, actorId: null, versionReglas: version });
        for (const origen of siguiente.origenes) completadas[origen] = siguiente.periodo.desde;
        // Incluso sin avisos, la hora queda terminada. Un fallo revierte también
        // las emisiones de esta hora y deja intactas las anteriores.
        await runQuery(`
            INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, despues)
            VALUES ('avance_anomalias', 1, 'hora_completada', NULL, $1::jsonb)`,
        [JSON.stringify({ tenantId, versionReglas: version, completadas })]);
        return { creados: avisos.filter(aviso => aviso.creado).length };
    });
}

module.exports = {
    recalcularAnomalias, consultarReglasAnomalias, guardarReglasAnomalias, procesarHoraPendiente
};
