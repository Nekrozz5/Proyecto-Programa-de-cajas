const { consultarConSesionPlataforma } = require('./identidad-plataforma.repo');
const { nuevoEvento, registrarEvento, registrarRechazoEntrada } = require('./auditoria-plataforma.repo');
const { obtenerContextoTenantActual } = require('../tenancy/tenant-context');
const {
    filtrosNegocios, filtroFicha, filtrosAuditoria, resumenEstados, resumenNegocio, fichaNegocio, resumenEvento
} = require('../domain/plataforma');

// El mensaje de aprovisionamiento puede incluir credenciales o errores del
// controlador. Solo se proyecta la categoría, también para filas históricas.
const CAMPOS_NEGOCIO = `
    tenant_id, nombre, slug, estado, schema_version,
    CASE
        WHEN estado = 'migrando' THEN 'en_curso'
        WHEN ultimo_error_provisionamiento IN (
            'La base operativa no coincide con el registro del tenant.',
            'El tenant requiere una base operativa separada del control plane.'
        ) THEN 'error_configuracion'
        WHEN estado = 'error' OR ultimo_error_provisionamiento IS NOT NULL THEN 'fallida'
        WHEN schema_version > 0 THEN 'completada'
        ELSE 'sin_registro'
    END AS preparacion`;

async function leerNegocios(client, { estado, busqueda, cursor, limite }) {
    // Una sola instantánea. El cursor por slug (único) solo limita la página.
    const { rows: [resultado] } = await client.query(`
        WITH filtrados AS (
            SELECT tenant_id, slug, estado FROM control_tenants
            WHERE ($1::text IS NULL OR estado = $1)
              AND ($2 = '' OR strpos(lower(nombre), lower($2)) > 0
                   OR strpos(lower(slug), lower($2)) > 0 OR tenant_id::text = lower($2))
        ), cantidades AS (
            SELECT estado, count(*) AS cantidad FROM filtrados GROUP BY estado
        ), pagina AS (
            SELECT ${CAMPOS_NEGOCIO} FROM control_tenants
            WHERE tenant_id IN (
                SELECT tenant_id FROM filtrados WHERE $3::text IS NULL OR slug > $3
                ORDER BY slug LIMIT $4
            )
        )
        SELECT (SELECT json_object_agg(estado, cantidad) FROM cantidades) AS cantidades,
               (SELECT json_agg(pagina ORDER BY slug) FROM pagina) AS negocios
    `, [estado, busqueda, cursor, limite + 1]);
    const filas = resultado.negocios ?? [];
    return {
        ...resumenEstados(resultado.cantidades),
        negocios: filas.slice(0, limite).map(resumenNegocio),
        siguiente: filas.length > limite ? filas[limite - 1].slug : null
    };
}

async function leerFicha(client, { tenantId }) {
    const { rows: [fila] } = await client.query(`
        SELECT ${CAMPOS_NEGOCIO}, ultimo_backup_exitoso
        FROM control_tenants WHERE tenant_id = $1
    `, [tenantId]);
    return fila ? fichaNegocio(fila) : null;
}

async function leerAuditoria(client, { desde, hasta, actor, destino, cursor, limite }) {
    // La posición se recupera por ID inmutable para conservar microsegundos y
    // desempatar instantes iguales incluso cuando la propia lectura añade eventos.
    const { rows } = await client.query(`
        SELECT id, instante, actor, operacion, destino, resultado, motivo, correlacion
        FROM plataforma_eventos
        WHERE ($1::date IS NULL OR instante >= ($1::date::timestamp AT TIME ZONE 'America/La_Paz'))
          AND ($2::date IS NULL OR instante < (($2::date + 1)::timestamp AT TIME ZONE 'America/La_Paz'))
          AND ($3::uuid IS NULL OR actor = $3)
          AND ($4::uuid IS NULL OR destino = $4)
          AND ($5::uuid IS NULL OR (instante, id) < (
              SELECT instante, id FROM plataforma_eventos WHERE id = $5
          ))
        ORDER BY instante DESC, id DESC LIMIT $6
    `, [desde, hasta, actor, destino, cursor, limite + 1]);
    return {
        eventos: rows.slice(0, limite).map(resumenEvento),
        siguiente: rows.length > limite ? rows[limite - 1].id : null
    };
}

async function consultar(permiso, datos, validar, leer) {
    try {
        if (obtenerContextoTenantActual()) {
            registrarRechazoEntrada(nuevoEvento(permiso), 'entrada');
            return { ok: false, status: 403, error: 'Solicitud no permitida.' };
        }
        const { headers } = require('next/headers');
        const request = { method: 'POST', headers: await headers() };
        const resultado = await consultarConSesionPlataforma(request, permiso, async (client, actor) => {
            const filtros = validar(datos);
            const data = filtros ? await leer(client, filtros) : null;
            // La sesión registra el acceso del titular. Además se deja constancia
            // de la ficha consultada o del rechazo, sin búsquedas ni mensajes.
            if (filtros?.tenantId || !filtros) {
                const evento = { ...nuevoEvento(permiso), actor: actor.id, destino: filtros?.tenantId ?? null };
                await registrarEvento(client, evento, data ? 'ok' : 'entrada');
            }
            if (!filtros) return { ok: false, status: 400, error: 'Parámetros de consulta no válidos.' };
            if (!data) return { ok: false, status: 404, error: 'Negocio no encontrado.' };
            return { ok: true, status: 200, data };
        }, datos?.csrf);
        return resultado.ok ? resultado.data : resultado;
    } catch {
        registrarRechazoEntrada(nuevoEvento(permiso), 'servicio');
        return { ok: false, status: 503, error: 'Servicio no disponible.' };
    }
}

function listarNegocios(datos) {
    return consultar('negocios.leer', datos, filtrosNegocios, leerNegocios);
}

function obtenerNegocio(datos) {
    return consultar('negocios.leer', datos, filtroFicha, leerFicha);
}

function listarAuditoria(datos) {
    return consultar('auditoria.leer', datos, filtrosAuditoria, leerAuditoria);
}

module.exports = { listarNegocios, obtenerNegocio, listarAuditoria };
