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
const { cotejarInventario } = require('./recovery-snapshot');

// Sin --probe se conserva exclusivamente la pareja histórica.
const sondasHistoricas = new Map([['cafeteria', 'verificacion-rds'], ['verificacion-rds', 'cafeteria']]);
const sondasActuales = new Map([['cafeteria', 'tresaromas'], ['tresaromas', 'cafeteria']]);
const validadores = new Map([
    ['v9', validarEsquemaV9],
    ['v10', validarEsquemaV10],
    ['v29', (cliente, copia) => validarEsquemaOperativo(cliente, copia, 29, validarProductosV29)],
    ['v30', (cliente, copia) => validarEsquemaOperativo(cliente, copia, 30, validarBarrasV30)]
]);
class ErrorRestauracion extends Error {}

function registrar(evento, detalles = {}) {
    console.log(JSON.stringify({ utc: new Date().toISOString(), evento, ...detalles }));
}

async function descargarDump(key, versionId, archivo) {
    const s3 = new S3Client({ region: process.env.AWS_REGION });
    const hash = createHash('sha256');
    let metadata;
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
        metadata = objeto.Metadata;
    } finally {
        s3.destroy();
    }
    registrar('dump_verificado', { key, versionId });
    return metadata;
}

function consultar(pool, text, values = []) {
    return pool.query({ text, values, query_timeout: 5000 });
}

async function comprobarSegundo(tenant, fase) {
    const inicioUtc = new Date().toISOString();
    let correcto = false;
    try {
        const pool = await obtenerPoolTenant(tenant);
        const { rows: [lectura] } = await consultar(pool, `
            SELECT current_database() = $1 AS base_correcta,
                   EXISTS (SELECT 1 FROM public.cajas_fisicas WHERE activa = 1) AS caja_operativa,
                   EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id = $2)
                       AND NOT EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id IS DISTINCT FROM $2) AS tenant_correcto
        `, [tenant.database_name, tenant.tenant_id]);
        correcto = lectura.base_correcta && lectura.caja_operativa && lectura.tenant_correcto;
    } catch {
        // Los errores del cliente pueden contener datos de conexión.
    }
    registrar('lectura_segundo_tenant', { inicioUtc, tenant: tenant.slug, fase, estado: correcto ? 'ok' : 'error' });
    return correcto;
}

