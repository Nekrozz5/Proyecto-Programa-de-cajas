const reglas = require('../domain/suscripciones');
const { situacionPrueba } = require('../domain/prueba');
const pruebas = require('./prueba.repo');
const { obtenerPool } = require('../../database/postgres');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { accesoComparacion } = require('../domain/planes');

const exito = data => ({ ok: true, status: 200, data });
const ausente = () => ({ ok: false, status: 404, error: 'Negocio no encontrado.' });
const conflicto = () => ({
    ok: false, status: 409, error: 'Cambio incompatible con la fecha o el historial. Vuelve a consultar la suscripción.'
});
const fechaActual = () => reglas.fechaLaPaz(Date.now());

// Proyectar DATE como texto evita la conversión de pg a la zona del proceso.
const columnas = `
    s.revision, s.tipo, s.operacion_id AS "operacionId", s.dia_ancla AS "diaAncla",
    to_char(s.efectiva_desde, 'YYYY-MM-DD') AS "efectivaDesde",
    to_char(s.vence_el, 'YYYY-MM-DD') AS "venceEl", s.registrada_en AS "registradaEn"`;

function detalle(fila) {
    return { ...fila, registradaEn: fila.registradaEn.toISOString() };
}

// Una instantánea para todos los totales. El índice de fechas ubica el
// último corte aplicable y la clave primaria da las revisiones siguientes.
async function leer(client, hoy, tenantId, { anteriores = 0, soloEstado = false, local = false } = {}) {
    const conPruebas = await pruebas.instalada(client);
    const revisionPlan = conPruebas && anteriores
        ? '(SELECT max(revision) FROM plataforma_asignaciones WHERE tenant_id = t.tenant_id)' : 'NULL';
    const nivel = local ? `(SELECT p.comparacion FROM plataforma_asignaciones a
        JOIN plataforma_planes p USING (codigo, version)
        WHERE a.tenant_id = t.tenant_id ORDER BY a.revision DESC LIMIT 1)` : 'NULL';
    const { rows } = await client.query(`
        SELECT t.tenant_id AS "tenantId", t.slug, t.estado AS "estadoTecnico", ${nivel} AS nivel, ${columnas},
            ${revisionPlan} AS "revisionPlan", ${conPruebas ? pruebas.columnas : 'NULL AS prueba'}
        FROM control_tenants t
        ${conPruebas ? pruebas.uniones : ''}
        LEFT JOIN plataforma_suscripciones s ON s.tenant_id = t.tenant_id
            AND s.revision >= COALESCE((
                SELECT e.revision FROM plataforma_suscripciones e
                WHERE e.tenant_id = t.tenant_id AND e.efectiva_desde <= $1::date
                ORDER BY e.efectiva_desde DESC, e.revision DESC LIMIT 1
            ), 1) - $3::integer
        WHERE ($2::uuid IS NULL OR t.tenant_id = $2)
        ORDER BY t.tenant_id, s.revision
        LIMIT $4
    `, [hoy, tenantId, anteriores, soloEstado ? 1 : null]);
    const negocios = new Map();
    for (const { tenantId: id, slug, estadoTecnico, nivel, prueba, revisionPlan, ...fila } of rows) {
        if (!negocios.has(id)) negocios.set(id, { tenantId: id, slug, estadoTecnico, nivel, prueba, revisionPlan, eventos: [] });
        if (fila.revision) negocios.get(id).eventos.push(fila);
    }
    return { negocios, conPruebas };
}

async function permiteOperacion(client, tenantId) {
    const hoy = fechaActual();
    // Basta la última revisión efectiva o, si aún no empezó, la primera futura.
    const negocio = (await leer(client, hoy, tenantId, { soloEstado: true })).negocios.get(tenantId);
    if (!negocio) throw new Error('No se pudo verificar el negocio.');
    return reglas.permiteAperturaYComparacion(reglas.vigencia(negocio.eventos, hoy, negocio.prueba).estado);
}

async function consultar(client, { tenantId }, permisos) {
    const hoy = fechaActual();
    const { negocios, conPruebas } = await leer(client, hoy, tenantId, { anteriores: 9 });
    const negocio = negocios.get(tenantId);
    if (!negocio) return ausente();
    const { prueba, revisionPlan, eventos, estadoTecnico } = negocio;
    const actual = reglas.vigencia(eventos, hoy, prueba);
    return exito({
        tenantId, hoy, estadoTecnico, ...actual,
        ...(conPruebas && {
            prueba: prueba && { ...prueba, ...situacionPrueba(prueba, hoy) },
            elegiblePrueba: estadoTecnico === 'activo' && !prueba && !eventos.length,
            revisionPlan, convertible: estadoTecnico === 'activo' && actual.estado === 'prueba' && !!revisionPlan
        }),
        puedeGestionar: permisos.includes('suscripciones.gestionar'),
        historial: negocio.eventos.slice(-10).reverse().map(detalle)
    });
}

async function resumen(client) {
    const hoy = fechaActual();
    const { negocios, conPruebas } = await leer(client, hoy, null);
    const totales = { sin_registro: 0, programada: 0, vigente: 0, gracia: 0, vencida: 0, cancelada: 0 };
    if (conPruebas) totales.prueba = 0;
    const proximos = [];
    const listado = [];
    for (const { tenantId, slug, estadoTecnico, eventos, prueba } of negocios.values()) {
        const { estado, proximoVencimiento, programado } = reglas.vigencia(eventos, hoy, prueba);
        listado.push({ tenantId, slug, estadoTecnico, estado, proximoVencimiento, programado });
        totales[estado]++;
        if (proximoVencimiento) proximos.push({ tenantId, venceEl: proximoVencimiento });
    }
    proximos.sort((a, b) => a.venceEl.localeCompare(b.venceEl) || a.tenantId.localeCompare(b.tenantId));
    listado.sort((a, b) => a.slug.localeCompare(b.slug));
    return exito({ hoy, total: negocios.size, totales, proximos: proximos.slice(0, 10), listado });
}

