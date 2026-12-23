const { randomUUID } = require('node:crypto');
const { obtenerPool } = require('../../database/postgres');
const { exigirContextoTenant, obtenerContextoTenantActual } = require('../tenancy/tenant-context');
const { getQuery, allQuery, runQuery, enTransaccion, ejecutarConContextoTenant } = require('./db');
const { limitesDePlan, resumenCupos } = require('../domain/cupos');
const { consultaValida } = require('../domain/planes');
const { registrarRechazoEntrada } = require('./auditoria-plataforma.repo');

const conflicto = () => Object.assign(new Error('La operación no coincide con la registrada.'), { status: 409 });
const sinPlan = { revision: 0, codigo: null, version: null, ...limitesDePlan(null) };

function identificarOperacion(id) {
    if (id === undefined) return null;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        throw Object.assign(new Error('Identificador de operación inválido.'), { status: 400 });
    }
    return id.toLowerCase();
}

function entornoDePrueba() {
    return process.env.NODE_ENV !== 'production' && process.env.POSTGRES_TEST_URL &&
        (process.env.NODE_ENV === 'test' || process.env.POS_E2E_BOUND_PORT);
}

// Igual que el catálogo, solo aplica restricciones en el control temporal.
// Los fixtures operativos sin registro central conservan su contrato anterior.
async function planVigente(clienteControl) {
    const { tenantId, tenant } = exigirContextoTenant();
    if (!entornoDePrueba()) return sinPlan;
    if (!process.env.CONTROL_DATABASE_URL && tenant.slug && !tenant.database_name) return sinPlan;
    try {
        if (!process.env.CONTROL_DATABASE_URL) throw new Error();
        const control = clienteControl ?? obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });
        const { rows: [base] } = await control.query(`
            SELECT current_database() AS nombre, to_regclass('plataforma_migraciones') IS NOT NULL AS historial,
                to_regclass('plataforma_planes') IS NOT NULL AS planes,
                to_regclass('plataforma_asignaciones') IS NOT NULL AS asignaciones,
                to_regclass('plataforma_suscripciones') IS NOT NULL AS suscripciones
        `);
        if (!/^pos_f3_[a-f0-9]{20}_\d+$/.test(base.nombre)) return sinPlan;
        const versiones = base.historial
            ? (await control.query('SELECT version FROM plataforma_migraciones ORDER BY version')).rows : [];
        if (versiones.length > 3 || versiones.some(({ version }, i) => version !== i + 1) ||
            base.historial !== (versiones.length > 0) || base.planes !== (versiones.length >= 2) ||
            base.planes !== base.asignaciones || base.suscripciones !== (versiones.length === 3)) throw new Error();
        if (!base.planes) return sinPlan;

        // Una instantánea, incluso para un negocio sin asignación. El campo
        // heredado control_tenants.plan no es una revisión comercial.
        const { rows: [fila] } = await control.query(`
            SELECT t.database_name, a.revision, p.codigo, p.version, p.efectiva_desde <= statement_timestamp() AS disponible
            FROM control_tenants t
            LEFT JOIN LATERAL (
                SELECT revision, codigo, version FROM plataforma_asignaciones
                WHERE tenant_id = t.tenant_id ORDER BY revision DESC LIMIT 1
            ) a ON true
            LEFT JOIN plataforma_planes p USING (codigo, version)
            WHERE t.tenant_id = $1 AND t.estado = 'activo'
        `, [tenantId]);
        if (!fila || fila.database_name !== (await getQuery('SELECT current_database() AS nombre')).nombre) throw new Error();
        if (fila.revision === null) return { ...sinPlan, laboratorio: true };
        if (!fila.disponible) throw new Error();
        const { revision, codigo, version } = fila;
        return { revision, codigo, version, laboratorio: true, ...limitesDePlan(codigo) };
    } catch {
        throw Object.assign(new Error('No se pudieron verificar los cupos. Inténtalo nuevamente.'), { status: 503 });
    }
}

