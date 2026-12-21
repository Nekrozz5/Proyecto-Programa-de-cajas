const { randomUUID } = require('node:crypto');
const { obtenerPool } = require('../../database/postgres');
const { exigirContextoTenant, obtenerContextoTenantActual } = require('../tenancy/tenant-context');
const { consultarConSesionPlataforma } = require('./identidad-plataforma.repo');
const { registrarRechazoEntrada } = require('./auditoria-plataforma.repo');
const suscripciones = require('./suscripciones.repo');
const vigencia = require('../domain/suscripciones');
const {
    consultaValida, asignacionValida, versionValida, referenciaHistorica, condiciones, accesoComparacion
} = require('../domain/planes');

const exito = data => ({ ok: true, status: 200, data });
const fallo = (status, error) => ({ ok: false, status, error });
const conflicto = () => fallo(409, 'Operación incompatible con el historial. Vuelve a consultar los planes.');
const indisponible = () => fallo(503, 'Servicio de planes no disponible.');

function entornoDePrueba() {
    return process.env.NODE_ENV !== 'production' && process.env.POSTGRES_TEST_URL
        && (process.env.NODE_ENV === 'test' || process.env.POS_E2E_BOUND_PORT);
}

async function versionLaboratorio(client) {
    if (!entornoDePrueba()) return 0;
    const { rows: [fila] } = await client.query(`
        SELECT current_database() AS base, to_regclass('plataforma_migraciones') IS NOT NULL AS instalada,
               to_regclass('plataforma_asignaciones') IS NOT NULL AS planes,
               to_regclass('plataforma_suscripciones') IS NOT NULL AS suscripciones
    `);
    if (!/^pos_f3_[a-f0-9]{20}_\d+$/.test(fila.base)) return 0;
    if (!fila.instalada && !fila.planes && !fila.suscripciones) return 0;
    const { rows } = await client.query('SELECT version FROM plataforma_migraciones ORDER BY version');
    if (!rows.length || rows.length > 3 || rows.some(({ version }, i) => version !== i + 1)
        || (rows.length >= 2) !== fila.planes || (rows.length === 3) !== fila.suscripciones) {
        throw new Error('Instalación comercial incompleta.');
    }
    return rows.length;
}

async function asignaciones(client, tenantId, limite) {
    const { rows } = await client.query(`
        SELECT a.revision, a.asignada_en, p.codigo, p.version, p.comparacion,
               p.precio_menor, p.moneda, p.efectiva_desde
        FROM plataforma_asignaciones a JOIN plataforma_planes p USING (codigo, version)
        WHERE a.tenant_id = $1 ORDER BY a.revision DESC LIMIT $2
    `, [tenantId, limite]);
    return rows;
}

// Solo tras la autorización local. El cliente no aporta tenant, plan ni versión.
// No añadir una dependencia de las tablas opcionales del panel al POS real.
async function condicionesLocales(consultarPlan) {
    const { tenantId } = exigirContextoTenant();
    if (!entornoDePrueba()) return { habilitada: true, simulacion: false };
    try {
        const pool = obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });
        const version = await versionLaboratorio(pool);
        const habilitada = version < 3 || await suscripciones.permiteOperacion(pool, tenantId);
        const simulacion = version >= 2;
        const [fila] = consultarPlan && simulacion && habilitada ? await asignaciones(pool, tenantId, 1) : [];
        return { habilitada, simulacion, nivel: fila?.comparacion };
    } catch {
        throw Object.assign(new Error('No se pudo verificar el plan.'), { status: 503 });
    }
}

async function accesoLocal() {
    const { habilitada, simulacion, nivel } = await condicionesLocales(true);
    return accesoComparacion(habilitada ? nivel : 'ninguna', simulacion);
}

async function exigirAperturaLocal() {
    if (!(await condicionesLocales(false)).habilitada) {
        throw Object.assign(new Error('La suscripción no permite abrir un turno nuevo.'), { status: 403 });
    }
}

async function consultar(client, { tenantId }, permisos) {
    const { rows: [negocio] } = await client.query('SELECT plan FROM control_tenants WHERE tenant_id = $1', [tenantId]);
    if (!negocio) return fallo(404, 'Negocio no encontrado.');
    const historial = await asignaciones(client, tenantId, 11);
    const [fila] = historial;
    const version = await versionLaboratorio(client);
    const simulacion = version >= 2;
    const habilitada = version < 3 || await suscripciones.permiteOperacion(client, tenantId);
    const acceso = nivel => accesoComparacion(habilitada ? nivel : 'ninguna', simulacion);
    const { rows } = await client.query(`
        SELECT codigo, version, comparacion, precio_menor, moneda, efectiva_desde,
               efectiva_desde <= statement_timestamp() AS disponible
        FROM plataforma_planes ORDER BY codigo, version DESC
    `);
    return exito({
        tenantId, referencia: referenciaHistorica(negocio.plan), revision: fila?.revision ?? 0,
        asignadaEn: fila?.asignada_en.toISOString() ?? null, plan: fila ? condiciones(fila) : null,
        simulacion, acceso: acceso(fila?.comparacion),
        permisos: { versionar: permisos.includes('planes.versionar'), asignar: permisos.includes('planes.asignar') },
        anteriores: historial.slice(1).map(p => ({
            revision: p.revision, asignadaEn: p.asignada_en.toISOString(), plan: condiciones(p)
        })),
        catalogo: rows.map(p => ({
            ...condiciones(p), disponible: p.disponible, acceso: acceso(p.comparacion)
        }))
    });
}