async function asegurarDestino(control, admin, nombre, creada) {
    const { rowCount } = await consultar(control, `
        SELECT 1 FROM public.control_tenants WHERE database_name = $1
        UNION ALL SELECT 1 WHERE current_database() = $1
    `, [nombre]);
    const { rows: [conexion] } = await consultar(admin, 'SELECT current_database() = $1 AS coincide', [nombre]);
    if (rowCount || conexion.coincide) {
        throw new ErrorRestauracion('El nombre temporal coincide con una base registrada o de mantenimiento.');
    }
    if (creada) {
        const { rows: [base] } = await consultar(admin, 'SELECT oid FROM pg_database WHERE datname = $1', [nombre]);
        if (!creada.oid || base?.oid !== creada.oid) {
            throw new ErrorRestauracion('No se pudo confirmar la identidad de la base temporal.');
        }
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
    if (!leerSegundo) {
        if (!(await fin)) throw new ErrorRestauracion('pg_restore falló.');
        return;
    }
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
        throw new ErrorRestauracion('La base restaurada no pasó la verificación de esquema y datos del negocio.');
    }
    return { destino: nombre, migraciones: muestra.migraciones, usuariosMuestreados: muestra.usuarios_muestreados };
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

async function validarEsquemaOperativo(cliente, { nombre, oid, origen }, version, validarProductos) {
    const { rows: [estado] } = await consultar(cliente, `
        SELECT current_database() = $1 AND EXISTS (
                   SELECT FROM pg_catalog.pg_database WHERE datname = $1 AND oid = $2::oid
               ) AS identidad,
               (SELECT array_agg(version ORDER BY version) = ARRAY(SELECT generate_series(1, $3::int))
                    AND bool_and(applied_at IS NOT NULL) FROM public.schema_migrations) AS historial,
               NOT EXISTS (SELECT FROM pg_catalog.pg_class
                   WHERE relnamespace = 'public'::regnamespace
                     AND relname ~ '^(control_tenants$|plataforma_|soporte_)') AS sin_control,
               EXISTS (SELECT FROM pg_catalog.pg_extension WHERE extname = 'plpgsql')
                   AND to_regprocedure('pg_catalog.gen_random_uuid()') IS NOT NULL AS funciones,
               to_regclass('public.eventos_auditoria') IS NOT NULL AS auditoria,
               EXISTS (SELECT FROM pg_catalog.pg_trigger
                   WHERE tgrelid = to_regclass('public.costos_servicios')
                     AND tgname = 'costos_servicios_inmutables' AND tgenabled IN ('O', 'A'))
                   AND to_regclass('public.costos_servicios_vigencia') IS NOT NULL AS costos,
               EXISTS (SELECT FROM public.cajas_fisicas WHERE activa = 1) AS caja_activa,
               to_regclass('public.invitaciones_primer_propietario') IS NOT NULL AS invitaciones,
               to_regclass('public.sucursal_corte') IS NOT NULL AS sedes,
               to_regclass('public.sucursal_operacion') IS NOT NULL AS operacion
    `, [nombre, oid, version]);
    const { invitaciones, sedes, operacion, identidad, historial, sin_control, funciones, auditoria, caja_activa } = estado;
    if (!identidad || !historial || !sin_control || !funciones || !auditoria || !estado.costos ||
        !caja_activa || (operacion && !sedes)) {
        throw new ErrorRestauracion(`Identidad, historial o estructura incompatible con v${version}.`);
    }

    // La extensión de operación convierte tablas públicas en vistas filtradas por sede.
    const esquema = operacion ? 'operacion' : 'public';
    await validarProductos(cliente, esquema);
    await validarNegocio(cliente, origen.tenant_id, esquema, estado);
    const datos = await validarMovimientos(cliente, esquema);
    registrar(`esquema_v${version}_verificado`, { destino: nombre, oid, invitaciones, sedes, operacion, ...datos });
}

async function validarProductosV29(cliente, esquema) {
    const { rows: [estructura] } = await consultar(cliente, `
        SELECT EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid = to_regclass($1) AND relkind IN ('r','p'))
           AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid = to_regclass($1)
               AND attname = 'codigo_barras' AND NOT attisdropped)
           AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = to_regclass($1)
               AND conname = 'productos_codigo_barras_ck')
           AND to_regclass($2) IS NULL AS anterior_a_barras
    `, [`${esquema}.productos`, `${esquema}.productos_codigo_barras_uq`]);
    if (!estructura.anterior_a_barras) throw new ErrorRestauracion('Estructura de productos incompatible con v29.');
}

async function validarBarrasV30(cliente, esquema) {
    const { rows: [barras] } = await consultar(cliente, `
        SELECT EXISTS (
            SELECT FROM pg_catalog.pg_attribute a
            JOIN pg_catalog.pg_constraint c ON c.conrelid = a.attrelid
            JOIN pg_catalog.pg_index i ON i.indrelid = a.attrelid
            WHERE a.attrelid = $1::regclass AND a.attname = 'codigo_barras' AND NOT a.attisdropped
              AND a.atttypid = 'text'::regtype AND NOT a.attnotnull AND a.attcollation = '"C"'::regcollation
              AND c.conname = 'productos_codigo_barras_ck' AND c.contype = 'c' AND c.convalidated
              AND pg_catalog.pg_get_expr(c.conbin, c.conrelid, false) =
                  $ck$(codigo_barras ~ '^[!-~]{1,128}$'::text)$ck$
              AND i.indexrelid = to_regclass($2) AND i.indisunique AND i.indisvalid AND i.indisready
              AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum AND i.indcollation[0] = a.attcollation
              AND pg_catalog.pg_get_expr(i.indpred, i.indrelid, false) = '(codigo_barras IS NOT NULL)'
        ) AS correcto
    `, [`${esquema}.productos`, `${esquema}.productos_codigo_barras_uq`]);
    if (!barras.correcto) throw new ErrorRestauracion('Restricción o índice de barras incompatible con v30.');
}

async function validarNegocio(cliente, tenantId, esquema, { invitaciones, sedes, operacion }) {
    // Solo identificadores constantes comunes a v29 y v30. Incluso las tablas vacías deben existir.
    const tablas = [
        'public.usuarios', 'public.dispositivos_pos', 'public.dispositivo_pruebas_usadas',
        'public.sesiones_admin', 'public.dispositivos_pos_desafios', 'public.pines_supervisor',
        'public.formulas_intermedios', 'public.cupos_operaciones', 'public.costos_servicios',
        ...['autorizaciones_descuento', 'adjuntos_compra', 'metas_venta', 'avisos', 'avisos_lecturas',
            'programacion_diario', 'reportes_diarios', 'envios_diarios', 'conteos', 'elaboraciones']
            .map(tabla => `${esquema}.${tabla}`)
    ];
    if (invitaciones) tablas.push('public.invitaciones_primer_propietario');
    if (sedes) tablas.push('public.sucursal_corte', 'public.sucursales', 'public.sucursal_accesos',
        'public.sucursal_estaciones', 'public.sucursal_terminales', 'public.sucursal_turnos', 'public.sucursal_origenes');
    if (operacion) tablas.push('public.sucursal_operacion', 'operacion.saldos', 'operacion.promociones');
    const ajenos = tablas.map(tabla => `SELECT FROM ${tabla} WHERE tenant_id IS DISTINCT FROM $1`);
    const mezcla = await consultar(cliente, `${ajenos.join(' UNION ALL ')} LIMIT 1`, [tenantId]);
    if (mezcla.rowCount) throw new ErrorRestauracion('La copia contiene datos de otro negocio.');
}

async function validarMovimientos(cliente, esquema) {
    // El ajuste offline es histórico y no cambia el saldo físico. El corte de sedes
    // conserva el catálogo anterior, pero el saldo vigente pasa a operacion.saldos.
    const operacion = esquema === 'operacion';
    const saldos = operacion
        ? 'SELECT sede_id, insumo_id, stock_actual, costo_por_unidad FROM operacion.saldos'
        : 'SELECT 1 AS sede_id, id AS insumo_id, stock_actual, costo_por_unidad FROM public.insumos';
    const origenes = operacion
        ? "LEFT JOIN public.sucursal_origenes o ON o.entidad = 'movimientos_insumos' AND o.clave = k.id::text"
        : '';
    const { rows: [datos] } = await consultar(cliente, `
        WITH saldos AS (${saldos}), kardex AS (
            SELECT k.id, k.insumo_id, ${operacion ? 'o.sede_id' : '1'} AS sede_id, k.stock_resultante
            FROM ${esquema}.movimientos_insumos k ${origenes}
            WHERE k.tipo <> 'ajuste_offline'
        ), ultimo AS (
            SELECT DISTINCT ON (insumo_id, sede_id) insumo_id, sede_id, stock_resultante
            FROM kardex ORDER BY insumo_id, sede_id, id DESC
        ), pagos AS (
            SELECT movimiento_id, count(*) AS cantidad, sum(monto) AS total
            FROM ${esquema}.movimientos_pagos GROUP BY movimiento_id
        ), actividad AS (
            -- Las cabeceras históricas sin desglose se informan sin inventar pagos.
            SELECT count(m.id) AS movimientos, coalesce(sum(p.cantidad), 0) AS pagos,
                   count(*) FILTER (WHERE p.movimiento_id IS NULL) AS movimientos_sin_desglose,
                   count(*) FILTER (WHERE c.id IS NULL OR u.id IS NULL OR m.monto IS NULL) = 0 AS movimientos_validos,
                   count(*) FILTER (WHERE p.movimiento_id IS NOT NULL AND p.total IS DISTINCT FROM m.monto) = 0 AS pagos_validos
            FROM ${esquema}.movimientos m FULL JOIN pagos p ON p.movimiento_id = m.id
            LEFT JOIN public.cajas c ON c.id = m.caja_id
            LEFT JOIN public.usuarios u ON u.id = m.usuario_id
        )
        SELECT (SELECT count(*) FROM public.usuarios) AS usuarios,
               (SELECT count(*) FROM public.cajas_fisicas) AS estaciones,
               (SELECT count(*) FROM public.cajas) AS turnos,
               actividad.*,
               (SELECT count(*) FROM ${esquema}.movimientos_insumos) AS kardex,
               (SELECT count(*) FROM saldos) AS saldos,
               to_regclass('${esquema}.movimientos_cuf_confirmado_uq') IS NOT NULL
                   AND to_regclass('${esquema}.movimientos_cuf_emitido_uq') IS NULL
                   AND to_regclass('${esquema}.solicitudes_fiscales') IS NOT NULL AS fiscal,
               NOT EXISTS (SELECT FROM public.cajas c
                   LEFT JOIN public.usuarios u ON u.id = c.usuario_id
                   LEFT JOIN public.cajas_fisicas f ON f.id = c.caja_fisica_id
                   WHERE u.id IS NULL OR (c.caja_fisica_id IS NOT NULL AND f.id IS NULL)) AS turnos_validos,
               NOT EXISTS (SELECT FROM saldos s FULL JOIN ultimo k USING (sede_id, insumo_id)
                   WHERE s.stock_actual IS NULL OR s.costo_por_unidad IS NULL
                      OR (k.insumo_id IS NOT NULL AND s.stock_actual::text::numeric
                          IS DISTINCT FROM k.stock_resultante::text::numeric)) AS saldos_validos
        FROM actividad
    `);
    if (!datos.pagos_validos) throw new ErrorRestauracion('Los pagos no coinciden con el importe del movimiento.');
    if (!datos.fiscal || !datos.turnos_validos || !datos.movimientos_validos || !datos.saldos_validos) {
        throw new ErrorRestauracion('Turnos, movimientos o saldos incompatibles con la recuperación.');
    }
    return datos;
}

async function validarRestauracion(cliente, copia) {
    const validar = validadores.get(copia.esquema);
    if (!validar) throw new ErrorRestauracion('Versión de restauración no admitida.');
    const resumen = await validarRestaurada(cliente, copia.nombre, copia.origen);
    await validar(cliente, copia);
    return resumen;
}

const uso = `Uso: node scripts/restore-postgres.js <clave> <VersionId> ${[...validadores.keys()].join('|')} [--probe <slug>] --apply`;

function identificarCopia(key, versionId, esquema, sonda) {
    const slug = typeof key === 'string' && key.split('/')[0];
    const prefijo = `${slug}/caja-backup-${slug}-`;
    if (sonda === undefined) sonda = sondasHistoricas.get(slug);
    if (!sonda || (sonda !== sondasHistoricas.get(slug) && sonda !== sondasActuales.get(slug)) ||
        !key.startsWith(prefijo) || !/^(?:s1-)?\d{8}T\d{9}Z-[a-f0-9-]{36}\.dump$/.test(key.slice(prefijo.length)) ||
        !validadores.has(esquema) || typeof versionId !== 'string' ||
        !/^[a-zA-Z0-9_./+=~-]{1,1024}$/.test(versionId) || versionId === 'null') {
        throw new ErrorRestauracion(uso);
    }
    return { key, versionId, esquema, slug, sonda };
}

function validarArgumentos(args) {
    const explicita = args.length === 6 && args[3] === '--probe' && typeof args[4] === 'string';
    if ((!explicita && args.length !== 4) || args.at(-1) !== '--apply') throw new ErrorRestauracion(uso);
    return identificarCopia(args[0], args[1], args[2], explicita ? args[4] : undefined);
}

async function ejecutar(args) {
    const copia = validarArgumentos(args);
    configurarResolverSecretsManagerDesdeEntorno();
    return ensayarCopia({ ...copia, confirmado: true });
}

async function ensayarCopia({ key, versionId, esquema, sonda: solicitada, confirmado }, cotejar) {
    if (confirmado !== true) throw new ErrorRestauracion('El ensayo requiere confirmación explícita.');
    const { slug, sonda } = identificarCopia(key, versionId, esquema, solicitada);
    if (!process.env.BACKUP_S3_BUCKET || process.env.AWS_REGION !== 'us-east-2' || !process.env.RESTORE_DATABASE_URL) {
        throw new ErrorRestauracion('Se requiere BACKUP_S3_BUCKET, AWS_REGION=us-east-2 y RESTORE_DATABASE_URL.');
    }
    const origen = await obtenerTenantPorSlug(slug);
    const segundo = await obtenerTenantPorSlug(sonda);
    if (!origen || !segundo || origen.tenant_id === segundo.tenant_id || origen.database_name === segundo.database_name) {
        throw new ErrorRestauracion('El registro debe identificar dos bases operativas activas y distintas.');
    }
    const leerSegundo = (fase) => comprobarSegundo(segundo, fase);
    return ensayarTemporal({ slug, key, versionId, esquema, origen, segundo, leerSegundo }, cotejar);
}

async function ensayarControl(key, versionId, confirmado) {
    if (confirmado !== true) throw new ErrorRestauracion('El ensayo requiere confirmación explícita.');
    if (!/^control_plane\/control-\d{8}T\d{9}Z-[a-f0-9-]{36}\.dump$/.test(key) ||
        !/^[a-zA-Z0-9_./+=~-]{1,1024}$/.test(versionId || '') || versionId === 'null') {
        throw new ErrorRestauracion('Uso: restore <clave de control> <VersionId> --apply');
    }
    return ensayarTemporal({ slug: 'control_plane', key, versionId, esquema: 'control' });
}

async function ensayarTemporal({ slug, key, versionId, esquema, origen, segundo, leerSegundo }, cotejar) {
    const control = obtenerPool(process.env.CONTROL_DATABASE_URL);
    const admin = obtenerPool(process.env.RESTORE_DATABASE_URL);
    const nombre = `restore_${slug.replace(/-/g, '_')}_${randomUUID().replace(/-/g, '')}`;
    const identificador = `"${nombre}"`;
    const temporal = await mkdtemp(join(tmpdir(), 'programa-cajas-restore-'));
    const archivo = join(temporal, `${slug}.dump`);
    let oid;
    let creacionConfirmada = false;
    let falloContinuidad = false;
    let resumen;
    try {
        const metadata = await descargarDump(key, versionId, archivo);
        const conCorte = esquema === 'control' || key.startsWith(`${slug}/caja-backup-${slug}-s1-`);
        if (conCorte && (metadata?.formato !== '1' || metadata.version !== esquema ||
            !Number.isFinite(Date.parse(metadata.corte)) || !/^[0-9a-f]{64}$/.test(metadata.inventario))) {
            throw new ErrorRestauracion('El corte o esquema del respaldo no corresponde a la solicitud.');
        }
        const urlDestino = new URL(process.env.RESTORE_DATABASE_URL);
        urlDestino.pathname = `/${nombre}`;
        urlDestino.searchParams.delete('dbname');
        const { env, database } = await prepararConexion(urlDestino.href, temporal);
        if (database !== nombre) throw new ErrorRestauracion('La configuración libpq cambió el destino temporal.');
        const destino = obtenerPool(urlDestino.href);
        await asegurarDestino(control, admin, nombre);
        if (leerSegundo && !(await leerSegundo('antes'))) throw new ErrorRestauracion('Falló la lectura inicial del segundo tenant.');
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
            await asegurarDestino(control, admin, nombre, { oid });
            await restaurarMientrasSeLee(archivo, env, admin, leerSegundo);
            await asegurarDestino(control, admin, nombre, { oid });
            const cliente = await destino.connect();
            try {
                const identidad = { esquema, nombre, oid, key, versionId, origen };
                await cliente.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
                try {
                    if (esquema === 'control') {
                        const { rows: [base] } = await cliente.query(`
                            SELECT current_database() = $1 AND oid = $2 AS correcta,
                                   (SELECT count(*)::int FROM public.control_tenants) AS registros
                            FROM pg_database WHERE datname = current_database()`, [nombre, oid]);
                        if (!base?.correcta) throw new ErrorRestauracion('Destino de control incorrecto.');
                        resumen = { destino: nombre, registros: base.registros };
                    } else {
                        resumen = await validarRestauracion(cliente, identidad);
                    }
                    if (conCorte) {
                        Object.assign(resumen, await cotejarInventario(cliente, metadata, esquema));
                    }
                    if (cotejar) await cotejar(cliente, identidad);
                } finally {
                    await cliente.query('ROLLBACK');
                }
            } finally {
                cliente.release();
            }
        } finally {
            if (leerSegundo && !(await leerSegundo('despues'))) falloContinuidad = true;
        }
    } finally {
        try {
            await cerrarPoolsPostgres();
            if (creacionConfirmada) {
                const mantenimiento = obtenerPool(process.env.RESTORE_DATABASE_URL);
                await asegurarDestino(obtenerPool(process.env.CONTROL_DATABASE_URL), mantenimiento, nombre, { oid });
                await mantenimiento.query(`DROP DATABASE ${identificador}`);
                registrar('temporal_eliminada', { destino: nombre, oid });
                if (segundo && !(await comprobarSegundo(segundo, 'despues_de_eliminar'))) {
                    falloContinuidad = true;
                }
            }
        } finally {
            await rm(temporal, { recursive: true, force: true });
        }
    }
    if (falloContinuidad) throw new ErrorRestauracion('Falló una lectura final del segundo negocio.');
    registrar('restauracion_verificada', { ...resumen, esquema, oid });
    return resumen;
}

if (require.main === module) {
    ejecutar(process.argv.slice(2))
        .finally(cerrarPoolsPostgres)
        .catch((error) => {
            registrar('ensayo_fallido', {
                motivo: error instanceof ErrorRestauracion ? error.message : 'Falló una operación de S3 o PostgreSQL.'
            });
            process.exitCode = 1;
        });
}

module.exports = { validarArgumentos, validarRestauracion, asegurarDestino, ensayarCopia, ensayarControl };
