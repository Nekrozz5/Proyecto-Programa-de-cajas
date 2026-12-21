const { allQuery } = require('./db');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { CAMBIOS_USUARIO, validarFiltros, paginar } = require('../domain/auditoria');

const ROLES_AUDITORIA = ['propietario', 'admin', 'developer'];

// Un hecho por fila de origen. Nunca expandir el historial acumulado de
// cajas, las fotos antes/después ni los reingresos derivados de anular.
const HECHOS = `
    WITH hechos (instante, origen, numero, tipo, entidad, entidad_id, actor_id, autorizador_id, motivo) AS (
        SELECT ocurrido_en, 'eventos_auditoria', id, evento, entidad, entidad_id, actor_id, NULL::bigint, motivo
        FROM eventos_auditoria
        WHERE (entidad = 'cajas' AND evento = 'reapertura')
           OR (entidad = 'movimientos' AND evento = 'anulacion')
           OR (entidad = 'usuarios' AND evento = ANY($2::text[]))
        UNION ALL
        -- Anulaciones anteriores a la bitácora con fecha propia comprobable.
        SELECT m.fecha_anulacion, 'movimientos', m.id, 'anulacion', 'movimientos', m.id,
               m.anulado_por, NULL, m.motivo_anulacion
        FROM movimientos m
        WHERE m.estado = 'anulado' AND m.fecha_anulacion IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM eventos_auditoria a WHERE a.entidad = 'movimientos'
                          AND a.entidad_id = m.id AND a.evento = 'anulacion')
        UNION ALL
        -- El reemplazo referencia al original. El reverso apunta al reemplazo.
        SELECT fecha_hora, 'movimientos_insumos', id, 'correccion_compra', 'movimientos_insumos',
               movimiento_origen_id, usuario_id, NULL,
               regexp_replace(motivo, '^Corrección interna de compra #[0-9]+: ', '')
        FROM movimientos_insumos
        WHERE tipo = 'compra' AND movimiento_origen_id IS NOT NULL AND fecha_hora IS NOT NULL
        UNION ALL
        -- movimiento_id es único al consumir y evita publicar la clave de autorización.
        SELECT consumida_en, 'autorizaciones_descuento', movimiento_id, 'descuento_autorizado',
               'movimientos', movimiento_id, operador_id, aprobador_id, motivo
        FROM autorizaciones_descuento
        WHERE tenant_id = $1 AND consumida_en IS NOT NULL
    )`;

// Conservar los seis decimales de PostgreSQL. Un Date de JS perdería
// microsegundos y saltaría filas al continuar la página.
const INSTANTE = `to_char(instante AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function consultarHistorial(usuario, filtros) {
    const { tenantId } = exigirContextoTenant();
    if (usuario.tenantId !== tenantId || !ROLES_AUDITORIA.includes(usuario.rol)) {
        throw Object.assign(new Error('Acceso al historial denegado.'), { status: 403 });
    }
    const { desde, hasta, tipo, usuarioId, limite, cursor } = validarFiltros(filtros);
    const fuentes = [tenantId, CAMBIOS_USUARIO];
    const filas = await allQuery(`${HECHOS}
        SELECT ${INSTANTE} AS instante, origen, numero::text AS "idOrigen", tipo,
               entidad, entidad_id::text AS "entidadId", actor_id::text AS "actorId",
               autorizador_id::text AS "autorizadorId", left(motivo, 201) AS motivo
        FROM hechos h
        WHERE ($3::date IS NULL OR instante >= ($3::date::timestamp AT TIME ZONE 'America/La_Paz'))
          AND ($4::date IS NULL OR instante < (($4::date + 1)::timestamp AT TIME ZONE 'America/La_Paz'))
          AND ($5::text IS NULL OR tipo = $5)
          AND ($6::bigint IS NULL OR actor_id = $6 OR autorizador_id = $6)
          AND ($7::timestamptz IS NULL OR (instante, origen, numero) < ($7, $8::text, $9::bigint))
        ORDER BY h.instante DESC, origen DESC, numero DESC
        LIMIT $10`, [...fuentes, desde, hasta, tipo, usuarioId,
        cursor?.instante, cursor?.origen, cursor?.idOrigen, limite + 1]);

    const pagina = paginar(filas, limite);
    if (!cursor) {
        // Primer hecho conservado en el negocio, independiente del filtro.
        pagina.cobertura = await allQuery(`${HECHOS}
            SELECT origen, tipo, ${INSTANTE} AS "primerEvento"
            FROM (SELECT origen, tipo, min(instante) AS instante FROM hechos GROUP BY origen, tipo) inicio
            ORDER BY origen, tipo`, fuentes);
    }
    return pagina;
}

module.exports = { ROLES_AUDITORIA, consultarHistorial };