// La sesión mantiene bloqueada la identidad del único titular hasta confirmar
// la auditoría. Las claves únicas protegen además cada revisión en PostgreSQL.
async function versionar(client, datos) {
    const { codigo, versionEsperada, comparacion, precioMenor, moneda, efectivaDesde, operacionId } = datos;
    const valores = [codigo, versionEsperada + 1, comparacion, precioMenor, moneda, efectivaDesde, operacionId];
    const { rows } = await client.query(`
        INSERT INTO plataforma_planes (codigo, version, comparacion, precio_menor, moneda, efectiva_desde, operacion_id)
        SELECT $1, $2, $3, $4, $5, $6, $7
        WHERE EXISTS (SELECT 1 FROM plataforma_planes WHERE codigo = $1 AND version = $2::integer - 1)
        ON CONFLICT DO NOTHING RETURNING *
    `, valores);
    if (rows.length) return exito(condiciones(rows[0]));
    // Una clave repetida solo recupera la petición original, incluso si hay versiones posteriores.
    const { rows: [previa] } = await client.query(`
        SELECT * FROM plataforma_planes WHERE codigo = $1 AND version = $2 AND comparacion = $3
          AND precio_menor IS NOT DISTINCT FROM $4 AND moneda IS NOT DISTINCT FROM $5
          AND efectiva_desde = $6 AND operacion_id = $7
    `, valores);
    return previa ? exito(condiciones(previa)) : conflicto();
}

async function asignar(client, { tenantId, codigo, version, revisionEsperada, operacionId }) {
    const { rowCount } = await client.query('SELECT 1 FROM control_tenants WHERE tenant_id = $1', [tenantId]);
    if (!rowCount) return fallo(404, 'Negocio no encontrado.');
    const valores = [tenantId, codigo, version, revisionEsperada + 1, operacionId];
    const { rows } = await client.query(`
        INSERT INTO plataforma_asignaciones (tenant_id, codigo, version, revision, operacion_id)
        SELECT $1, codigo, version, $4, $5 FROM plataforma_planes
        WHERE codigo = $2 AND version = $3 AND efectiva_desde <= statement_timestamp()
          AND $4::integer = 1 + COALESCE((
              SELECT max(revision) FROM plataforma_asignaciones WHERE tenant_id = $1
          ), 0)
        ON CONFLICT DO NOTHING RETURNING asignada_en
    `, valores);
    const fila = rows[0] ?? (await client.query(`
        SELECT asignada_en FROM plataforma_asignaciones WHERE tenant_id = $1 AND codigo = $2
          AND version = $3 AND revision = $4 AND operacion_id = $5
    `, valores)).rows[0];
    if (!fila) return conflicto();
    return exito({ tenantId, codigo, version, revision: revisionEsperada + 1, asignadaEn: fila.asignada_en.toISOString() });
}

async function ejecutar(permiso, validar, resolver, datos, operacion = permiso) {
    const evento = { operacion, correlacion: randomUUID() };
    const suscripcion = permiso.startsWith('suscripciones.');
    const servicio = () => suscripcion ? fallo(503, 'Servicio de suscripciones no disponible.') : indisponible();
    try {
        if (obtenerContextoTenantActual()) {
            registrarRechazoEntrada(evento, 'entrada');
            return fallo(403, 'Solicitud no permitida.');
        }
        const { headers } = require('next/headers');
        const request = { method: 'POST', headers: await headers() };
        const sesion = await consultarConSesionPlataforma(request, 'negocios.leer', async (client, actor) => {
            const { rows: [cuenta] } = await client.query(`
                SELECT permisos FROM plataforma_identidad WHERE id = $1
            `, [actor.id]);
            const autorizado = cuenta?.permisos.includes(permiso);
            const valido = validar(datos);
            let resultado;
            if (!autorizado) resultado = suscripcion
                ? { ...fallo(403, 'Permiso de suscripciones requerido.'), motivo: 'permiso_suscripciones' }
                : { ...fallo(403, 'Permiso de planes requerido.'), motivo: 'permiso_planes' };
            else if (!valido) resultado = fallo(400, suscripcion
                ? 'Parámetros de suscripción no válidos.' : 'Parámetros de plan no válidos.');
            else if (suscripcion && await versionLaboratorio(client) !== 3) resultado = servicio();
            else resultado = await resolver(client, datos, cuenta.permisos);

            // Solo operaciones comerciales fijas. No registrar el formulario.
            const motivos = { 403: 'permiso', 409: 'conflicto', 503: 'servicio' };
            await client.query(`
                INSERT INTO plataforma_eventos (id, actor, operacion, destino, resultado, motivo, correlacion)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            `, [randomUUID(), actor.id, operacion, valido ? datos.tenantId ?? null : null,
                resultado.ok ? 'aceptado' : 'rechazado',
                resultado.ok ? 'ok' : motivos[resultado.status] ?? 'entrada',
                valido ? datos.operacionId ?? evento.correlacion : evento.correlacion]);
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

module.exports = {
    consultarPlanes: datos => ejecutar('planes.leer', consultaValida, consultar, datos),
    crearVersionPlan: datos => ejecutar('planes.versionar', versionValida, versionar, datos),
    asignarPlan: datos => ejecutar('planes.asignar', asignacionValida, asignar, datos),
    consultarSuscripcion: datos => ejecutar('suscripciones.leer', vigencia.consultaValida, suscripciones.consultar, datos),
    resumenSuscripciones: datos => ejecutar('suscripciones.leer', vigencia.resumenValido, suscripciones.resumen,
        datos, 'suscripciones.resumen'),
    registrarSuscripcion: datos => ejecutar('suscripciones.gestionar', vigencia.cambioValido, suscripciones.registrar, datos),
    accesoLocal,
    exigirAperturaLocal
};
