const { randomUUID } = require('node:crypto');
const { obtenerPool, enTransaccionPostgres } = require('../../database/postgres');
const { consultarConSesionPlataforma } = require('./identidad-plataforma.repo');
const { registrarRechazoEntrada } = require('./auditoria-plataforma.repo');
const { obtenerContextoTenantActual } = require('../tenancy/tenant-context');
const { validarSlug, ESPACIOS_SLUG } = require('../tenancy/tenant-registry');
const { camposExactos, identificar, solicitud, mismaSolicitud, progreso } = require('../domain/alta');
const { limitesDePlan } = require('../domain/cupos');
const { fechaLaPaz } = require('../domain/suscripciones');
const suscripciones = require('./suscripciones.repo');
const pruebas = require('./prueba.repo');

const exito = data => ({ ok: true, status: 200, data });
const fallo = (status, error) => ({ ok: false, status, error });
const conflicto = () => fallo(409, 'La solicitud entra en conflicto con una reserva o con el plan. Revisa los datos.');
const servicio = () => fallo(503, 'Servicio de altas no disponible.');
const lectura = ['planes.leer', 'suscripciones.leer'];
const escritura = [...lectura, 'negocios.crear', 'planes.asignar', 'suscripciones.gestionar'];
const baseTemporal = /^pos_f3_[a-f0-9]{20}_\d+$/;

function destinoDeLaboratorio(control, operativa) {
    return baseTemporal.test(control) && baseTemporal.test(operativa) && operativa !== control
        && operativa.slice(0, 27) === control.slice(0, 27);
}

async function laboratorio(client) {
    if (process.env.NODE_ENV === 'production' || !process.env.POSTGRES_TEST_URL
        || !(process.env.NODE_ENV === 'test' || process.env.POS_E2E_BOUND_PORT)) return false;
    const { rows: [destino] } = await client.query(`
        SELECT current_database() AS base, to_regclass('plataforma_altas') IS NOT NULL
            AND to_regclass('plataforma_migraciones') IS NOT NULL AS instalada
    `);
    if (!destino.instalada || !baseTemporal.test(destino.base)) return false;
    const { rows: [{ lista }] } = await client.query(`
        SELECT array_agg(version ORDER BY version) = ARRAY[1,2,3] AS lista FROM plataforma_migraciones
    `);
    return lista === true;
}

async function opciones(client) {
    const { rows } = await client.query(`
        SELECT codigo, version FROM plataforma_planes WHERE efectiva_desde <= statement_timestamp()
        ORDER BY codigo, version DESC
    `);
    return exito({ planes: rows.map(p => ({ ...p, cupos: limitesDePlan(p.codigo) })), prueba: await pruebas.instalada(client) });
}

// Solo controla la navegación tras validar la sesión. Cada acción vuelve a
// comprobar los permisos y el laboratorio en su propia transacción.
async function disponible() {
    return laboratorio(obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 }));
}

async function buscar(client, operacionId) {
    const { rows } = await client.query(`
        SELECT a.*, t.estado, to_char(a.inicio, 'YYYY-MM-DD') AS desde, to_char(a.vencimiento, 'YYYY-MM-DD') AS hasta
        FROM plataforma_altas a JOIN control_tenants t USING (tenant_id) WHERE a.operacion_id = $1
    `, [operacionId]);
    return rows[0];
}

function estadoAlta(fila) {
    const datos = progreso(fila);
    // Una activación histórica no implica que el negocio siga habilitado.
    if (fila.etapa === 'activada') datos.activo = fila.estado === 'activo';
    return datos;
}