// Señal de presentación. Las acciones centrales siguen autorizando cada solicitud.
async function laboratorioDisponible() {
    if (process.env.NODE_ENV === 'production' || !process.env.POSTGRES_TEST_URL ||
        !(process.env.NODE_ENV === 'test' || process.env.POS_E2E_BOUND_PORT)) return false;
    const pool = obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });
    const { rows: [base] } = await pool.query(`
        SELECT current_database() AS nombre, to_regclass('plataforma_migraciones') IS NOT NULL AS instalada
    `);
    if (!/^pos_f3_[a-f0-9]{20}_\d+$/.test(base.nombre) || !base.instalada) return false;
    const { rows } = await pool.query('SELECT version FROM plataforma_migraciones ORDER BY version');
    return rows.length === 3 && rows.every(({ version }, i) => version === i + 1);
}

// Proyección local sin historial central, precios, identificadores ni permisos de gestión.
async function vigenciaLocal() {
    const { tenantId } = exigirContextoTenant();
    try {
        if (!await laboratorioDisponible()) return null;
        const hoy = fechaActual();
        const pool = obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });
        const negocio = (await leer(pool, hoy, tenantId, { local: true })).negocios.get(tenantId);
        if (negocio?.estadoTecnico !== 'activo') throw new Error();
        const { estado, venceEl, finGracia, programado, proximaFecha } = reglas.vigencia(negocio.eventos, hoy, negocio.prueba);
        const apertura = reglas.permiteAperturaYComparacion(estado);
        const { consultar, filtrar } = accesoComparacion(apertura ? negocio.nivel ?? undefined : 'ninguna', true);
        return { hoy, estado, venceEl, finGracia, programado, proximaFecha, apertura, consultar, filtrar,
            ...(negocio.prueba && { prueba: situacionPrueba(negocio.prueba, hoy) }) };
    } catch {
        throw Object.assign(new Error('No se pudo consultar la vigencia.'), { status: 503 });
    }
}

// La sesión de plataforma mantiene bloqueado al titular durante la escritura
// y su auditoría. Las dos claves únicas también arbitran escrituras en competencia.
async function registrar(client, datos) {
    const { tenantId, tipo, operacionId, efectivaDesde, revisionEsperada } = datos;
    const { rows: [negocio] } = await client.query('SELECT estado FROM control_tenants WHERE tenant_id = $1 FOR UPDATE', [tenantId]);
    if (!negocio) return ausente();
    const conPruebas = await pruebas.instalada(client);
    const hoy = fechaActual();
    if (tipo === 'conceder_prueba' || tipo === 'convertir_prueba') {
        if (!conPruebas) return { ok: false, status: 503, error: 'Pruebas gratuitas no disponibles.' };
        const respuesta = await pruebas.registrar(client, datos, negocio.estado, hoy);
        return respuesta ? exito(respuesta) : conflicto();
    }
    if (conPruebas) {
        // Un alta ordinaria no puede sustituir una conversión explícita ni reproducir su UUID.
        const { rowCount } = await client.query(`
            SELECT FROM plataforma_pruebas WHERE operacion_id = $2 OR (tenant_id = $1 AND fin > $3
                AND NOT EXISTS (SELECT FROM plataforma_conversiones WHERE tenant_id = $1))
            UNION ALL
            SELECT FROM plataforma_conversiones c JOIN plataforma_suscripciones s
              ON s.tenant_id = c.tenant_id AND s.revision = c.revision_suscripcion
            WHERE s.operacion_id = $2
        `, [tenantId, operacionId, hoy]);
        if (rowCount) return conflicto();
    }
    const { rows: [previa] } = await client.query(`
        SELECT ${columnas} FROM plataforma_suscripciones s
        WHERE tenant_id = $1 AND operacion_id = $2
    `, [tenantId, operacionId]);
    // Primero recuperar la respuesta original, incluso si ya pasó su fecha.
    if (previa) {
        return previa.revision === revisionEsperada + 1 && previa.tipo === tipo && previa.efectivaDesde === efectivaDesde
            ? exito({ tenantId, ...detalle(previa) }) : conflicto();
    }
    const { rows: [ultima] } = await client.query(`
        SELECT ${columnas} FROM plataforma_suscripciones s
        WHERE tenant_id = $1 ORDER BY revision DESC LIMIT 1
    `, [tenantId]);
    if ((ultima?.revision ?? 0) !== revisionEsperada) return conflicto();
    const cambio = reglas.transicion(ultima, datos, hoy);
    if (!cambio) return conflicto();
    const { rows: [creada] } = await client.query(`
        INSERT INTO plataforma_suscripciones AS s
            (tenant_id, revision, operacion_id, tipo, efectiva_desde, vence_el, dia_ancla)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT DO NOTHING RETURNING ${columnas}
    `, [tenantId, revisionEsperada + 1, operacionId, tipo, efectivaDesde, cambio.venceEl, cambio.diaAncla]);
    return creada ? exito({ tenantId, ...detalle(creada) }) : conflicto();
}

module.exports = { consultar, resumen, registrar, permiteOperacion, laboratorioDisponible, vigenciaLocal };
