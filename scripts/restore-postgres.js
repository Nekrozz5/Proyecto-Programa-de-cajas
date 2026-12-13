const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: esperar } = require('node:timers/promises');
const { GetObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { obtenerPool, cerrarPoolsPostgres } = require('../database/postgres');
const { configurarResolverSecretsManagerDesdeEntorno } = require('../server/tenancy/aws-secrets-manager');
const { obtenerPoolTenant, obtenerTenantPorSlug } = require('../server/tenancy/tenant-registry');
const { prepararConexion } = require('./backup-postgres');

const slugsPermitidos = ['cafeteria', 'verificacion-rds'];
class ErrorRestauracion extends Error {}

function registrar(evento, detalles = {}) {
    console.log(JSON.stringify({ utc: new Date().toISOString(), evento, ...detalles }));
}

async function descargarDump(key, versionId, archivo) {
    const s3 = new S3Client({ region: process.env.AWS_REGION });
    const hash = createHash('sha256');
    try {
        const objeto = await s3.send(new GetObjectCommand({
            Bucket: process.env.BACKUP_S3_BUCKET,
            Key: key,
            VersionId: versionId,
            ChecksumMode: 'ENABLED'
        }));
        await pipeline(objeto.Body, new Transform({
            transform(bloque, codificacion, callback) {
                hash.update(bloque);
                callback(null, bloque);
            }
        }), createWriteStream(archivo, { flags: 'wx', mode: 0o600 }));
        if (objeto.VersionId !== versionId || hash.digest('base64') !== objeto.ChecksumSHA256) {
            throw new ErrorRestauracion('La versión descargada o su SHA-256 difiere del esperado.');
        }
    } finally {
        s3.destroy();
    }
    registrar('dump_verificado', { key, versionId });
}

function consultar(pool, text, values = []) {
    return pool.query({ text, values, query_timeout: 5000 });
}

async function comprobarSegundo(pool, tenant, fase) {
    const inicioUtc = new Date().toISOString();
    let correcto = false;
    try {
        const { rows: [lectura] } = await consultar(pool, `
            SELECT current_database() = $1 AS base_correcta,
                   EXISTS (SELECT 1 FROM public.cajas_fisicas WHERE activa = 1) AS caja_operativa,
                   EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id = $2) AS tenant_correcto
        `, [tenant.database_name, tenant.tenant_id]);
        correcto = lectura.base_correcta && lectura.caja_operativa && lectura.tenant_correcto;
    } catch {
        // Los errores del cliente pueden contener datos de conexión.
    }
    registrar('lectura_segundo_tenant', { inicioUtc, tenant: tenant.slug, fase, estado: correcto ? 'ok' : 'error' });
    return correcto;
}

async function asegurarDestino(control, admin, nombre) {
    const { rowCount } = await consultar(control, `
        SELECT 1 FROM public.control_tenants WHERE database_name = $1
        UNION ALL SELECT 1 WHERE current_database() = $1
    `, [nombre]);
    const { rows: [conexion] } = await consultar(admin, 'SELECT current_database() = $1 AS coincide', [nombre]);
    if (rowCount || conexion.coincide) {
        throw new ErrorRestauracion('El nombre temporal coincide con una base registrada o de mantenimiento.');
    }
}

async function transaccionDeRestauracion(admin, nombre) {
    const { rows: [sesion] } = await consultar(admin, `
        SELECT pid, xact_start::text AS inicio
        FROM pg_stat_activity
        WHERE datname = $1 AND application_name = $1 AND xact_start IS NOT NULL
    `, [nombre]);
    return sesion;
}

async function restaurarMientrasSeLee(archivo, env, admin, leerSegundo) {
    env.PGAPPNAME = env.PGDATABASE;
    const proceso = spawn('pg_restore', [
        '--dbname', env.PGDATABASE, '--no-password', '--exit-on-error',
        '--single-transaction', '--no-owner', '--no-privileges', archivo
    ], { env, stdio: 'ignore' });
    let termino = false;
    const fin = new Promise((resolve) => {
        proceso.once('error', () => {
            termino = true;
            resolve(false);
        });
        proceso.once('exit', (codigo) => {
            termino = true;
            registrar('pg_restore_fin', { estado: codigo === 0 ? 'ok' : 'error' });
            resolve(codigo === 0);
        });
    });
    const inicio = await new Promise((resolve) => {
        proceso.once('spawn', () => resolve(true));
        proceso.once('error', () => resolve(false));
    });
    if (!inicio) throw new ErrorRestauracion('No se pudo iniciar pg_restore.');
    registrar('pg_restore_inicio');
    let lecturasSolapadas = 0;
    let falloLectura = false;
    try {
        while (!termino) {
            const sesion = await transaccionDeRestauracion(admin, env.PGDATABASE);
            if (sesion && !termino) {
                const correcto = await leerSegundo('durante');
                const confirmacion = await transaccionDeRestauracion(admin, env.PGDATABASE);
                if (correcto && confirmacion?.pid === sesion.pid && confirmacion.inicio === sesion.inicio) {
                    lecturasSolapadas += 1;
                }
                falloLectura ||= !correcto;
            }
            if (!termino) await Promise.race([fin, esperar(lecturasSolapadas ? 250 : 15)]);
        }
    } finally {
        // Espera al hijo antes de intentar eliminar su base.
        if (!termino) proceso.kill();
        await fin;
    }
    if (!(await fin)) throw new ErrorRestauracion('pg_restore falló.');
    registrar('lecturas_solapadas', { cantidad: lecturasSolapadas });
    if (!lecturasSolapadas || falloLectura) {
        throw new ErrorRestauracion('No se acreditó la continuidad durante pg_restore.');
    }
}

async function validarRestaurada(destino, nombre, origen) {
    const { rows: [muestra] } = await consultar(destino, `
        SELECT current_database() = $1 AS base_correcta,
               to_regclass('public.control_tenants') IS NULL AS sin_registro_central,
               (SELECT count(*)::int FROM public.schema_migrations) AS migraciones,
               EXISTS (SELECT 1 FROM public.cajas_fisicas) AS tiene_cajas,
               EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id <> $2) AS usuarios_ajenos,
               (SELECT count(*)::int FROM (
                   SELECT id FROM public.usuarios WHERE tenant_id = $2 ORDER BY id LIMIT 10
               ) AS usuarios) AS usuarios_muestreados
    `, [nombre, origen.tenant_id]);
    if (!muestra.base_correcta || !muestra.sin_registro_central || !muestra.migraciones ||
        !muestra.tiene_cajas || muestra.usuarios_ajenos || !muestra.usuarios_muestreados) {
        throw new ErrorRestauracion('La base restaurada no pasó la verificación de esquema y datos de cafeteria.');
    }
    registrar('restauracion_verificada', {
        destino: nombre, migraciones: muestra.migraciones, usuariosMuestreados: muestra.usuarios_muestreados
    });
}

async function validarEsquemaV9(cliente, { nombre, oid, key, versionId }) {
    const evidencia = { destino: nombre, oid, key, versionId };
    const motivo = 'La base temporal no pasó la verificación de esquema v9.';
    try {
        const { rows: [identidad] } = await consultar(cliente, `
            SELECT current_database() = $1 AS base_correcta,
                   EXISTS (SELECT 1 FROM pg_catalog.pg_database
                           WHERE datname = current_database() AND oid = $2::oid) AS oid_correcto
        `, [nombre, oid]);
        Object.assign(evidencia, identidad);
        if (!identidad.base_correcta || !identidad.oid_correcto) throw new ErrorRestauracion(motivo);

        const { rows: [estructura] } = await consultar(cliente, `
            WITH historial AS (
                SELECT count(*)::integer AS migraciones,
                       COALESCE(array_agg(version ORDER BY version) = ARRAY[1,2,3,4,5,6,7,8,9], false)
                           AS historial_1_a_9
                FROM public.schema_migrations
            ), relaciones AS (
                SELECT to_regclass('public.productos') AS productos,
                       to_regclass('public.configuracion_negocio') AS configuracion
            )
            SELECT historial.migraciones, historial.historial_1_a_9,
                   EXISTS (SELECT 1 FROM pg_catalog.pg_class
                           WHERE oid = productos AND relkind IN ('r', 'p')) AS existe_productos,
                   EXISTS (SELECT 1 FROM pg_catalog.pg_class
                           WHERE oid = configuracion AND relkind IN ('r', 'p')) AS existe_configuracion,
                   to_regclass('public.movimientos_productos_directos') IS NULL AS sin_movimientos_directos,
                   to_regclass('public.producto_lotes') IS NULL AS sin_producto_lotes,
                   (SELECT count(*)::integer FROM pg_catalog.pg_attribute
                    WHERE attrelid = productos AND attnum > 0 AND NOT attisdropped
                      AND attname IN ('stock', 'stock_minimo', 'fecha_vencimiento')) AS columnas_stock_legacy,
                   (SELECT count(*)::integer FROM pg_catalog.pg_attribute
                    WHERE attrelid = configuracion AND attnum > 0 AND NOT attisdropped
                      AND attname = 'usa_stock_directo') AS columnas_config_legacy,
                   EXISTS (
                       SELECT 1 FROM pg_catalog.pg_constraint AS c
                       WHERE c.conrelid = productos AND c.conname = 'productos_tipo_inventario_ck'
                         AND c.contype = 'c' AND c.convalidated
                         AND pg_catalog.pg_get_expr(c.conbin, c.conrelid, false) COLLATE "C" =
                             $v9$(tipo_inventario = ANY (ARRAY['libre'::text, 'receta'::text, 'combo'::text]))$v9$
                   ) AS check_tipos_v9
            FROM historial CROSS JOIN relaciones
        `);
        Object.assign(evidencia, estructura);

        if (estructura.existe_productos) {
            const { rows: [conteo] } = await consultar(cliente, `
                SELECT count(*)::integer AS productos_directos
                FROM public.productos WHERE tipo_inventario = 'directo'
            `);
            Object.assign(evidencia, conteo);
        }

        if (!estructura.historial_1_a_9 || !estructura.existe_productos || !estructura.existe_configuracion ||
            !estructura.sin_movimientos_directos || !estructura.sin_producto_lotes ||
            estructura.columnas_stock_legacy !== 0 || estructura.columnas_config_legacy !== 0 ||
            !estructura.check_tipos_v9 || evidencia.productos_directos !== 0) {
            throw new ErrorRestauracion(motivo);
        }
    } catch {
        registrar('esquema_v9_verificado', { ...evidencia, estado: 'error', motivo });
        throw new ErrorRestauracion(motivo);
    }
    registrar('esquema_v9_verificado', { ...evidencia, estado: 'ok' });
}

async function validarEsquemaV10(cliente, { nombre, oid, key, versionId }) {
    const motivo = 'La base temporal no pasó la verificación de esquema v10.';
    const { rows: [estado] } = await consultar(cliente, `
        SELECT current_database() = $1 AS base_correcta,
               (SELECT oid = $2::oid FROM pg_database WHERE datname = current_database()) AS oid_correcto,
               (SELECT array_agg(version ORDER BY version) = ARRAY[1,2,3,4,5,6,7,8,9,10]
                  FROM public.schema_migrations) AS historial_v10,
               to_regclass('public.eventos_auditoria') IS NOT NULL AS tiene_auditoria,
               to_regclass('public.proveedores') IS NOT NULL AS tiene_proveedores,
               EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name = 'movimientos'
                         AND column_name = 'fiscal_ambito') AS tiene_ambito,
               to_regclass('public.movimientos_cuf_emitido_uq') IS NOT NULL AS tiene_indice_v10,
               to_regclass('public.movimientos_cuf_confirmado_uq') IS NULL AS sin_indice_v11
    `, [nombre, oid]);
    registrar('esquema_v10_verificado', { destino: nombre, key, versionId, ...estado,
        estado: Object.values(estado).every(Boolean) ? 'ok' : 'error' });
    if (!Object.values(estado).every(Boolean)) throw new ErrorRestauracion(motivo);
}

async function ejecutar(key, versionId, esquema, confirmacion) {
    const slug = key?.split('/')[0];
    if (confirmacion !== '--apply' || process.argv.length !== 6 ||
        !slugsPermitidos.includes(slug) ||
        !new RegExp(`^${slug}/caja-backup-${slug}-\\d{8}T\\d{9}Z-[a-f0-9-]{36}\\.dump$`).test(key) ||
        !['v9', 'v10'].includes(esquema) ||
        !/^[a-zA-Z0-9_./+=~-]{1,1024}$/.test(versionId) || versionId === 'null') {
        throw new ErrorRestauracion('Uso: node scripts/restore-postgres.js <clave> <VersionId> v9|v10 --apply');
    }
    if (!process.env.BACKUP_S3_BUCKET || process.env.AWS_REGION !== 'us-east-2' || !process.env.RESTORE_DATABASE_URL) {
        throw new ErrorRestauracion('Se requiere BACKUP_S3_BUCKET, AWS_REGION=us-east-2 y RESTORE_DATABASE_URL.');
    }
    configurarResolverSecretsManagerDesdeEntorno();
    const origen = await obtenerTenantPorSlug(slug);
    const segundo = await obtenerTenantPorSlug(slugsPermitidos.find((item) => item !== slug));
    if (!origen || !segundo || origen.database_name === segundo.database_name) {
        throw new ErrorRestauracion('El registro debe identificar dos bases operativas activas y distintas.');
    }
    const control = obtenerPool(process.env.CONTROL_DATABASE_URL);
    const admin = obtenerPool(process.env.RESTORE_DATABASE_URL);
    const poolSegundo = await obtenerPoolTenant(segundo);
    const leerSegundo = (fase) => comprobarSegundo(poolSegundo, segundo, fase);
    const nombre = `restore_${slug.replace(/-/g, '_')}_${randomUUID().replace(/-/g, '')}`;
    const identificador = `"${nombre}"`;
    const temporal = await mkdtemp(join(tmpdir(), 'programa-cajas-restore-'));
    const archivo = join(temporal, `${slug}.dump`);
    let oid;
    let creacionConfirmada = false;
    try {
        await descargarDump(key, versionId, archivo);
        const urlDestino = new URL(process.env.RESTORE_DATABASE_URL);
        urlDestino.pathname = `/${nombre}`;
        urlDestino.searchParams.delete('dbname');
        const { env, database } = await prepararConexion(urlDestino.href, temporal);
        if (database !== nombre) throw new ErrorRestauracion('La configuración libpq cambió el destino temporal.');
        const destino = obtenerPool(urlDestino.href);
        await asegurarDestino(control, admin, nombre);
        if (!(await leerSegundo('antes'))) throw new ErrorRestauracion('Falló la lectura inicial del segundo tenant.');
        registrar('creacion_temporal_inicio', { destino: nombre });
        await asegurarDestino(control, admin, nombre);
        await admin.query(`CREATE DATABASE ${identificador} WITH TEMPLATE template0 ALLOW_CONNECTIONS false`);
        creacionConfirmada = true;
        try {
            const { rows: [base] } = await consultar(admin, 'SELECT oid FROM pg_database WHERE datname = $1', [nombre]);
            oid = base?.oid;
            if (!oid) throw new ErrorRestauracion('No se pudo identificar la base temporal recién creada.');
            await admin.query(`REVOKE ALL ON DATABASE ${identificador} FROM PUBLIC`);
            await admin.query(`ALTER DATABASE ${identificador} ALLOW_CONNECTIONS true`);
            await restaurarMientrasSeLee(archivo, env, admin, leerSegundo);
            const cliente = await destino.connect();
            try {
                await validarRestaurada(cliente, nombre, origen);
                await (esquema === 'v10' ? validarEsquemaV10 : validarEsquemaV9)(cliente, { nombre, oid, key, versionId });
            } finally {
                cliente.release();
            }
        } finally {
            if (!(await leerSegundo('despues'))) process.exitCode = 1;
        }
    } finally {
        try {
            await cerrarPoolsPostgres();
            if (creacionConfirmada) {
                const mantenimiento = obtenerPool(process.env.RESTORE_DATABASE_URL);
                await asegurarDestino(obtenerPool(process.env.CONTROL_DATABASE_URL), mantenimiento, nombre);
                const { rows: [base] } = await consultar(mantenimiento, 'SELECT oid FROM pg_database WHERE datname = $1', [nombre]);
                if (!oid || base?.oid !== oid) throw new ErrorRestauracion('No se pudo confirmar la identidad de la base para eliminarla.');
                await mantenimiento.query(`DROP DATABASE ${identificador}`);
                registrar('temporal_eliminada', { destino: nombre, oid });
                if (!(await comprobarSegundo(await obtenerPoolTenant(segundo), segundo, 'despues_de_eliminar'))) {
                    process.exitCode = 1;
                }
            }
        } finally {
            await rm(temporal, { recursive: true, force: true });
        }
    }
}

ejecutar(...process.argv.slice(2))
    .finally(cerrarPoolsPostgres)
    .catch((error) => {
        registrar('ensayo_fallido', {
            motivo: error instanceof ErrorRestauracion ? error.message : 'Falló una operación de S3 o PostgreSQL.'
        });
        process.exitCode = 1;
    });
