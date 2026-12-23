/**
 * Registro central de tenants.
 *
 * La URL de la base operativa no se guarda en el navegador ni se acepta desde
 * requests. En producción se resolverá mediante Secrets Manager usando
 * `database_secret_ref`; para desarrollo se permite un mapa explícito por env.
 */
const crypto = require('crypto');
const { obtenerPool } = require('../../database/postgres');
const { ETIQUETA, SLUG_PANEL, ErrorEntrada } = require('./host-plataforma');

const claveResolverSecretoTenant = Symbol.for('programa-cajas.resolverSecretoTenant');

function obtenerPoolControl() {
    return obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });
}

function normalizarSlug(slug) {
    const valor = String(slug || '').trim().toLowerCase();
    if (!ETIQUETA.test(valor)) {
        throw new Error('El slug del negocio no es válido.');
    }
    return valor;
}

function validarSlug(slug) {
    const valor = normalizarSlug(slug);
    if (valor === SLUG_PANEL) throw new Error('El slug panel está reservado.');
    return valor;
}

// El conjunto de trim() de JavaScript incluye espacios que PostgreSQL puede
// tratar como letras según la configuración regional de la base de control.
const ESPACIOS_SLUG = ' \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

// Incluye todos los estados y variantes anteriores a la reserva. Nunca corrige filas.
async function hayConflictoPanel() {
    const { rows } = await obtenerPoolControl().query(
        'SELECT EXISTS (SELECT 1 FROM control_tenants WHERE lower(btrim(slug, $2)) = $1) AS conflicto',
        [SLUG_PANEL, ESPACIOS_SLUG]
    );
    return rows[0].conflicto;
}

function configurarResolverSecretoTenant(resolver) {
    if (resolver !== null && typeof resolver !== 'function') {
        throw new TypeError('El resolver de secretos del tenant debe ser una función o null.');
    }
    globalThis[claveResolverSecretoTenant] = resolver;
}

async function obtenerTenantDatabaseUrl(tenant) {
    const resolverSecretoTenant = globalThis[claveResolverSecretoTenant];
    if (tenant.database_secret_ref && resolverSecretoTenant) {
        const urlDesdeSecreto = await resolverSecretoTenant(tenant.database_secret_ref, tenant);
        if (typeof urlDesdeSecreto === 'string' && urlDesdeSecreto.trim()) {
            return urlDesdeSecreto;
        }
        throw new Error(`El secreto de conexión del tenant ${tenant.slug} no contiene una URL válida.`);
    }

    const mapaRaw = process.env.TENANT_DATABASE_URLS_JSON;
    if (mapaRaw) {
        let mapa;
        try {
            mapa = JSON.parse(mapaRaw);
        } catch {
            throw new Error('TENANT_DATABASE_URLS_JSON no contiene JSON válido.');
        }
        if (!mapa || typeof mapa !== 'object' || Array.isArray(mapa)) {
            throw new Error('TENANT_DATABASE_URLS_JSON debe contener un mapa de conexiones.');
        }
        const clave = Object.hasOwn(mapa, tenant.tenant_id) ? tenant.tenant_id : tenant.slug;
        const url = Object.hasOwn(mapa, clave) ? mapa[clave] : null;
        if (typeof url === 'string' && url.trim()) return url;
    }

    if (tenant.database_secret_ref) {
        throw new Error(`El tenant ${tenant.slug} requiere un resolver de secretos configurado.`);
    }

    throw new Error(`No hay resolver de conexión configurado para el tenant ${tenant.slug}.`);
}

async function crearTenant({ nombre, slug, databaseName, databaseSecretRef = null, plan = 'standard' }) {
    const slugNormalizado = validarSlug(slug);
    const tenantId = crypto.randomUUID();
    const pool = obtenerPoolControl();
    const { rows } = await pool.query(`
        INSERT INTO control_tenants
            (tenant_id, nombre, slug, database_name, database_secret_ref, plan, estado)
        VALUES ($1, $2, $3, $4, $5, $6, 'activo')
        RETURNING *
    `, [tenantId, String(nombre || '').trim(), slugNormalizado, databaseName, databaseSecretRef, plan]);
    return rows[0];
}

async function obtenerTenantPorId(tenantId) {
    const pool = obtenerPoolControl();
    const { rows } = await pool.query(
        `SELECT * FROM control_tenants WHERE tenant_id = $1 AND estado = $2
            AND registro_oid = 'control_tenants'::regclass::oid`,
        [tenantId, 'activo']
    );
    return rows[0] || null;
}

async function obtenerTenantPorSlug(slug) {
    const pool = obtenerPoolControl();
    const { rows } = await pool.query(
        `SELECT * FROM control_tenants WHERE slug = $1 AND estado = $2
            AND registro_oid = 'control_tenants'::regclass::oid`,
        [normalizarSlug(slug), 'activo']
    );
    return rows[0] || null;
}

async function listarTenantsActivos() {
    const { rows } = await obtenerPoolControl().query(`SELECT * FROM control_tenants
        WHERE estado = 'activo' AND registro_oid = 'control_tenants'::regclass::oid ORDER BY tenant_id`);
    return rows;
}

// El aprovisionamiento crea las bases en el mismo clúster que control.
// Solo el estado archivado permite interpretar una base ausente como retirada.
async function listarTenantsParaMantenimiento(selector) {
    const slug = selector === '--all' ? null : validarSlug(selector);
    const { rows } = await obtenerPoolControl().query(`
        SELECT t.tenant_id, t.slug, t.database_name, t.database_secret_ref,
               t.estado, t.schema_version, t.ultimo_backup_exitoso, t.base_oid, t.generacion_acceso
        FROM public.control_tenants AS t
        WHERE (t.estado IN ('activo', 'suspendido') OR t.schema_version > 0)
          AND t.registro_oid = 'public.control_tenants'::regclass::oid
          AND ($1::text IS NULL OR t.slug = $1)
          AND (t.estado <> 'archivado' OR EXISTS (
              SELECT 1 FROM pg_catalog.pg_database AS d WHERE d.datname = t.database_name
          ))
        ORDER BY t.slug
    `, [slug]);
    return rows;
}

async function identificarBase(pool) {
    const { rows: [base] } = await pool.query(`
        SELECT oid, datname, to_regclass('public.usuarios')::oid AS usuarios_oid
        FROM pg_catalog.pg_database WHERE datname = current_database()
    `);
    return base;
}

async function conexionTenant(tenant, existente) {
    if (!tenant?.tenant_id) throw new Error('Contexto de tenant requerido.');
    const pool = existente ?? obtenerPool(await obtenerTenantDatabaseUrl(tenant));
    const base = await identificarBase(pool);
    if (!tenant.generacion_acceso || !tenant.base_oid || tenant.base_oid !== base?.oid ||
        tenant.database_name !== base.datname) {
        throw new ErrorEntrada(503, 'La base operativa no coincide con el registro del negocio.');
    }
    return { pool, base };
}

async function obtenerPoolTenant(tenant) {
    return (await conexionTenant(tenant)).pool;
}

module.exports = {
    ESPACIOS_SLUG,
    crearTenant,
    hayConflictoPanel,
    configurarResolverSecretoTenant,
    obtenerTenantPorId,
    obtenerTenantPorSlug,
    listarTenantsActivos,
    listarTenantsParaMantenimiento,
    conexionTenant,
    identificarBase,
    obtenerPoolTenant,
    validarSlug
};
