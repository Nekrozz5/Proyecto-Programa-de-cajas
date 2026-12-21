const { randomUUID } = require('node:crypto');
const { obtenerPool, enTransaccionPostgres } = require('../../database/postgres');
const { ejecutarConSesionAction } = require('../lib/sesion');
const { obtenerContextoTenantActual } = require('../tenancy/tenant-context');
const { consultarConSesionPlataforma } = require('./identidad-plataforma.repo');
const { registrarRechazoEntrada } = require('./auditoria-plataforma.repo');
const { esConsulta, permisosPanel, validarSolicitud, permiteCambio } = require('../domain/soporte');

const ERRORES = {
    400: 'Revisa los campos y sus límites. No incluyas credenciales ni adjuntos.',
    401: 'Inicia sesión nuevamente.',
    403: 'Solicitud no permitida.',
    404: 'Caso no disponible.',
    409: 'La operación ya se usó con otros datos o el estado del caso cambió.',
    429: 'Demasiadas solicitudes. Espera un minuto.',
    503: 'Soporte no disponible.'
};

function fallo(status) {
    return { ok: false, status, error: ERRORES[status] };
}

function exito(data) {
    return { ok: true, status: 200, data };
}

// Los únicos valores interpolados son fragmentos fijos del servidor.
const VIGENTE = "(c.cerrado_en IS NULL OR c.cerrado_en > statement_timestamp() - interval '180 days')";
const CAMPOS = 'c.id, c.numero, c.asunto, c.estado, c.creado_en, c.actualizado_en';

function ficha(caso, panel) {
    return {
        casoId: caso.id, numero: caso.numero, asunto: caso.asunto, estado: caso.estado,
        creadoEn: caso.creado_en.toISOString(), actualizadoEn: caso.actualizado_en.toISOString(),
        ...(panel ? {
            tenantId: caso.tenant_id, negocio: caso.slug, solicitante: caso.solicitante,
            responsable: caso.responsable
        } : {})
    };
}

function pagina(filas, limite, proyectar) {
    return {
        elementos: filas.slice(0, limite).map(proyectar),
        siguiente: filas.length > limite ? filas[limite - 1].id : null
    };
}

async function listar(client, actor, { cursor, limite }) {
    const { rows } = await client.query(`
        SELECT ${CAMPOS} ${actor.panel ? ', c.tenant_id, t.slug, c.solicitante, c.responsable' : ''}
        FROM soporte_casos c JOIN control_tenants t USING (tenant_id)
        WHERE ${VIGENTE} AND ($5 OR (c.tenant_id = $1 AND c.solicitante = $2))
          AND ($3::uuid IS NULL OR c.numero < (
              SELECT numero FROM soporte_casos c WHERE id = $3 AND ${VIGENTE}
              AND ($5 OR (tenant_id = $1 AND solicitante = $2))
          ))
        ORDER BY c.numero DESC LIMIT $4
    `, [actor.tenantId, actor.solicitante, cursor, limite + 1, actor.panel]);
    if (cursor && !rows.length) return fallo(404);
    return exito(pagina(rows, limite, caso => ficha(caso, actor.panel)));
}

async function buscarCaso(client, actor, entrada, lectura) {
    const { rows } = await client.query(`
        SELECT ${CAMPOS}, c.tenant_id, c.solicitante, c.responsable, t.slug
        FROM soporte_casos c JOIN control_tenants t USING (tenant_id)
        WHERE c.tenant_id = $1 AND c.id = $2 AND ($4 OR c.solicitante = $3)
          AND ${VIGENTE}
        FOR ${lectura ? 'SHARE' : 'UPDATE'} OF c
    `, [actor.tenantId, entrada.casoId, actor.solicitante, actor.panel]);
    return rows[0];
}

