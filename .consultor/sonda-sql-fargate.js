'use strict';
// Cargado en App mediante un override; la imagen no necesita contener este archivo.
const { Client } = require('pg');
const { readFileSync } = require('node:fs');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

const region = 'us-east-2';
const account = '195920580707';
const names = [['cafeteria', 'negocio_cafeteria', 'tenant_cafeteria_app'],
    ['verificacion-rds', 'negocio_verificacion_rds', 'tenant_verificacion_rds_app']];
const inventory = [];
const sqlError = e => ({ codigo: e?.name === 'AccessDeniedException' || e?.code === 'AccessDeniedException'
    ? 'ACCESO_SECRETO_DENEGADO' : /^[0-9A-Z]{5}$/.test(e?.code || '') ? e.code : 'SIN_CODIGO' });
function emit(destino, control, esperado, observado, ok, extra = {}) {
    const item = { destino, control, esperado, observado,
        estado: ok == null ? 'no verificable' : ok ? 'cumple' : 'incumple', ...extra };
    inventory.push(item);
    console.log(JSON.stringify(item));
    return observado;
}
function parseUrl(raw, host, db, role) {
    if (!raw) return null;
    try {
        const u = new URL(raw);
        if (!['postgres:', 'postgresql:'].includes(u.protocol) || u.hostname !== host ||
            u.pathname !== '/' + db || (u.port && u.port !== '5432') || !u.username || !u.password || u.hash ||
            [...u.searchParams].some(([k,v]) => !((k === 'sslmode' && ['require','verify-ca','verify-full'].includes(v)) ||
                (k === 'ssl' && v === 'true') || (k === 'connect_timeout' && /^[1-9][0-9]?$/.test(v))))) return null;
        return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), role: decodeURIComponent(u.username) === role };
    } catch { return null; }
}
async function session(destino, raw, host, db, role, ca) {
    const parsed = parseUrl(raw, host, db, role);
    const uri = emit(destino, 'destino_uri', 'endpoint RDS, base y puerto 5432',
        raw ? Boolean(parsed) : null, raw ? Boolean(parsed) : null,
        raw ? {} : { motivo: 'Depende de credencial disponible' });
    if (!uri) { emit(destino, 'conexion_lectura', true, null, null,
        { motivo: raw ? 'URI inválida' : 'Depende de credencial disponible' }); return null; }
    const p = parsed;
    emit(destino, 'rol_uri', role, p.user, p.role);
    const c = new Client({ host, port: 5432, database: db, user: p.user, password: p.password,
        ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 5000,
        query_timeout: 15000, statement_timeout: 15000, lock_timeout: 5000,
        application_name: 'sonda_restauracion_v9' });
    c.on('error', () => {});
    try {
        await c.connect();
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await c.query("SET LOCAL statement_timeout = '15s'");
        await c.query("SET LOCAL lock_timeout = '5s'");
        emit(destino, 'conexion_lectura', true, true, true);
        return c;
    } catch (e) {
        emit(destino, 'conexion_lectura', true, null, null, sqlError(e));
        await c.end().catch(() => {});
        return null;
    }
}
async function query(c, destino, control, esperado, text, values, valid = value => Boolean(value)) {
    if (!c) return emit(destino, control, esperado, null, null, { motivo: 'Depende de conexion_lectura' });
    try {
        await c.query('SAVEPOINT sonda');
        const { rows } = await c.query(text, values);
        const value = rows[0];
        emit(destino, control, esperado, value, valid(value));
        await c.query('RELEASE SAVEPOINT sonda');
        return value;
    } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT sonda').catch(() => {});
        await c.query('RELEASE SAVEPOINT sonda').catch(() => {});
        emit(destino, control, esperado, null, null, sqlError(e)); return null;
    }
}
async function close(c) { if (c) { await c.query('ROLLBACK').catch(() => {}); await c.end().catch(() => {}); } }
async function secret(sm, slug, ref) {
    const name = 'programa-cajas/dev/tenants/' + slug;
    const prefix = `arn:aws:secretsmanager:${region}:${account}:secret:${name}-`;
    const canonical = ref === name || (typeof ref === 'string' && ref.startsWith(prefix) &&
        /^[a-zA-Z0-9]{6}$/.test(ref.slice(prefix.length)));
    emit('control_plane/' + slug, 'referencia_secreto', true, canonical, canonical);
    if (!canonical) return null;
    try {
        const r = await sm.send(new GetSecretValueCommand({ SecretId: ref, VersionStage: 'AWSCURRENT' }));
        const body = JSON.parse(r.SecretString);
        const raw = typeof body.connectionString === 'string' ? body.connectionString :
            typeof body.databaseUrl === 'string' ? body.databaseUrl : null;
        emit('secreto/' + slug, 'awscurrent_resuelto', true, Boolean(raw), Boolean(raw));
        return raw;
    } catch (e) {
        emit('secreto/' + slug, 'awscurrent_resuelto', true, null, null, sqlError(e));
        return null;
    }
}
async function inspectTenant(slug, db, role, row, host, ca, sm) {
    const ref = row?.database_secret_ref;
    const raw = await secret(sm, slug, ref);
    const c = await session(slug, raw, host, db, role, ca);
    try {
        const identity = await query(c, slug, 'identidad_efectiva', 'base y rol del registro',
            `SELECT current_database()=$1 AS base, current_user=$2 AND session_user=current_user AS rol,
                (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,
                inet_server_port()=5432 AS puerto`, [db, role], v => v.base && v.rol && v.tls && v.puerto);
        const priv = await query(c, slug, 'privilegios_rol', 'LOGIN sin privilegios elevados',
            `SELECT rolcanlogin AS login, rolsuper AS super, rolcreatedb AS createdb,
                rolcreaterole AS createrole, rolreplication AS replication, rolbypassrls AS bypassrls
             FROM pg_roles WHERE rolname=current_user`, [], v => v.login &&
                !(v.super || v.createdb || v.createrole || v.replication || v.bypassrls));
        const isolated = await query(c, slug, 'sin_registro_central', true,
            `SELECT to_regclass('public.control_tenants') IS NULL AS ok`, [], v => v.ok);
        const users = await query(c, slug, 'usuarios', 'propios >= 1 y ajenos = 0',
            `SELECT count(*) FILTER (WHERE tenant_id=$1)::int AS propios,
                count(*) FILTER (WHERE tenant_id<>$1)::int AS ajenos
             FROM public.usuarios`, [row?.tenant_id], v => v.propios > 0 && v.ajenos === 0);
        const boxes = await query(c, slug, 'cajas_fisicas', 'total >= 1 y activas >= 1',
            `SELECT count(*)::int AS total, count(*) FILTER (WHERE activa=1)::int AS activas
             FROM public.cajas_fisicas`, [], v => v.total > 0 && v.activas > 0);
        const sessionOk = Boolean(row?.estado === 'activo' && row.database_name === db &&
            identity?.base && identity?.rol && identity?.tls && identity?.puerto &&
            priv?.login && !Object.entries(priv).some(([k,v]) => k !== 'login' && v) &&
            isolated?.ok && users?.propios > 0 && users?.ajenos === 0);
        const current = slug === 'cafeteria' ? sessionOk : Boolean(sessionOk && boxes?.activas > 0);
        emit(slug, slug === 'cafeteria' ? 'sesion_cafeteria' : 'lectura_segundo_tenant_actual', true,
            c ? current : null, c ? current : null);
        const migration = await query(c, slug, 'historial_1_a_9', '[1..9]',
            `SELECT count(*)::int AS total,
                COALESCE(array_agg(version ORDER BY version)=ARRAY[1,2,3,4,5,6,7,8,9],false) AS exacto
             FROM public.schema_migrations`, [], v => v.exacto);
        const structure = await query(c, slug, 'estructura_v9', 'tablas y CHECK v9; sin legado',
            `SELECT EXISTS (SELECT 1 FROM pg_class WHERE oid=to_regclass('public.productos')
                    AND relkind IN ('r','p')) AS productos,
                EXISTS (SELECT 1 FROM pg_class WHERE oid=to_regclass('public.configuracion_negocio')
                    AND relkind IN ('r','p')) AS configuracion,
                to_regclass('public.movimientos_productos_directos') IS NULL AS sin_movimientos,
                to_regclass('public.producto_lotes') IS NULL AS sin_lotes,
                (SELECT count(*) FROM pg_attribute WHERE attrelid=to_regclass('public.productos')
                    AND attnum>0 AND NOT attisdropped AND attname IN ('stock','stock_minimo','fecha_vencimiento'))=0 AS sin_stock,
                (SELECT count(*) FROM pg_attribute WHERE attrelid=to_regclass('public.configuracion_negocio')
                    AND attnum>0 AND NOT attisdropped AND attname='usa_stock_directo')=0 AS sin_config,
                EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.productos')
                    AND c.conname='productos_tipo_inventario_ck' AND c.contype='c' AND c.convalidated
                    AND pg_get_expr(c.conbin,c.conrelid,false) COLLATE "C" =
                    $v9$(tipo_inventario = ANY (ARRAY['libre'::text, 'receta'::text, 'combo'::text]))$v9$) AS tipos`,
            [], v => Object.values(v).every(Boolean));
        if (structure) for (const [control, observed] of Object.entries(structure)) {
            emit(slug, 'v9_' + control, true, observed, observed);
        }
        const direct = structure?.productos ? await query(c, slug, 'v9_sin_directos', 0,
            `SELECT count(*)::int AS total FROM public.productos WHERE tipo_inventario='directo'`,
            [], v => v.total === 0) : null;
        const v9 = migration && structure ? Boolean(migration.exacto &&
            Object.values(structure).every(Boolean) && direct?.total === 0) : null;
        emit(slug, 'estructura_v9_actual', true, v9, v9);
    } finally { await close(c); }
}
async function run(host) {
    if (!/^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host || '') ||
        process.env.AWS_REGION !== region || process.env.TENANT_SECRETS_PROVIDER !== 'aws') throw new Error('entorno');
    const ca = readFileSync(process.env.PG_SSL_CA, 'utf8');
    const sm = new SecretsManagerClient({ region, maxAttempts: 1 });
    let rows = [];
    const control = await session('control_plane', process.env.CONTROL_DATABASE_URL, host, 'control_plane', 'posadmin', ca);
    try {
        if (control) {
            try {
                const r = await control.query(`SELECT slug, tenant_id, database_name, database_secret_ref, estado,
                (SELECT count(*)::int FROM public.control_tenants x WHERE x.database_name=t.database_name) AS registros_base
                FROM public.control_tenants t WHERE slug=ANY($1::text[])`, [names.map(x => x[0])]);
                rows = r.rows;
                emit('control_plane', 'registro_central', 'dos filas', rows.length, rows.length === 2);
            } catch (e) { emit('control_plane', 'registro_central', 'dos filas', null, null, sqlError(e)); }
        } else {
            emit('control_plane', 'registro_central', 'dos filas', null, null, { motivo: 'Depende de conexion_lectura' });
        }
    } finally { await close(control); }
    const bySlug = new Map(rows.map(x => [x.slug, x]));
    emit('control_plane', 'bases_registradas_distintas', true,
        rows.length === 2 && rows[0].database_name !== rows[1].database_name,
        rows.length === 2 && rows[0].database_name !== rows[1].database_name);
    await Promise.all(names.map(async ([slug, db, role]) => {
        const row = bySlug.get(slug);
        emit('control_plane/' + slug, 'registro', 'activo, base canónica, UUID y base exclusiva',
            row ? { activo: row.estado === 'activo', base: row.database_name === db,
                uuid: /^[0-9a-f-]{36}$/i.test(row.tenant_id), exclusiva: row.registros_base === 1 } : null,
            row ? row.estado === 'activo' && row.database_name === db &&
                /^[0-9a-f-]{36}$/i.test(row.tenant_id) && row.registros_base === 1 : null);
        await inspectTenant(slug, db, role, row, host, ca, sm);
    }));
    const admin = await session('mantenimiento', process.env.RESTORE_DATABASE_URL, host, 'postgres', 'programa_cajas_restore', ca);
    try {
        await query(admin, 'mantenimiento', 'identidad_efectiva', 'postgres, rol dedicado y TLS',
            `SELECT current_database()='postgres' AS base,
                current_user='programa_cajas_restore' AND session_user=current_user AS rol,
                (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,
                inet_server_port()=5432 AS puerto`, [], v => Object.values(v).every(Boolean));
        await query(admin, 'mantenimiento', 'rol_restore', 'LOGIN y CREATEDB sin privilegios elevados',
            `SELECT rolcanlogin AS login, rolcreatedb AS createdb, rolsuper AS super,
                rolcreaterole AS createrole, rolreplication AS replication, rolbypassrls AS bypassrls
             FROM pg_roles WHERE rolname=current_user`, [], v => v.login && v.createdb &&
                !(v.super || v.createrole || v.replication || v.bypassrls));
        await query(admin, 'mantenimiento', 'connect_postgres', true,
            `SELECT has_database_privilege(current_user,current_database(),'CONNECT') AS ok`, [], v => v.ok);
    } finally { await close(admin); sm.destroy(); }
    const connection = inventory.some(x => x.control === 'conexion_lectura' && x.estado !== 'cumple' &&
        inventory.some(y => y.destino === x.destino && y.control === 'destino_uri' && y.estado === 'cumple'));
    const credentials = inventory.some(x => x.control === 'awscurrent_resuelto' && x.estado !== 'cumple');
    const v9bad = inventory.some(x => x.control === 'estructura_v9_actual' && x.estado === 'incumple');
    const v9unknown = inventory.some(x => x.control === 'estructura_v9_actual' && x.estado === 'no verificable');
    const otherBad = inventory.some(x => x.estado === 'incumple' && x.control !== 'estructura_v9_actual');
    const resultado = connection ? 'fallo_conexion' : v9bad ? 'fallo_validacion_v9' :
        credentials ? 'credencial_no_disponible' : v9unknown ? 'v9_no_verificable' :
        otherBad ? 'fallo_otros_controles' : 'comprobaciones_completadas';
    console.log(JSON.stringify({ evento: 'resultado_sonda', resultado, controles: inventory.length }));
    process.exitCode = connection ? 2 : v9bad ? 3 : credentials || v9unknown || otherBad ? 4 : 0;
}
module.exports = { run };