function contar() {
    return getQuery(`
        SELECT statement_timestamp() AS lectura,
               (SELECT count(*)::int FROM usuarios
                WHERE tenant_id = $1 AND activo = 1 AND rol <> 'developer') AS usuarios,
               (SELECT count(*)::int FROM dispositivos_pos
                WHERE tenant_id = $1 AND estado = 'activo') AS terminales
    `, [exigirContextoTenant().tenantId]);
}

async function consultarCuposLocales() {
    return resumenCupos(await planVigente(), await contar());
}

// Solo para el directorio local. El panel nunca consulta esta lista.
async function usuariosReactivables(rol) {
    if (!(await planVigente()).laboratorio) return [];
    return allQuery(`
        SELECT id, nombre, rol FROM usuarios
        WHERE tenant_id = $1 AND activo = 0 AND (rol = 'user' OR (rol = 'admin' AND $2))
        ORDER BY nombre, id
    `, [exigirContextoTenant().tenantId, rol === 'propietario']);
}

const noDisponible = () => ({ ok: false, status: 503, error: 'Consumo no disponible.' });

async function leerAgregados(control, tenantId) {
    if (!entornoDePrueba()) return noDisponible();
    const { rows: [tenant] } = await control.query(`
        SELECT tenant_id, slug, database_name, database_secret_ref, base_oid, generacion_acceso FROM control_tenants
        WHERE tenant_id = $1 AND estado = 'activo'
          AND registro_oid = 'control_tenants'::regclass::oid
    `, [tenantId]);
    if (!tenant) return noDisponible();
    // Control autoriza y audita. La conexión operativa se resuelve exclusivamente
    // por el registro. El recuento es una lectura independiente, sin escrituras.
    return ejecutarConContextoTenant({ tenantId: tenant.tenant_id, tenant }, async () => {
        const plan = await planVigente(control);
        if (!plan.laboratorio) return noDisponible();
        const cantidades = await contar();
        const { usuarios, terminales } = resumenCupos(plan, cantidades);
        return { ok: true, status: 200, data: { usuarios, terminales, lectura: cantidades.lectura.toISOString() } };
    });
}

async function consultarCuposPlataforma(datos) {
    const evento = { operacion: 'cupos.leer', correlacion: randomUUID() };
    try {
        if (obtenerContextoTenantActual()) {
            registrarRechazoEntrada(evento, 'entrada');
            return { ok: false, status: 403, error: 'Solicitud no permitida.' };
        }
        const { headers } = require('next/headers');
        const { consultarConSesionPlataforma } = require('./identidad-plataforma.repo');
        const request = { method: 'POST', headers: await headers() };
        const sesion = await consultarConSesionPlataforma(request, 'negocios.leer', async (control, actor) => {
            const { rowCount } = await control.query(`
                SELECT 1 FROM plataforma_identidad WHERE id = $1 AND 'planes.leer' = ANY(permisos)
            `, [actor.id]);
            const valido = consultaValida(datos);
            let resultado;
            if (!rowCount) resultado = { ok: false, status: 403, motivo: 'permiso_planes', error: 'Permiso de planes requerido.' };
            else if (!valido) resultado = { ok: false, status: 400, error: 'Solicitud no válida.' };
            else resultado = await leerAgregados(control, datos.tenantId).catch(noDisponible);
            const motivo = { 200: 'ok', 400: 'entrada', 403: 'permiso', 503: 'servicio' }[resultado.status];
            await control.query(`
                INSERT INTO plataforma_eventos (id, actor, operacion, destino, resultado, motivo, correlacion)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            `, [randomUUID(), actor.id, evento.operacion, valido ? datos.tenantId : null,
                resultado.ok ? 'aceptado' : 'rechazado', motivo, evento.correlacion]);
            return resultado;
        }, datos?.csrf);
        if (sesion.ok) return sesion.data;
        registrarRechazoEntrada(evento, sesion.status === 503 ? 'servicio' : 'entrada');
        return sesion;
    } catch {
        registrarRechazoEntrada(evento, 'servicio');
        return noDisponible();
    }
}

