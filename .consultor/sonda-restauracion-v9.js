'use strict';

const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { Client } = require('pg');
const { DescribeSecretCommand, GetSecretValueCommand, SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
const { GetObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { extraerDatabaseUrl, validarDatabaseUrl } = require('../server/tenancy/secrets-manager-resolver');

const exec = promisify(execFile);
const root = '/home/jairo/proyectos/programa-cajas';
const region = 'us-east-2';
const project = '195920580707';
const bucket = 'programa-cajas-dev-tenant-backups-' + project;
const prefix = 'programa-cajas/dev/';
const restoreDefinition = 'arn:aws:ecs:' + region + ':' + project + ':task-definition/ProgramaCajasEcsDevRestoreTaskEA92C2AA:5';
const original = '0dc3ebb3ec9a41109b8e4f0234be7140';
const logGroup = '/ecs/programa-cajas-dev';
const validKey = /^cafeteria\/caja-backup-cafeteria-\d{8}T\d{9}Z-[a-f0-9-]{36}\.dump$/;
const validVersion = /^[a-zA-Z0-9_./+=~-]{1,1024}$/;
const tempName = /^restore_cafeteria_[a-f0-9]{32}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const tenants = [
    ['cafeteria', 'negocio_cafeteria', 'tenant_cafeteria_app'],
    ['verificacion-rds', 'negocio_verificacion_rds', 'tenant_verificacion_rds_app']
];

function safe(value, pattern = /^[a-z_][a-z0-9_]{0,62}$/i) {
    return typeof value === 'string' && pattern.test(value) ? value : null;
}

function oid(value) {
    return safe(String(value), /^[1-9][0-9]{0,9}$/);
}

function reason(error) {
    const codes = {
        '28P01': 'PostgreSQL rechazó la autenticación',
        '42501': 'Permiso PostgreSQL insuficiente',
        '42P01': 'Relación PostgreSQL inexistente',
        '42703': 'Columna PostgreSQL inexistente',
        '3D000': 'Base PostgreSQL inexistente',
        '57014': 'Consulta cancelada o tiempo de espera agotado',
        '55P03': 'No se obtuvo el bloqueo de lectura a tiempo',
        ENOENT: 'Archivo o comando requerido no disponible',
        ETIMEDOUT: 'Tiempo de conexión agotado',
        ECONNREFUSED: 'Conexión rechazada',
        ENETUNREACH: 'Red inaccesible',
        ENOTFOUND: 'No se pudo resolver el destino',
        ERR_TLS_CERT_ALTNAME_INVALID: 'El certificado TLS no coincide con el destino',
        UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'No se pudo verificar la cadena TLS',
        AccessDenied: 'Permiso AWS insuficiente',
        AccessDeniedException: 'Permiso AWS insuficiente',
        ResourceNotFoundException: 'Recurso o etapa no encontrado en AWS',
        NoSuchVersion: 'La versión S3 no existe',
        ExpiredTokenException: 'Credencial AWS vencida',
        ExpiredToken: 'Credencial AWS vencida',
        CredentialsProviderError: 'Credencial AWS no disponible'
    };
    const code = [error?.code, error?.name].find(value => Object.hasOwn(codes, value));
    if (code) return { codigo: code, motivo: codes[code] };
    if (error?.diagnostico) return { motivo: error.diagnostico };
    if (error?.message === 'timeout expired') return { motivo: 'Tiempo de conexión PostgreSQL agotado' };
    const sqlstate = /^[0-9][A-Z0-9]{4}$/.test(error?.code ?? '') ? error.code : undefined;
    return { ...(sqlstate ? { codigo: sqlstate } : {}), motivo: 'La operación no devolvió evidencia utilizable' };
}

function unavailable(diagnostico) {
    return Object.assign(new Error(), { diagnostico });
}

function report(destino, control, esperado, observado, ok, detalle = {}) {
    console.log(JSON.stringify({
        destino, control, esperado, observado,
        estado: ok == null ? 'no verificable' : ok ? 'cumple' : 'incumple', ...detalle
    }));
}

async function observe(destino, control, expected, action, evaluate = value => value) {
    try {
        const observed = await action();
        report(destino, control, expected, observed, evaluate(observed));
        return observed;
    } catch (error) {
        report(destino, control, expected, null, null, reason(error));
        return undefined;
    }
}

async function aws(...args) {
    try {
        const { stdout } = await exec('aws', [
            '--profile', process.env.AWS_PROFILE, '--region', region, '--no-cli-pager',
            '--cli-connect-timeout', '5', '--cli-read-timeout', '15', '--output', 'json', ...args
        ], { timeout: 25000, maxBuffer: 8 * 1024 * 1024 });
        return JSON.parse(stdout);
    } catch (error) {
        const code = /\(([A-Za-z]+)\) when calling/.exec(error?.stderr ?? '')?.[1];
        if (code) throw Object.assign(new Error(), { code });
        if (error?.killed) throw unavailable('Tiempo de espera de AWS CLI agotado');
        throw error;
    }
}

function reference(slug, ref) {
    const name = slug.includes('/') ? slug : prefix + slug;
    const arnPrefix = 'arn:aws:secretsmanager:' + region + ':' + project + ':secret:' + name + '-';
    const partialArn = 'arn:aws:secretsmanager:' + region + ':' + project + ':secret:' + name;
    return ref === name || ref === partialArn || (typeof ref === 'string' && ref.startsWith(arnPrefix)
        && /^[a-zA-Z0-9]{6}$/.test(ref.slice(arnPrefix.length))) ? ref : null;
}

async function readSecret(sm, target, name, ref, field) {
    let rawUrl;
    const secretMetadata = await observe(target, 'metadatos_secreto', 'referencia canónica y una versión AWSCURRENT', async () => {
        const meta = await sm.send(new DescribeSecretCommand({ SecretId: ref }));
        const versions = Object.entries(meta.VersionIdsToStages ?? {}).map(([id, stages]) => ({
            id: safe(id, /^[A-Za-z0-9-]{32,64}$/),
            etapas: stages.filter(stage => ['AWSCURRENT', 'AWSPREVIOUS', 'AWSPENDING', 'RESTOREBOOTSTRAP'].includes(stage)),
            otrasEtapas: stages.filter(stage => !['AWSCURRENT', 'AWSPREVIOUS', 'AWSPENDING', 'RESTOREBOOTSTRAP'].includes(stage)).length
        }));
        return { arn: reference(name, meta.ARN), versiones: versions, pendienteEliminacion: Boolean(meta.DeletedDate) };
    }, value => Boolean(value.arn) && !value.pendienteEliminacion
        && value.versiones.filter(version => version.etapas.includes('AWSCURRENT')).length === 1);
    await observe(target, 'secreto_resuelto', 'AWSCURRENT y URL PostgreSQL válida', async () => {
        const response = await sm.send(new GetSecretValueCommand({ SecretId: ref }));
        const body = response.SecretString?.trim() || (response.SecretBinary && Buffer.from(response.SecretBinary).toString('utf8'));
        let formatoValido = true;
        try {
            rawUrl = field ? validarDatabaseUrl(JSON.parse(body)[field]) : extraerDatabaseUrl(body);
        } catch {
            formatoValido = false;
        }
        const version = safe(response.VersionId, /^[A-Za-z0-9-]{32,64}$/);
        return {
            version, formato_valido: formatoValido, actual: response.VersionStages?.includes('AWSCURRENT') === true,
            coincide_metadatos: secretMetadata
                ? Boolean(version && secretMetadata.versiones.some(item => item.id === version && item.etapas.includes('AWSCURRENT')))
                : null
        };
    }, value => value.formato_valido && value.actual && value.coincide_metadatos !== false);
    return rawUrl;
}

const roleSql = `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
    FROM pg_catalog.pg_roles WHERE rolname=current_user`;
const identitySql = `SELECT current_database() AS base, current_user AS rol, session_user AS sesion,
    (SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database()) AS oid`;
const registrySql = `SELECT to_regclass('public.control_tenants') IS NULL AS ausente`;
const kindSql = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid=to_regclass($1)
    AND relkind IN ('r', 'p')) AS existe`;
const legacySql = `SELECT count(*)::integer AS cantidad FROM pg_catalog.pg_attribute
    WHERE attrelid=to_regclass($1) AND attnum>0 AND NOT attisdropped AND attname=ANY($2::name[])`;
const typesSql = `SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid=to_regclass('public.productos')
    AND c.conname='productos_tipo_inventario_ck' AND c.contype='c' AND c.convalidated
    AND pg_catalog.pg_get_expr(c.conbin,c.conrelid,false) COLLATE "C" =
        $v9$(tipo_inventario = ANY (ARRAY['libre'::text, 'receta'::text, 'combo'::text]))$v9$
) AS coincide`;

function explainUrl(rawUrl, host, db, role, normalize) {
    if (!rawUrl) throw unavailable('Depende de una URL de conexión resuelta');
    const url = new URL(rawUrl);
    const user = decodeURIComponent(url.username);
    const params = [...url.searchParams].every(([key, value]) =>
        (key === 'sslmode' && ['require', 'verify-ca', 'verify-full'].includes(value)) ||
        (key === 'ssl' && value === 'true') || (key === 'connect_timeout' && /^[1-9][0-9]?$/.test(value)));
    const endpoint = host ? url.hostname === host : null;
    const auth = Boolean(url.username && url.password);
    const port = !url.port || url.port === '5432';
    const basic = ['postgres:', 'postgresql:'].includes(url.protocol) && port && auth && !url.hash;
    const base = url.pathname === '/' + db;
    if (normalize) url.search = '';
    return { url, user, endpoint, base, basic, params, role: user === role };
}

async function connect(rawUrl, host, db, role, normalize) {
    const info = explainUrl(rawUrl, host, db, role, normalize);
    if (!info.endpoint || !info.basic || !info.base || !info.params) {
        throw unavailable('El destino, formato o parámetros de conexión no permiten una lectura TLS segura');
    }
    if (!process.env.PG_SSL_CA) throw unavailable('Falta PG_SSL_CA con el CA de RDS');
    const ca = readFileSync(process.env.PG_SSL_CA, 'utf8');
    // Parámetros explícitos para conservar la verificación del CA incluso con sslmode en la URL.
    const client = new Client({
        host, port: 5432, database: db, user: info.user, password: decodeURIComponent(info.url.password),
        ssl: { rejectUnauthorized: true, ca }, connectionTimeoutMillis: 5000
    });
    client.on('error', () => {});
    try {
        await client.connect();
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await client.query("SET LOCAL statement_timeout = '15s'");
        await client.query("SET LOCAL lock_timeout = '5s'");
        return client;
    } catch (error) {
        await client.end().catch(() => {});
        throw error;
    }
}

async function inspectDatabase({ target, rawUrl, host, db, role, tenant, cafeteria, operational, temporary, expectedOid, registryLinked, priorTemp }) {
    let info;
    await observe(target, 'destino_uri', 'RDS previsto, puerto 5432, base esperada y credenciales presentes', async () => {
        info = explainUrl(rawUrl, host, db, role, false);
        return { host_correcto: info.endpoint, base_correcta: info.base, formato_correcto: info.basic };
    }, value => value.host_correcto == null ? null : value.host_correcto && value.base_correcta && value.formato_correcto);
    await observe(target, 'parametros_uri', 'solo sslmode, ssl o connect_timeout admitidos', async () => {
        if (!info) throw unavailable('Depende de destino_uri');
        return info.params;
    });
    let client;
    await observe(target, 'conexion_lectura', 'conexión TLS verificada en transacción READ ONLY', async () => {
        client = await connect(rawUrl, host, db, role, cafeteria);
        return true;
    });
    const run = (name, expected, sql, params, transform, evaluate, dependency) => observe(target, name, expected, async () => {
        if (!client) throw unavailable('Depende de conexion_lectura');
        if (dependency) throw unavailable(dependency);
        await client.query('SAVEPOINT sonda');
        try {
            const { rows: [row] } = await client.query(sql, params);
            return transform(row);
        } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT sonda').catch(() => {});
            throw error;
        } finally {
            await client.query('RELEASE SAVEPOINT sonda').catch(() => {});
        }
    }, evaluate);
    const truth = row => Object.values(row)[0];
    try {
        const identity = await run('identidad_efectiva', 'base, current_user y session_user observados', identitySql, [], row => ({
            base: safe(row.base), rol: safe(row.rol), usuario_sesion: safe(row.sesion), oid: oid(row.oid)
        }), () => true);
        const linked = (name, want, actual, predicate) =>
            report(target, name, want, actual ?? null, identity ? predicate : null,
                identity ? {} : { motivo: 'Depende de identidad_efectiva' });
        const baseOk = identity?.base === db;
        const userOk = identity?.rol === info?.user;
        const sessionOk = identity?.usuario_sesion === identity?.rol && identity?.rol != null;
        linked('base_correcta', db, identity?.base, baseOk);
        linked('usuario_conforme_uri', 'current_user igual al rol del secreto', identity?.rol, userOk);
        linked('usuario_de_sesion', 'session_user igual a current_user', identity?.usuario_sesion, sessionOk);
        linked('rol_operativo_esperado', role, identity?.rol, identity?.rol === role);
        if (temporary) linked('oid_correcto', expectedOid, identity?.oid, identity?.oid === expectedOid);
        const tls = await run('tls', true,
            'SELECT (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()) AS ssl',
            [], truth, value => value === true);
        const allowedRole = value => Boolean(value?.rolcanlogin) && !(value.rolsuper || value.rolcreatedb
            || value.rolcreaterole || value.rolreplication || value.rolbypassrls);
        const privileges = await run('privilegios_rol', cafeteria || operational
            ? 'LOGIN y sin SUPERUSER, CREATEDB, CREATEROLE, REPLICATION ni BYPASSRLS'
            : target === 'mantenimiento' ? 'LOGIN y CREATEDB, sin privilegios elevados ni INHERIT' : 'atributos del rol observados',
        roleSql, [], row => row ?? null, value => {
            if (cafeteria || operational) return allowedRole(value);
            if (target !== 'mantenimiento') return Boolean(value);
            return Boolean(value?.rolcanlogin && value.rolcreatedb)
                && !(value.rolsuper || value.rolcreaterole || value.rolreplication || value.rolbypassrls || value.rolinherit);
        });
        if (target === 'mantenimiento' && priorTemp) {
            await run('temporal_original_ausente', true,
                'SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname=$1) AS ausente',
                [priorTemp], truth);
        }
        if (!operational && !temporary) return;
        const isolated = await run('sin_registro_central', true, registrySql, [], truth);
        const users = await run('usuarios', 'propios >= 1; en cafeteria y temporal, ajenos = 0',
            `SELECT count(*) FILTER (WHERE tenant_id=$1)::int AS propios,
                count(*) FILTER (WHERE tenant_id<>$1)::int AS ajenos,
                count(*) FILTER (WHERE tenant_id IS NULL)::int AS sin_tenant
             FROM public.usuarios`, [tenant?.tenant_id], row => row,
            row => row.propios > 0 && (!(cafeteria || temporary) || row.ajenos === 0),
            !(tenant?.tenant_id && uuid.test(tenant.tenant_id)) && 'Depende del UUID del registro central');
        report(target, 'usuarios_propios', 'cantidad >= 1', users?.propios ?? null,
            users && users.propios > 0, users ? {} : { motivo: 'Depende de usuarios' });
        if (cafeteria || temporary) {
            report(target, 'usuarios_ajenos', 0, users?.ajenos ?? null,
                users && users.ajenos === 0, users ? {} : { motivo: 'Depende de usuarios' });
        }
        const caja = await run('caja_fisica_activa', 'activas >= 1', `SELECT count(*)::int AS total,
             count(*) FILTER (WHERE activa=1)::int AS activas FROM public.cajas_fisicas`,
        [], row => row, row => row.activas > 0);
        report(target, 'tiene_cajas_validacion_basica', 'total >= 1', caja?.total ?? null,
            caja && caja.total > 0, caja ? {} : { motivo: 'Depende de caja_fisica_activa' });
        report(target, 'usuarios_muestreados_validacion_basica', 'entre 1 y 10', users ? Math.min(10, users.propios) : null,
            users && users.propios > 0, users ? {} : { motivo: 'Depende de usuarios' });
        if (cafeteria) {
            const evaluable = registryLinked && identity && tls !== undefined && privileges !== undefined && isolated !== undefined && users;
            const ok = evaluable ? Boolean(baseOk && userOk && sessionOk && tls === true
                && allowedRole(privileges) && isolated && users.ajenos === 0 && users.propios > 0) : null;
            report(target, 'sesion_cafeteria', true, ok, ok,
                evaluable ? {} : { motivo: 'Depende del vínculo registro-secreto, identidad, TLS, privilegios, registro local y usuarios' });
            await run('permisos_caja', 'INSERT en nombre/activa y SELECT en cajas; USAGE o UPDATE en la secuencia si existe',
                `SELECT has_table_privilege('public.cajas_fisicas','SELECT') AS lectura,
                    has_column_privilege('public.cajas_fisicas','nombre','INSERT') AS nombre,
                    has_column_privilege('public.cajas_fisicas','activa','INSERT') AS activa,
                    COALESCE(has_sequence_privilege(pg_get_serial_sequence('public.cajas_fisicas','id'),
                        'USAGE,UPDATE'), true) AS secuencia`,
                [], row => row, row => Object.values(row).every(Boolean));
        }
        if (target === 'verificacion-rds') {
            const evaluable = registryLinked && identity && caja && users;
            const ok = evaluable ? baseOk && caja.activas > 0 && users.propios > 0 : null;
            report(target, 'lectura_segundo_tenant_actual', true, ok, ok,
                evaluable ? {} : { motivo: 'Depende del vínculo registro-secreto, identidad_efectiva, caja_fisica_activa y usuarios' });
        }
        const history = await run('historial_1_a_9', [1,2,3,4,5,6,7,8,9], `SELECT count(*)::integer AS migraciones,
            COALESCE(array_agg(version ORDER BY version), ARRAY[]::integer[]) AS versiones,
            COALESCE(array_agg(version ORDER BY version)=ARRAY[1,2,3,4,5,6,7,8,9], false) AS exacto
            FROM public.schema_migrations`, [], row => row, row => row.exacto);
        report(target, 'migraciones_validacion_basica', 'cantidad >= 1', history?.migraciones ?? null,
            history && history.migraciones > 0, history ? {} : { motivo: 'Depende de historial_1_a_9' });
        const products = await run('existe_productos', true, kindSql, ['public.productos'], truth);
        const settings = await run('existe_configuracion', true, kindSql, ['public.configuracion_negocio'], truth);
        const removed = [];
        for (const table of ['movimientos_productos_directos', 'producto_lotes']) {
            removed.push(await run('sin_' + table, true, 'SELECT to_regclass($1) IS NULL AS ausente', ['public.' + table], truth));
        }
        const stock = await run('columnas_stock_legacy', 0, legacySql,
            ['public.productos', ['stock', 'stock_minimo', 'fecha_vencimiento']], truth, count => count === 0);
        const config = await run('columnas_config_legacy', 0, legacySql,
            ['public.configuracion_negocio', ['usa_stock_directo']], truth, count => count === 0);
        const check = await run('check_tipos_v9', true, typesSql, [], truth);
        const direct = await run('productos_directos', 0, "SELECT count(*)::integer AS cantidad FROM public.productos WHERE tipo_inventario='directo'",
            [], truth, count => count === 0, products !== true && 'Depende de existe_productos, igual que en validarEsquemaV9');
        const conditions = [history?.exacto, products, settings, ...removed,
            stock == null ? null : stock === 0, config == null ? null : config === 0, check,
            direct == null ? null : direct === 0];
        if (temporary) conditions.push(identity && baseOk, identity && identity.oid === expectedOid);
        const v9 = conditions.includes(false) ? false : conditions.every(value => value === true) ? true : null;
        report(target, temporary ? 'validarEsquemaV9' : 'estructura_v9_actual', true, v9, v9,
            v9 == null ? { motivo: 'Depende de las condiciones v9 sin observación válida' } : {});
    } finally {
        if (client) {
            await client.query('ROLLBACK').catch(() => {});
            await client.end().catch(() => {});
        }
    }
}

async function inspectControl(rawUrl, host, target = 'control_plane') {
    let client;
    await observe(target, 'conexion_lectura', 'control_plane con TLS y READ ONLY', async () => {
        client = await connect(rawUrl, host, 'control_plane', 'posadmin', false);
        return true;
    });
    const bySlug = new Map();
    let searched;
    try {
        await observe(target, 'identidad_efectiva', 'control_plane y rol posadmin', async () => {
            if (!client) throw unavailable('Depende de conexion_lectura');
            const { rows: [row] } = await client.query(identitySql);
            return { base: safe(row.base), rol: safe(row.rol), sesion: safe(row.sesion) };
        }, row => row.base === 'control_plane' && row.rol === 'posadmin' && row.sesion === row.rol);
        searched = await observe(target, 'registro_central', 'public.control_tenants accesible', async () => {
            if (!client) throw unavailable('Depende de conexion_lectura');
            const { rows } = await client.query(`SELECT t.slug, t.tenant_id, t.database_name,
                t.database_secret_ref, t.estado, t.schema_version,
                (SELECT count(*)::int FROM public.control_tenants WHERE database_name=t.database_name) AS registros_base
                FROM public.control_tenants t WHERE t.slug=ANY($1::text[])`, [tenants.map(entry => entry[0])]);
            for (const row of rows) bySlug.set(row.slug, row);
            return { filas: rows.length };
        }, () => true);
    } finally {
        if (client) {
            await client.query('ROLLBACK').catch(() => {});
            await client.end().catch(() => {});
        }
    }
    return { bySlug, searched: Boolean(searched) };
}

async function inspectDeployment(cluster, backupDefinition) {
    async function outputs(stack) {
        const { Stacks: [result] } = await aws('cloudformation', 'describe-stacks', '--stack-name', stack);
        return Object.fromEntries(result.Outputs.map(row => [row.OutputKey, row.OutputValue]));
    }
    await Promise.all([
        observe('AWS/CloudFormation', 'salidas_ecs', 'clúster y revisiones del ensayo coinciden con las salidas', async () => {
            const values = await outputs('ProgramaCajasEcsDev');
            return { cluster: cluster.endsWith('/' + values.ClusterName), respaldo: values.BackupTaskDefinitionArn === backupDefinition,
                restore: values.RestoreTaskDefinitionArn === restoreDefinition };
        }, value => Object.values(value).every(Boolean)),
        observe('AWS/EC2', 'red_ensayo', 'VPC, SG y al menos una subred pública disponible en la VPC', async () => {
            const { VpcId: vpc, ApplicationSecurityGroupId: sg } = await outputs('ProgramaCajasNetworkDev');
            if (!/^vpc-[a-f0-9]+$/.test(vpc) || !/^sg-[a-f0-9]+$/.test(sg)) {
                return { identificadores: false, subredes: null };
            }
            const { Subnets } = await aws('ec2', 'describe-subnets', '--filters', 'Name=vpc-id,Values=' + vpc,
                'Name=tag:aws-cdk:subnet-type,Values=Public', 'Name=state,Values=available');
            return { identificadores: true, subredes: Subnets.length,
                subredes_correctas: Subnets.every(item => item.VpcId === vpc && item.State === 'available'
                    && /^subnet-[a-f0-9]+$/.test(item.SubnetId)) };
        }, value => value.identificadores && value.subredes > 0 && value.subredes_correctas)
    ]);
}

async function readLog(task) {
    const events = [];
    let token;
    for (let i = 0; i < 12; i += 1) {
        const page = await aws('logs', 'get-log-events', '--log-group-name', logGroup,
            '--log-stream-name', 'app/App/' + task, '--start-from-head', '--no-paginate',
            ...(token ? ['--next-token', token] : []));
        for (const { message } of page.events) {
            try {
                const event = JSON.parse(message);
                if (event && typeof event === 'object') events.push(event);
            } catch {
                // La aplicación también puede emitir líneas ajenas al ensayo.
            }
        }
        if (page.nextForwardToken === token) return events;
        token = page.nextForwardToken;
    }
    throw unavailable('Lectura histórica incompleta por límite de páginas');
}

async function historical(task, label, cluster) {
    const target = 'historico/' + label;
    await observe(target, 'tarea_ecs', 'tarea exacta, contenedor App y estado terminal', async () => {
        const response = await aws('ecs', 'describe-tasks', '--cluster', cluster, '--tasks', task);
        const result = response.tasks?.find(item => item.taskArn?.endsWith('/' + task));
        if (!result) throw unavailable('ECS no devolvió la tarea histórica');
        const container = result.containers?.find(item => item.name === 'App');
        return {
            tarea: task, detenida: result.lastStatus === 'STOPPED',
            revision_restore_r5: result.taskDefinitionArn === restoreDefinition,
            digest: safe(container?.imageDigest, /^sha256:[a-f0-9]{64}$/),
            salida: Number.isInteger(container?.exitCode) ? container.exitCode : null
        };
    }, value => value.detenida && value.salida != null);
    let events;
    await observe(target, 'lectura_cloudwatch', 'stream exacto y eventos JSON', async () => {
        events = await readLog(task);
        return { cantidad: events.length };
    }, () => true);
    return events;
}

function historicalControls(target, events, key, versionId) {
    const pick = name => events?.find(event => event.evento === name);
    const assertEvent = (name, expected, observed, ok) => report(target, name, expected, observed ?? null, ok,
        ok == null ? { motivo: 'Sin observación histórica de este control' } : {});
    const dump = pick('dump_verificado');
    const sameDump = dump ? dump.key === key && dump.versionId === versionId : null;
    assertEvent('dump_verificado', 'clave y versión exactas con SHA-256 validado', sameDump, sameDump);
    for (const phase of ['antes', 'durante', 'despues', 'despues_de_eliminar']) {
        const readings = events?.filter(event => event.evento === 'lectura_segundo_tenant' && event.fase === phase);
        const values = readings?.length ? { lecturas: readings.length, correctas: readings.filter(event => event.estado === 'ok').length } : null;
        assertEvent('lectura_segundo_tenant_' + phase, 'todas las lecturas observadas OK', values,
            values && values.lecturas === values.correctas);
    }
    const restore = pick('pg_restore_fin');
    assertEvent('pg_restore_fin', true, restore && restore.estado === 'ok', restore ? restore.estado === 'ok' : null);
    const overlapping = pick('lecturas_solapadas')?.cantidad;
    assertEvent('lecturas_solapadas', 'cantidad >= 1', Number.isInteger(overlapping) ? overlapping : null,
        Number.isInteger(overlapping) ? overlapping >= 1 : null);
    const basic = pick('validacion_basica_restaurada');
    const basicConditions = {
        base_correcta: [true, value => value === true],
        sin_registro_central: [true, value => value === true],
        migraciones: ['cantidad >= 1', value => Number.isInteger(value) && value > 0],
        tiene_cajas: [true, value => value === true],
        usuarios_ajenos: [false, value => value === false],
        usuarios_muestreados: ['entre 1 y 10', value => Number.isInteger(value) && value >= 1 && value <= 10]
    };
    for (const [field, [expected, check]] of Object.entries(basicConditions)) {
        const value = basic?.[field];
        const valid = typeof value === 'boolean' || Number.isInteger(value);
        assertEvent('validacion_basica_' + field, expected, valid ? value : null, valid ? check(value) : null);
    }
    const v9 = pick('esquema_v9_verificado');
    assertEvent('esquema_v9_verificado', true, v9 && v9.estado === 'ok', v9 ? v9.estado === 'ok' : null);
    const dropped = pick('temporal_eliminada');
    const destination = dropped ? { base: safe(dropped.destino, tempName), oid: oid(dropped.oid) } : null;
    assertEvent('temporal_eliminada', 'borrado registrado con nombre y OID', destination,
        destination && Boolean(destination.base && destination.oid));
    const sameDestination = v9 && destination ? destination.base === v9.destino && destination.oid === oid(v9.oid) : null;
    assertEvent('mismo_destino_v9_y_borrado', true, sameDestination, sameDestination);
    const failure = pick('ensayo_fallido');
    const basicFailed = failure?.motivo === 'La base restaurada no pasó la verificación de esquema y datos de cafeteria.';
    assertEvent('validacion_basica_restaurada', true, basicFailed ? false : pick('restauracion_verificada') ? true : null,
        basicFailed ? false : pick('restauracion_verificada') ? true : null);
    return destination;
}

async function main() {
    if (process.cwd() !== root || !/microsoft/i.test(execFileSync('uname', ['-sr'], { encoding: 'utf8' }))) {
        throw unavailable('Se requiere el workspace autorizado en WSL');
    }
    if (!process.env.AWS_PROFILE || ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
        'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI']
        .some(name => process.env[name])) throw unavailable('Se requiere un perfil AWS sin credenciales exportadas');
    process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = 'true';
    process.env.AWS_CLI_AUTO_PROMPT = 'off';
    process.env.AWS_MAX_ATTEMPTS = '1';
    process.env.AWS_PAGER = '';

    const journal = join(__dirname, '.diagnostico-restore-' + original);
    const repair = join(__dirname, '.reparar-ensayo-cafeteria');
    const [key, versionId] = readFileSync(join(journal, 'dump'), 'utf8').trimEnd().split('\n');
    const diagTask = readFileSync(join(journal, 'tarea'), 'utf8').trim();
    const repairTask = readFileSync(join(repair, 'tarea-backup-reintento'), 'utf8').trim().split('/').at(-1);
    const firstRepair = readFileSync(join(repair, 'tarea-backup'), 'utf8').trim().split('/').at(-1);
    const cluster = readFileSync(join(repair, 'cluster'), 'utf8').trim();
    const backupDefinition = readFileSync(join(repair, 'backup'), 'utf8').trim();
    if (!validKey.test(key) || !validVersion.test(versionId ?? '') || versionId === 'null'
            || ![diagTask, repairTask, firstRepair].every(id => /^[a-f0-9]{32}$/.test(id))) {
        throw unavailable('El journal no identifica de forma segura el dump y las tareas');
    }
    const awsOnly = process.argv.length === 3 && process.argv[2] === '--aws-only';
    const [baseTemp, oidTemp] = process.argv.slice(2);
    if (!awsOnly && process.argv.length !== 2 && (process.argv.length !== 4 || !tempName.test(baseTemp ?? '') || !oid(oidTemp))) {
        throw unavailable('La temporal opcional requiere nombre restore_cafeteria y OID previamente acreditado');
    }
    const docker = await observe('WSL', 'docker_info', true, async () => {
        await exec('docker', ['info'], { timeout: 10000 });
        return true;
    });
    const identity = await observe('AWS', 'identidad_proyecto', project, async () => {
        const result = await aws('sts', 'get-caller-identity');
        return safe(result.Account, /^\d{12}$/);
    }, value => value === project);
    if (identity !== project || docker !== true) throw unavailable('Preflight WSL o identidad del proyecto sin confirmar');
    if (!awsOnly) await observe('WSL', 'ca_rds', 'PG_SSL_CA apunta a un archivo PEM legible', async () => {
        if (!process.env.PG_SSL_CA) throw unavailable('Falta PG_SSL_CA con el CA de RDS');
        return readFileSync(process.env.PG_SSL_CA, 'utf8').includes('-----BEGIN CERTIFICATE-----');
    });

    const config = { region, profile: process.env.AWS_PROFILE, maxAttempts: 1, ignoreConfiguredEndpointUrls: true };
    const sm = new SecretsManagerClient(config);
    const s3 = new S3Client(config);
    try {
        let host;
        const [rds, definitions, initial, diagnostic, repairPrevious, repairRecent] = await Promise.all([
            observe('AWS/RDS', 'instancia_destino', 'programa-cajas-dev-db privado, postgres, available y puerto 5432', async () => {
                const { DBInstances: [db] } = await aws('rds', 'describe-db-instances', '--db-instance-identifier', 'programa-cajas-dev-db');
                const instance = db?.DBInstanceArn === 'arn:aws:rds:' + region + ':' + project + ':db:programa-cajas-dev-db';
                if (instance && /^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(db.Endpoint?.Address)) {
                    host = db.Endpoint.Address;
                }
                return { instancia_correcta: instance, endpoint_confirmado: Boolean(host), privada: db?.PubliclyAccessible === false,
                    disponible: db?.DBInstanceStatus === 'available', postgres: db?.Engine === 'postgres', puerto_correcto: db?.Endpoint?.Port === 5432 };
            }, result => Object.values(result).every(Boolean)),
            Promise.all([['backup', backupDefinition], ['restore', restoreDefinition]].map(async ([job, revision]) => {
                let refs = {};
                await observe('AWS/ECS/' + job, 'definicion', 'revisión del journal, activa, Fargate y configuración del ensayo', async () => {
                    const { taskDefinition: task } = await aws('ecs', 'describe-task-definition', '--task-definition', revision);
                    const [app] = task.containerDefinitions;
                    const injected = Object.fromEntries((app.secrets ?? []).map(entry => [entry.name, entry.valueFrom]));
                    function fieldRef(key, secretName, field) {
                        const suffix = ':' + field + '::';
                        const value = injected[key];
                        return value?.endsWith(suffix) ? reference(secretName, value.slice(0, -suffix.length)) : null;
                    }
                    refs = { control: fieldRef('CONTROL_DATABASE_URL', 'app', 'CONTROL_DATABASE_URL'),
                        mantenimiento: fieldRef('RESTORE_DATABASE_URL', 'restore-admin', 'connectionString') };
                    return { revision_correcta: task.taskDefinitionArn === revision, activa: task.status === 'ACTIVE',
                        fargate: task.requiresCompatibilities.includes('FARGATE'),
                        contenedor_correcto: task.containerDefinitions.length === 1 && app.name === 'App' && !app.entryPoint?.length,
                        comando_correcto: app.command?.join(' ') === 'node scripts/' + job + '-postgres.js',
                        imagen_correcta: app.image === project + '.dkr.ecr.' + region + '.amazonaws.com/programa-cajas:v3.5.8',
                        bucket_correcto: (app.environment ?? []).some(entry => entry.name === 'BACKUP_S3_BUCKET' && entry.value === bucket),
                        log_correcto: app.logConfiguration?.logDriver === 'awslogs' && app.logConfiguration.options['awslogs-group'] === logGroup
                            && app.logConfiguration.options['awslogs-stream-prefix'] === 'app'
                            && app.logConfiguration.options['awslogs-region'] === region,
                        referencias_correctas: Boolean(refs.control && (job === 'backup' || refs.mantenimiento)),
                        referencia_control: refs.control, referencia_mantenimiento: refs.mantenimiento };
                }, value => Object.entries(value).filter(([key]) => !key.startsWith('referencia_')).every(([, flag]) => flag));
                return refs;
            })),
            historical(original, 'restore_original', cluster),
            historical(diagTask, 'restore_diagnostico', cluster),
            historical(firstRepair, 'reparacion_inicial', cluster),
            historical(repairTask, 'reparacion_sesion', cluster),
            observe('AWS/S3', 'dump_original', 'versión exacta y SHA-256 del cuerpo verificado', async () => {
                const item = await s3.send(new GetObjectCommand({
                    Bucket: bucket, ExpectedBucketOwner: project, Key: key, VersionId: versionId, ChecksumMode: 'ENABLED'
                }), { abortSignal: AbortSignal.timeout(25000) });
                const hash = createHash('sha256');
                let bytes = 0;
                for await (const chunk of item.Body) {
                    hash.update(chunk);
                    bytes += chunk.length;
                }
                return { bucket, clave: key, version: versionId, version_exacta: item.VersionId === versionId,
                    sha256_correcto: hash.digest('base64') === item.ChecksumSHA256, bytes };
            }, value => value.version_exacta && value.sha256_correcto && value.bytes > 0),
            inspectDeployment(cluster, backupDefinition)
        ]);

        const initialTemp = historicalControls('historico/restore_original', initial, key, versionId);
        historicalControls('historico/restore_diagnostico', diagnostic, key, versionId);
        for (const [target, events] of [
            ['historico/reparacion_inicial', repairPrevious], ['historico/reparacion_sesion', repairRecent]
        ]) {
            const known = ['resolver_cafeteria', 'entorno_backup', 'registro_cafeteria', 'exclusividad_cafeteria',
                'leer_secreto_cafeteria', 'destino_conexion_cafeteria', 'parametros_conexion_cafeteria',
                'conexion_tls_cafeteria', 'sesion_cafeteria', 'transaccion_caja', 'respaldo_cafeteria'];
            const step = events?.find(event => event.evento === 'reparacion_fallida')?.paso;
            const confirmed = events?.find(event => event.evento === 'caja_cafeteria_confirmada');
            report(target, 'reparacion', 'confirmación de caja y respaldo correcto', {
                paso_fallido: known.includes(step) ? step : null,
                caja_confirmada: Boolean(confirmed),
                backup_confirmado: events?.some(event => event.tenant === 'cafeteria' && event.estado === 'ok') ?? null
            }, step ? false : confirmed && events.some(event => event.tenant === 'cafeteria' && event.estado === 'ok'));
        }
        if (awsOnly) return;
        const [backupRefs, restoreRefs] = definitions;
        const ctlBackup = backupRefs.control ?? prefix + 'app';
        const ctlRestore = restoreRefs.control ?? prefix + 'app';
        const [controlUrl, adminUrl, restoreControlUrl] = await Promise.all([
            readSecret(sm, 'secreto/control_plane', 'app', ctlBackup, 'CONTROL_DATABASE_URL'),
            readSecret(sm, 'secreto/mantenimiento', 'restore-admin', restoreRefs.mantenimiento ?? prefix + 'restore-admin', 'connectionString'),
            ...(ctlBackup !== ctlRestore ? [readSecret(sm, 'secreto/control_plane_restore', 'app', ctlRestore, 'CONTROL_DATABASE_URL')] : [])
        ]);
        report('AWS/ECS', 'misma_referencia_control', true, backupRefs.control && restoreRefs.control
            ? ctlBackup === ctlRestore : null, backupRefs.control && restoreRefs.control ? ctlBackup === ctlRestore : null);
        const [{ bySlug, searched }, altRegistry] = await Promise.all([
            inspectControl(controlUrl, rds && host),
            ...(ctlBackup !== ctlRestore ? [inspectControl(restoreControlUrl, rds && host, 'control_plane/restore')] : [])
        ]);
        if (altRegistry) {
            const observed = searched && altRegistry.searched ? tenants.every(([slug]) => {
                const first = bySlug.get(slug);
                const second = altRegistry.bySlug.get(slug);
                return first && second && ['tenant_id', 'database_name', 'database_secret_ref', 'estado']
                    .every(field => first[field] === second[field]);
            }) : null;
            report('control_plane/restore', 'mismas_filas_que_backup', true, observed, observed);
        }
        const second = bySlug.get('verificacion-rds');
        const cafeteria = bySlug.get('cafeteria');
        report('control_plane', 'bases_registradas_distintas', true,
            cafeteria && second ? cafeteria.database_name !== second.database_name : null,
            searched ? Boolean(cafeteria?.estado === 'activo' && second?.estado === 'activo'
                && cafeteria.database_name !== second.database_name) : null);
        const inspectTenants = tenants.map(async ([slug, db, role]) => {
            const row = bySlug.get(slug);
            const canonical = prefix + 'tenants/' + slug;
            const ref = reference(canonical, row?.database_secret_ref);
            const registrado = row ? { base: safe(row.database_name), tenant_id: safe(row.tenant_id, uuid),
                referencia: ref, activo: row.estado === 'activo',
                version_registrada: Number.isInteger(row.schema_version) ? row.schema_version : null,
                registros_base: row.registros_base } : null;
            report('control_plane/' + slug, 'registro', 'activo, UUID y referencia esperados, base canónica y exclusiva', registrado,
                searched ? Boolean(registrado?.activo && registrado.tenant_id && ref && registrado.base === db && registrado.registros_base === 1) : null,
                registrado ? {} : { motivo: searched ? 'No existe fila para el slug' : 'Depende de registro_central' });
            if (slug === 'verificacion-rds') {
                const expected = readFileSync(join(__dirname, '.alta-verificacion-rds', 'uuid'), 'utf8').trim();
                if (uuid.test(expected)) report('control_plane/' + slug, 'uuid_del_alta', expected,
                    registrado?.tenant_id ?? null, searched ? registrado?.tenant_id === expected : null);
            }
            // El nombre canónico permite verificar el secreto por separado si falla el registro.
            const url = await readSecret(sm, 'secreto/' + slug, canonical, ref ?? canonical);
            report(slug, 'vinculo_registro_secreto', 'database_secret_ref del registro utilizado', Boolean(ref),
                row ? Boolean(ref) : null);
            await inspectDatabase({ target: slug, rawUrl: url, host, db, role, tenant: row,
                cafeteria: slug === 'cafeteria', operational: true,
                registryLinked: Boolean(ref && registrado.activo && registrado.base === db
                    && (slug !== 'cafeteria' || registrado.registros_base === 1)) });
        });
        const historicalTemp = initialTemp?.base;
        const temporary = baseTemp && oidTemp ? { base: baseTemp, oid: oidTemp } : null;
        const inspectTemp = async () => {
            const target = 'temporal';
            if (!temporary) {
                report(target, 'muestra_v9', 'temporal existente y OID acreditado', null, null,
                    { motivo: historicalTemp ? 'El log registra el borrado de la temporal original' : 'Sin temporal y OID acreditados en esta ejecución' });
            }
            let url;
            if (temporary && adminUrl) {
                const parsed = new URL(adminUrl);
                parsed.pathname = '/' + temporary.base;
                parsed.searchParams.delete('dbname');
                url = parsed.href;
            }
            await inspectDatabase({ target, rawUrl: url, host, db: temporary?.base, role: 'programa_cajas_restore',
                tenant: cafeteria, temporary: true, expectedOid: temporary?.oid ?? 'OID acreditado al crear' });
        };
        await Promise.all([...inspectTenants, inspectTemp(),
            inspectDatabase({ target: 'mantenimiento', rawUrl: adminUrl, host, db: 'postgres',
                role: 'programa_cajas_restore', priorTemp: historicalTemp })]);
    } finally {
        sm.destroy();
        s3.destroy();
    }
}

if (require.main === module) {
    main().catch(error => {
        report('sonda', 'ejecucion', 'recolección completada', null, null, reason(error));
        process.exitCode = 1;
    });
}

module.exports = { inspectDatabase, historicalControls, reason };
