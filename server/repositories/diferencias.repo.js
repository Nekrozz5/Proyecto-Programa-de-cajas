const { allQuery } = require('./db');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { validarFiltrosDiferencias, resumirDiferencias } = require('../domain/diferencias');

const ROLES_DIFERENCIAS = ['propietario', 'admin', 'developer'];

async function consultarDiferencias(usuario, entrada) {
    const { tenantId } = exigirContextoTenant();
    if (usuario.tenantId !== tenantId || !ROLES_DIFERENCIAS.includes(usuario.rol)) {
        throw Object.assign(new Error('Acceso a diferencias de caja denegado.'), { status: 403 });
    }
    const filtros = validarFiltrosDiferencias(entrada);
    // Cada reapertura conserva el último arqueo en antes. La cabecera solo
    // participa mientras está cerrada. Ambos conjuntos son disjuntos.
    const filas = await allQuery(`
        WITH turnos AS (
            SELECT c.* FROM cajas c
            WHERE ($1::bigint IS NULL OR c.usuario_id = $1)
              AND ($2::bigint IS NULL OR c.caja_fisica_id = $2)
        ), eventos AS (
            SELECT e.*
            FROM eventos_auditoria e JOIN turnos t ON t.id = e.entidad_id
            WHERE e.entidad = 'cajas' AND e.evento IN ('cierre', 'reapertura')
        ), cierres AS (
            SELECT id AS turno_id, COALESCE(veces_reabierta, 0) AS version,
                   to_jsonb(t) AS arqueo, true AS vigente, NULL::bigint AS reapertura_posterior
            FROM turnos t WHERE estado = 'cerrada'
            UNION ALL
            SELECT entidad_id, COALESCE((antes->>'veces_reabierta')::int, 0),
                   antes, false, id
            FROM eventos WHERE evento = 'reapertura'
        )
        SELECT c.turno_id::text AS "turnoId", c.version, c.vigente,
               t.usuario_id::text AS "operadorId", u.nombre AS "operadorNombre",
               t.caja_fisica_id::text AS "cajaFisicaId", cf.nombre AS "cajaFisicaNombre",
               to_char((c.arqueo->>'fecha_cierre')::timestamptz AT TIME ZONE 'America/La_Paz',
                       'YYYY-MM-DD HH24:MI:SS.US') AS "fechaCierre",
               cierre.id::text AS "eventoCierreId", cierre.actor_id::text AS "cerradoPorId",
               uc.nombre AS "cerradoPorNombre",
               anterior.id::text AS "eventoReaperturaAnteriorId", anterior.actor_id::text AS "reabiertoPorId",
               ua.nombre AS "reabiertoPorNombre",
               posterior.id::text AS "eventoReaperturaPosteriorId", posterior.actor_id::text AS "sustituidoPorId",
               up.nombre AS "sustituidoPorNombre",
               CASE WHEN c.arqueo->>'efectivo_real' IS NOT NULL THEN c.arqueo->>'diferencia_efectivo' END AS "diferenciaEfectivo",
               CASE WHEN c.arqueo->>'qr_real' IS NOT NULL THEN c.arqueo->>'diferencia_qr' END AS "diferenciaQr"
        FROM cierres c JOIN turnos t ON t.id = c.turno_id
        JOIN usuarios u ON u.id = t.usuario_id
        LEFT JOIN cajas_fisicas cf ON cf.id = t.caja_fisica_id
        LEFT JOIN eventos cierre ON cierre.entidad_id = c.turno_id AND cierre.evento = 'cierre'
            AND COALESCE((cierre.despues->>'veces_reabierta')::int, 0) = c.version
        LEFT JOIN eventos anterior ON anterior.entidad_id = c.turno_id AND anterior.evento = 'reapertura'
            AND (anterior.despues->>'veces_reabierta')::int = c.version
        LEFT JOIN eventos posterior ON posterior.id = c.reapertura_posterior
        LEFT JOIN usuarios uc ON uc.id = cierre.actor_id
        LEFT JOIN usuarios ua ON ua.id = anterior.actor_id
        LEFT JOIN usuarios up ON up.id = posterior.actor_id
        WHERE c.arqueo->>'fecha_cierre' IS NOT NULL
          AND ($3::date IS NULL OR (c.arqueo->>'fecha_cierre')::timestamptz >= ($3::date::timestamp AT TIME ZONE 'America/La_Paz'))
          AND ($4::date IS NULL OR (c.arqueo->>'fecha_cierre')::timestamptz < (($4::date + 1)::timestamp AT TIME ZONE 'America/La_Paz'))
        ORDER BY (c.arqueo->>'fecha_cierre')::timestamptz DESC, c.turno_id DESC, c.version DESC
    `, [filtros.operadorId, filtros.cajaFisicaId, filtros.desde, filtros.hasta]);
    return resumirDiferencias(filas, filtros);
}

module.exports = { ROLES_DIFERENCIAS, consultarDiferencias };