// La vista pública tiene sus propios totales y cursores. La posición global
// nunca se serializa. Una nota no actualiza la fecha pública del expediente.
async function historial(client, actor, caso, { cursor, limite }, interno) {
    const { rows } = await client.query(`
        SELECT id, tipo, texto, instante, titular IS NOT NULL AS equipo,
               (SELECT count(*)::int FROM soporte_historial
                WHERE caso_id = $1 AND interno = $2) AS total
        FROM soporte_historial
        WHERE caso_id = $1 AND interno = $2 AND ($3::uuid IS NULL OR orden > (
            SELECT orden FROM soporte_historial WHERE caso_id = $1 AND interno = $2 AND id = $3
        ))
        ORDER BY orden LIMIT $4
    `, [caso.id, interno, cursor, limite + 1]);
    if (cursor && !rows.length) return fallo(404);
    return exito({
        caso: ficha(caso, actor.panel), total: rows[0]?.total ?? 0,
        ...pagina(rows, limite, fila => ({
            id: fila.id, tipo: fila.tipo, texto: fila.texto, instante: fila.instante.toISOString(),
            autor: fila.equipo ? 'soporte' : 'solicitante'
        }))
    });
}

// La fila del contador también serializa dos envíos del mismo actor antes de
// buscar la clave de reintento. El índice único protege entre procesos.
async function admitir(client, actor, lectura) {
    const quien = actor.panel ? actor.titular : actor.tenantId + '/' + actor.solicitante;
    const { rows } = await client.query(`
        INSERT INTO soporte_limites AS l (clave, inicio, cantidad) VALUES ($1, clock_timestamp(), 1)
        ON CONFLICT (clave) DO UPDATE SET
            inicio = CASE WHEN l.inicio <= excluded.inicio - interval '1 minute'
                          THEN excluded.inicio ELSE l.inicio END,
            cantidad = CASE WHEN l.inicio <= excluded.inicio - interval '1 minute'
                            THEN 1 ELSE least(l.cantidad + 1, $2 + 1) END
        RETURNING cantidad <= $2 AS permitido
    `, [quien + (lectura ? '/leer' : '/escribir'), lectura ? 60 : 12]);
    return rows[0].permitido;
}

async function reintento(client, actor, tipo, entrada) {
    const { rows: [previa] } = await client.query(`
        SELECT c.id, c.numero, c.tenant_id, ${VIGENTE} AS vigente,
               h.tipo = $2 AND h.texto IS NOT DISTINCT FROM $3
               AND CASE WHEN $2 = 'crear' THEN c.asunto = $4 ELSE c.id = $5 END AS coincide
        FROM soporte_historial h JOIN soporte_casos c ON c.id = h.caso_id
        WHERE h.operacion_id = $1 AND ${actor.panel ? 'h.titular = $6' :
            'h.titular IS NULL AND h.solicitante = $6 AND h.tenant_id = $7'}
    `, [entrada.operacionId, tipo, entrada.texto ?? null, entrada.asunto ?? null, entrada.casoId ?? null,
        ...(actor.panel ? [actor.titular] : [actor.solicitante, actor.tenantId])]);
    if (!previa) return null;
    if (!previa.vigente || previa.tenant_id !== actor.tenantId) return fallo(404);
    if (!previa.coincide) return fallo(409);
    return exito({ casoId: previa.id, numero: previa.numero, repetida: true });
}