// Todas las altas, bajas y reactivaciones del mismo negocio pasan por esta
// transacción. Tras esperar, READ COMMITTED ve las filas de la ganadora.
async function conBloqueoCupos(fn) {
    const contexto = exigirContextoTenant();
    const { tenantId, pool, client } = contexto;
    async function bloquear() {
        await runQuery("SELECT pg_advisory_xact_lock(hashtextextended('cupos:' || $1, 0))", [tenantId]);
        return fn();
    }
    if (client || typeof pool?.getTransactionStatus !== 'function') return enTransaccion(bloquear);

    // crearUsuarioEnTenant también admite un cliente ya conectado. Su dueño
    // conserva la conexión y, si ya abrió una transacción, también el COMMIT.
    const ejecutar = () => ejecutarConContextoTenant({ ...contexto, client: pool }, bloquear);
    if (pool.getTransactionStatus() === 'T') return ejecutar();
    await pool.query('BEGIN');
    try {
        const resultado = await ejecutar();
        const cierre = await pool.query('COMMIT');
        if (cierre.command !== 'COMMIT') throw new Error('No se confirmó la operación.');
        return resultado;
    } catch (error) {
        await pool.query('ROLLBACK');
        throw error;
    }
}

async function operacionPrevia(operacionId, tipo, actorId) {
    if (!operacionId) return null;
    const fila = await getQuery(`
        SELECT tipo, actor_id, usuario_id, dispositivo_id FROM cupos_operaciones
        WHERE tenant_id = $1 AND operacion_id = $2
    `, [exigirContextoTenant().tenantId, operacionId]);
    if (fila && (fila.tipo !== tipo || String(fila.actor_id) !== String(actorId))) throw conflicto();
    return fila;
}

// Se llama bajo el bloqueo local, una vez revalidados el actor y el reintento.
// El control solo se lee. La segunda lectura acota la carrera con una reducción.
async function concederPlaza({ operacionId, tipo, actorId }, activar) {
    const dispositivo = tipo === 'emparejamiento';
    const categoria = dispositivo ? 'terminales' : 'usuarios';
    const plan = await planVigente();
    if (tipo === 'reactivacion' && !plan.laboratorio) {
        throw Object.assign(new Error('Reactivación no disponible.'), { status: 403 });
    }
    // Las llamadas históricas sin UUID ni política no requieren el esquema de recibos.
    if (!operacionId && !plan.laboratorio) return activar();
    const limite = plan[categoria];
    if (limite !== null && !resumenCupos(plan, await contar())[categoria].permiteAlta) {
        const mensaje = dispositivo ? 'No hay plazas para otra terminal. Consulta a administración.'
            : 'No hay plazas de usuarios disponibles. Revisa los usuarios activos antes de dar otra alta.';
        throw Object.assign(new Error(mensaje), { status: 409 });
    }
    const resultado = await activar();
    const id = dispositivo ? resultado.id : resultado;
    await runQuery(`
        INSERT INTO cupos_operaciones (tenant_id, operacion_id, tipo, actor_id, usuario_id, dispositivo_id,
            revision_plan, codigo_plan, version_plan, limite)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, [exigirContextoTenant().tenantId, operacionId ?? randomUUID(), tipo, actorId, dispositivo ? null : id,
        dispositivo ? id : null, plan.revision, plan.codigo, plan.version, limite]);
    if (plan.laboratorio) {
        const actual = await planVigente();
        if (!actual.laboratorio || actual.revision !== plan.revision) {
            throw Object.assign(new Error('Los cupos cambiaron. Vuelve a consultar antes de confirmar.'), { status: 409 });
        }
    }
    return resultado;
}

module.exports = {
    consultarCuposPlataforma, usuariosReactivables,
    consultarCuposLocales, entornoDePrueba, identificarOperacion, conBloqueoCupos, operacionPrevia, concederPlaza, conflicto
};