async function reservar(client, actor, datos, confirmar) {
    const { operacionId, nombre, slug, base, codigo, version, diasPrueba, cupos } = datos;
    if (confirmar) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['registro:' + operacionId]);
    const previa = await buscar(client, operacionId);
    if (previa) return mismaSolicitud(previa, datos) ? exito(estadoAlta(previa)) : conflicto();
    const conPruebas = await pruebas.instalada(client);
    if (diasPrueba && !conPruebas) return fallo(503, 'Prueba gratuita no disponible.');
    if (conPruebas && (await client.query('SELECT FROM plataforma_pruebas WHERE operacion_id = $1', [operacionId])).rowCount) {
        return conflicto();
    }
    const { rowCount } = await client.query(`
        SELECT FROM plataforma_planes WHERE codigo = $1 AND version = $2 AND efectiva_desde <= statement_timestamp()
          AND NOT EXISTS (SELECT FROM control_tenants
            WHERE lower(btrim(slug, $5)) = $3 OR left(lower(btrim(database_name, $5)), 63) = $4)
          AND NOT EXISTS (SELECT FROM plataforma_asignaciones WHERE operacion_id = $6)
          AND NOT EXISTS (SELECT FROM plataforma_suscripciones WHERE operacion_id = $6)
    `, [codigo, version, slug, base, ESPACIOS_SLUG, operacionId]);
    if (!rowCount) return conflicto();
    if (!confirmar) return exito({
        operacionId, nombre, slug, codigo, version, cupos, modalidad: diasPrueba ? 'prueba' : 'pago',
        duracionDias: diasPrueba, etapa: 'revision', inicio: null, vencimiento: null
    });

    // La sesión central confirma registro, solicitud y auditoría juntos.
    // No pasar por crearTenant, cuya semántica histórica publica en activo.
    const tenantId = randomUUID();
    const insertada = await client.query(`
        INSERT INTO control_tenants (tenant_id, nombre, slug, database_name, plan, estado)
        VALUES ($1,$2,$3,$4,$5,'suspendido') ON CONFLICT DO NOTHING
    `, [tenantId, nombre, slug, base, codigo]);
    if (!insertada.rowCount) return conflicto();
    await client.query(`
        INSERT INTO plataforma_altas
            (operacion_id, tenant_id, actor, nombre, slug, codigo, version, usuarios, terminales, dias_prueba)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, [operacionId, tenantId, actor, nombre, slug, codigo, version, cupos.usuarios, cupos.terminales, diasPrueba]);
    return exito(estadoAlta(await buscar(client, operacionId)));
}

async function consultar(client, { operacionId, tenantId }, reanudar) {
    if (tenantId) {
        const { rows: [fila] } = await client.query('SELECT operacion_id FROM plataforma_altas WHERE tenant_id = $1', [tenantId]);
        if (!fila) return fallo(404, 'Alta no encontrada.');
        operacionId = fila.operacion_id;
    }
    if (reanudar) {
        // Una segunda confirmación nunca duplica la cola ni reinicia el avance.
        await client.query(`
            UPDATE plataforma_altas SET error = NULL, actualizada_en = clock_timestamp()
            WHERE operacion_id = $1 AND error IS NOT NULL
        `, [operacionId]);
    }
    const alta = await buscar(client, operacionId);
    return alta ? exito(estadoAlta(alta)) : fallo(404, 'Alta no encontrada.');
}

function validar(accion, datos) {
    if (accion === 'opciones') return camposExactos(datos, ['csrf']) ? {} : null;
    if (accion === 'consultar' && camposExactos(datos, ['tenantId', 'csrf'])) {
        const id = identificar({ operacionId: datos.tenantId, csrf: datos.csrf });
        return id && { tenantId: id.operacionId };
    }
    if (accion === 'consultar' || accion === 'reanudar') return identificar(datos);
    if (typeof datos?.slug !== 'string') return null;
    let slug;
    try { slug = validarSlug(datos.slug); } catch { return null; }
    return solicitud(datos, slug);
}

async function ejecutar(accion, datos) {
    const evento = { operacion: 'altas.' + accion, correlacion: randomUUID() };
    try {
        if (obtenerContextoTenantActual()) {
            registrarRechazoEntrada(evento, 'entrada');
            return fallo(403, 'Solicitud no permitida.');
        }
        const { headers } = require('next/headers');
        const request = { method: 'POST', headers: await headers() };
        const sesion = await consultarConSesionPlataforma(request, 'negocios.leer', async (client, actor) => {
            const permisos = accion === 'confirmar' || accion === 'reanudar' ? escritura : lectura;
            const { rowCount } = await client.query(`
                SELECT FROM plataforma_identidad WHERE id = $1 AND permisos @> $2::text[]
            `, [actor.id, permisos]);
            const entrada = validar(accion, datos);
            let resultado;
            if (!rowCount) resultado = fallo(403, 'Permiso de plataforma insuficiente.');
            else if (!entrada) resultado = fallo(400, 'Datos de alta no válidos.');
            else if (!await laboratorio(client)) resultado = servicio();
            else if (accion === 'opciones') resultado = await opciones(client);
            else if (accion === 'consultar' || accion === 'reanudar') {
                resultado = await consultar(client, entrada, accion === 'reanudar');
            } else resultado = await reservar(client, actor.id, entrada, accion === 'confirmar');
            const motivos = { 200: 'ok', 400: 'entrada', 403: 'permiso', 404: 'ausente', 409: 'conflicto', 503: 'servicio' };
            await client.query(`
                INSERT INTO plataforma_eventos (id, actor, operacion, destino, resultado, motivo, correlacion)
                VALUES ($1,$2,$3,$4,$5,$6,$7)
            `, [randomUUID(), actor.id, evento.operacion, resultado.data?.tenantId ?? entrada?.tenantId ?? null,
                resultado.ok ? 'aceptado' : 'rechazado', motivos[resultado.status],
                resultado.data?.operacionId ?? entrada?.operacionId ?? evento.correlacion]);
            return resultado;
        }, datos?.csrf);
        if (sesion.ok) return sesion.data;
        registrarRechazoEntrada(evento, sesion.status === 503 ? 'servicio' : 'entrada');
        return sesion;
    } catch {
        registrarRechazoEntrada(evento, 'servicio');
        return servicio();
    }
}

async function conAltaParaAsistente(slug, ejecutar) {
    if (process.env.NODE_ENV === 'production' || !process.env.POSTGRES_TEST_URL
        || !(process.env.NODE_ENV === 'test' || process.env.POS_E2E_BOUND_PORT)) return null;
    const url = new URL(process.env.CONTROL_DATABASE_URL);
    return enTransaccionPostgres(obtenerPool(url.href, { max: 5 }), async client => {
        if (!await laboratorio(client)) return null;
        const { rows: [alta] } = await client.query(`
            SELECT a.tenant_id, a.operacion_id, a.slug, a.nombre, a.base_fisica, a.etapa,
                a.usuarios, a.terminales, p.codigo, p.version, p.revision,
                to_char(a.inicio, 'YYYY-MM-DD') AS inicio, to_char(a.vencimiento, 'YYYY-MM-DD') AS vencimiento,
                current_database() AS base_control
            FROM plataforma_altas a JOIN control_tenants t USING (tenant_id)
            JOIN plataforma_asignaciones p USING (tenant_id, codigo, version, operacion_id)
            JOIN plataforma_planes v USING (codigo, version)
            WHERE a.slug = $1 AND a.error IS NULL AND t.slug = a.slug AND t.schema_version >= 28
              AND t.database_secret_ref IS NULL
              AND ((a.etapa = 'incorporacion' AND t.estado = 'suspendido'
                    AND t.database_name = 'negocio_' || replace(a.slug, '-', '_'))
                   OR (a.etapa = 'activada' AND t.estado = 'activo' AND t.database_name = a.base_fisica))
              AND p.revision = 1 AND v.efectiva_desde <= statement_timestamp()
              AND (a.etapa = 'activada' OR NOT EXISTS (SELECT FROM plataforma_asignaciones ultima
                   WHERE ultima.tenant_id = a.tenant_id AND ultima.revision > p.revision))
            FOR UPDATE OF a, t
        `, [slug]);
        if (!alta) return null;
        if (!destinoDeLaboratorio(alta.base_control, alta.base_fisica)
            || url.pathname !== '/' + alta.base_control) throw new Error('Destino de incorporación incompatible.');
        const limites = limitesDePlan(alta.codigo);
        if (alta.usuarios !== limites.usuarios || alta.terminales !== limites.terminales) {
            throw new Error('Cupos de incorporación incompatibles.');
        }
        const destino = new URL(url);
        destino.pathname = '/' + alta.base_fisica;
        return ejecutar(client, { tenantId: alta.tenant_id, tenant: alta, pool: obtenerPool(destino.href) });
    });
}

// Contrato interno para 17.04. El llamador ya validó la incorporación y puso
// activo dentro de SU transacción. Sin vigencia el control rechaza el COMMIT.
// Ninguna acción web de alta ni el procesador de recursos llama a esta función.
async function iniciarVigenciaAlta(client, tenantId) {
    if (client.getTransactionStatus() !== 'T' || !await laboratorio(client)) throw new Error('Se requiere la activación transaccional.');
    const { rows: [alta] } = await client.query(`
        SELECT a.operacion_id, a.etapa, a.dias_prueba, a.base_fisica, current_database() AS base_control
        FROM plataforma_altas a
        JOIN control_tenants t USING (tenant_id)
        JOIN plataforma_asignaciones p USING (tenant_id, codigo, version)
        WHERE a.tenant_id = $1 AND t.estado = 'activo' AND p.revision = 1 AND p.operacion_id = a.operacion_id
          AND a.error IS NULL AND t.slug = a.slug AND t.database_secret_ref IS NULL AND t.schema_version >= 28
          AND ((a.etapa = 'incorporacion' AND t.database_name = 'negocio_' || replace(a.slug, '-', '_'))
            OR (a.etapa = 'activada' AND t.database_name = a.base_fisica))
        FOR UPDATE OF t, a
    `, [tenantId]);
    if (!alta || !destinoDeLaboratorio(alta.base_control, alta.base_fisica)) throw new Error('Incorporación pendiente.');
    if (alta.etapa === 'incorporacion') {
        const cambio = alta.dias_prueba ? { tipo: 'conceder_prueba', duracionDias: alta.dias_prueba }
            : { tipo: 'alta', revisionEsperada: 0, efectivaDesde: fechaLaPaz(Date.now()) };
        const respuesta = await suscripciones.registrar(client, { ...cambio, tenantId, operacionId: alta.operacion_id });
        if (!respuesta.ok) throw new Error('No se pudo iniciar la vigencia.');
        const { inicio, fin, efectivaDesde, venceEl } = respuesta.data;
        await client.query(`
            UPDATE plataforma_altas SET etapa = 'activada', inicio = $2, vencimiento = $3, actualizada_en = clock_timestamp()
            WHERE tenant_id = $1
        `, [tenantId, inicio ?? efectivaDesde, fin ?? venceEl]);
        // El doble usa un nombre físico aleatorio. El control de cupos compara
        // current_database() con el registro antes de autorizar una plaza.
        await client.query(`UPDATE control_tenants SET database_name = $2,
            base_oid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = $2::text)
            WHERE tenant_id = $1`, [tenantId, alta.base_fisica]);
        await client.query(`
            INSERT INTO plataforma_eventos (id, destino, operacion, resultado, motivo, correlacion)
            VALUES (gen_random_uuid(), $1, 'altas.vigencia', 'aceptado', 'ok', $2)
        `, [tenantId, alta.operacion_id]);
    }
    return progreso(await buscar(client, alta.operacion_id));
}

module.exports = {
    disponible,
    opcionesAlta: datos => ejecutar('opciones', datos),
    revisarAlta: datos => ejecutar('revisar', datos),
    confirmarAlta: datos => ejecutar('confirmar', datos),
    consultarAlta: datos => ejecutar('consultar', datos),
    reanudarAlta: datos => ejecutar('reanudar', datos),
    iniciarVigenciaAlta,
    conAltaParaAsistente
};