async function escribir(client, actor, tipo, entrada, caso) {
    if (tipo === 'crear') {
        const { rows } = await client.query(`
            INSERT INTO soporte_casos (id, tenant_id, solicitante, asunto)
            VALUES ($1, $2, $3, $4) RETURNING id, numero, solicitante
        `, [randomUUID(), actor.tenantId, actor.solicitante, entrada.asunto]);
        caso = rows[0];
    } else if (!permiteCambio(caso, tipo)) {
        return fallo(409);
    } else if (tipo === 'asignar') {
        await client.query('UPDATE soporte_casos SET responsable = $2 WHERE id = $1', [caso.id, actor.titular]);
    } else if (tipo !== 'nota') {
        await client.query(`
            UPDATE soporte_casos SET actualizado_en = statement_timestamp(),
                estado = CASE WHEN $2 = 'cerrar' THEN 'cerrado' ELSE 'abierto' END,
                cerrado_en = CASE WHEN $2 = 'cerrar' THEN statement_timestamp() END
            WHERE id = $1
        `, [caso.id, tipo]);
    }
    await client.query(`
        INSERT INTO soporte_historial
            (id, tenant_id, caso_id, solicitante, titular, operacion_id, tipo, texto)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [randomUUID(), actor.tenantId, caso.id, caso.solicitante, actor.titular, entrada.operacionId,
        tipo, entrada.texto ?? null]);
    return exito({ casoId: caso.id, numero: caso.numero, repetida: false });
}

async function operar(client, actor, tipo, datos) {
    const lectura = esConsulta(tipo);
    if (actor.panel) {
        const { rowCount } = await client.query(`
            SELECT 1 FROM plataforma_identidad
            WHERE id = $1 AND titular AND estado = 'activa' AND permisos @> $2::text[]
        `, [actor.titular, permisosPanel(tipo)]);
        if (!rowCount) return fallo(403);
    }
    if (!await admitir(client, actor, lectura)) return fallo(429);
    const entrada = validarSolicitud(tipo, datos, actor.panel);
    if (!entrada) return fallo(400);
    if (tipo === 'listar') return listar(client, actor, entrada);
    if (actor.panel) actor.tenantId = entrada.tenantId;
    const caso = tipo === 'crear' ? null : await buscarCaso(client, actor, entrada, lectura);
    if (!caso && tipo !== 'crear') return fallo(404);
    actor.casoId = caso?.id;
    if (lectura) return historial(client, actor, caso, entrada, tipo === 'internos');
    const previa = await reintento(client, actor, tipo, entrada);
    return previa ?? escribir(client, actor, tipo, entrada, caso);
}

async function decidir(client, actor, tipo, datos, operacion) {
    const resultado = await operar(client, actor, tipo, datos);
    const motivo = resultado.ok ? (resultado.data.repetida ? 'reintento' : 'ok') : String(resultado.status);
    // Las operaciones de soporte tienen su propio vocabulario. La correlación
    // enlaza el caso autorizado sin copiar textos, cookies ni claves de envío.
    await client.query(`
        INSERT INTO plataforma_eventos (id, actor, operacion, destino, resultado, motivo, correlacion)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [randomUUID(), actor.titular, operacion, actor.tenantId,
        resultado.ok ? 'aceptado' : 'rechazado', motivo, actor.casoId ?? resultado.data?.casoId ?? randomUUID()]);
    return resultado;
}

async function local(tipo, datos) {
    const operacion = 'soporte.local.' + tipo;
    try {
        return await ejecutarConSesionAction(['propietario'], usuario => {
            const actor = { panel: false, titular: null, tenantId: usuario.tenantId, solicitante: usuario.id };
            const pool = obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });
            return enTransaccionPostgres(pool, client => decidir(client, actor, tipo, datos, operacion));
        });
    } catch (error) {
        const status = [400, 401, 403, 404].includes(error?.status) ? error.status : 503;
        registrarRechazoEntrada({ operacion, correlacion: randomUUID() }, status === 503 ? 'servicio' : 'entrada');
        return fallo(status);
    }
}

async function panel(tipo, datos) {
    const operacion = 'soporte.panel.' + tipo;
    const evento = { operacion, correlacion: randomUUID() };
    try {
        if (obtenerContextoTenantActual()) {
            registrarRechazoEntrada(evento, 'entrada');
            return fallo(403);
        }
        const { headers } = require('next/headers');
        const request = { method: 'POST', headers: await headers() };
        const resultado = await consultarConSesionPlataforma(request, 'negocios.leer', (client, cuenta) =>
            decidir(client, { panel: true, titular: cuenta.id, solicitante: null, tenantId: null },
                tipo, datos, operacion), datos?.csrf);
        if (resultado.ok) return resultado.data;
        registrarRechazoEntrada(evento, resultado.status === 503 ? 'servicio' : 'entrada');
        return resultado;
    } catch {
        registrarRechazoEntrada(evento, 'servicio');
        return fallo(503);
    }
}

module.exports = { local, panel };
