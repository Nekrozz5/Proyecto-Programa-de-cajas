const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, unlink, writeFile } = require('node:fs/promises');
const { basename, resolve, join } = require('node:path');
const { PutObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { Client } = require('pg');
const { copiarAlCorte } = require('./recovery-snapshot');
const { obtenerPool, cerrarPoolsPostgres } = require('../database/postgres');
const {
    listarTenantsParaMantenimiento, obtenerPoolTenant, obtenerTenantPorSlug, validarSlug
} = require('../server/tenancy/tenant-registry');
const { configurarResolverSecretsManagerDesdeEntorno } = require('../server/tenancy/aws-secrets-manager');

class ErrorBackup extends Error {}

async function prepararConexion(databaseUrl, directorio) {
    const url = new URL(databaseUrl);
    const conexion = new Client({ connectionString: databaseUrl }).connectionParameters;
    const { database, host, port, user, password } = conexion;
    const env = { ...process.env, PGHOST: host, PGPORT: String(port), PGDATABASE: database, PGUSER: user };
    for (const clave of ['PGPASSWORD', 'PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGREQUIRESSL']) delete env[clave];
    env.PGCONNECT_TIMEOUT = url.searchParams.get('connect_timeout') || env.PGCONNECT_TIMEOUT || '10';
    env.PGSSLMODE = url.searchParams.get('sslmode')
        || (process.env.PG_SSL_CA
            ? 'verify-full'
            : (process.env.PG_SSL === 'true' || url.searchParams.get('ssl') === 'true' ? 'require' : env.PGSSLMODE || 'prefer'));
    if (process.env.PG_SSL_CA) env.PGSSLROOTCERT = process.env.PG_SSL_CA;
    for (const clave of ['sslrootcert', 'sslcert', 'sslkey', 'options', 'application_name']) {
        const valor = url.searchParams.get(clave);
        if (valor !== null) env[clave === 'application_name' ? 'PGAPPNAME' : `PG${clave.toUpperCase()}`] = valor;
    }
    if (password) {
        const campos = [host, port, database, user, password].map(String);
        if (campos.some((campo) => /[\r\n]/.test(campo))) throw new ErrorBackup('La conexión contiene un valor incompatible con pgpass.');
        env.PGPASSFILE = join(directorio, 'pgpass');
        await writeFile(env.PGPASSFILE, campos.map((campo) => campo.replace(/[\\:]/g, '\\$&')).join(':') + '\n', {
            mode: 0o600, flag: 'wx'
        });
    }
    return { env, database, datosSensibles: [databaseUrl, url.username, url.password, host, user, password, env.PGPASSFILE] };
}

function redactarStderrPgDump(stderr, datosSensibles) {
    let texto = stderr;
    for (const valor of [...new Set(datosSensibles.filter(Boolean))].sort((a, b) => b.length - a.length)) {
        texto = texto.replaceAll(valor, '[REDACTADO]');
    }
    texto = texto
        .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[URI REDACTADA]')
        .replace(/\b(?:host|user|username|password|passwd|token|secret|PGHOST|PGUSER|PGPASSWORD|PGPASSFILE)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[CAMPO REDACTADO]')
        .replace(/\b(?:host|user|username)\s+"[^"]*"/gi, '[CAMPO REDACTADO]');
    return Buffer.from(texto.trim()).subarray(0, 2048).toString('utf8');
}

function ejecutarPgDump(archivo, env, datosSensibles, snapshot) {
    return new Promise((resolve, reject) => {
        const proceso = spawn(process.env.PG_DUMP_PATH || 'pg_dump', [
            '--format=custom', '--no-password', ...(snapshot ? ['--snapshot', snapshot] : []), '--file', archivo
        ], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        const partes = [];
        let bytes = 0;
        proceso.stderr.on('data', (bloque) => {
            if (bytes >= 2048) return;
            const parte = bloque.subarray(0, 2048 - bytes);
            partes.push(parte);
            bytes += parte.length;
        });
        proceso.once('error', (error) => reject(new ErrorBackup(error.code === 'ENOENT'
            ? 'pg_dump no está disponible. Agrégalo al PATH o configura PG_DUMP_PATH.'
            : 'No se pudo iniciar pg_dump.')));
        proceso.once('close', (codigo) => {
            if (codigo === 0) resolve();
            else {
                const detalle = redactarStderrPgDump(Buffer.concat(partes).toString('utf8'), datosSensibles);
                reject(new ErrorBackup(`pg_dump no completó el respaldo (código ${codigo ?? 'interrumpido'}).${detalle ? ` ${detalle}` : ''}`));
            }
        });
    });
}

async function podarRespaldos(directorio, prefijo, maximo) {
    const entradas = await readdir(directorio, { withFileTypes: true });
    const archivos = entradas.filter((entrada) => entrada.isFile() && entrada.name.startsWith(prefijo)
        && /^\d{8}T\d{9}Z-[a-f0-9-]{36}\.dump$/.test(entrada.name.slice(prefijo.length)));
    const ordenados = archivos.map(({ name }) => name).sort().reverse();
    for (const archivo of ordenados.slice(maximo)) await unlink(join(directorio, archivo));
}

async function subirRespaldoS3({ cliente, bucket, slug, archivo, metadata }) {
    const control = slug === 'control_plane' && metadata?.version === 'control';
    const prefijo = control ? slug : validarSlug(slug);
    const nombre = basename(archivo);
    const inicio = `caja-backup-${prefijo}-`;
    // El marcador exige inventario en S3, sin alterar el orden cronológico de la retención local.
    const key = `${prefijo}/${metadata && !control ? nombre.replace(inicio, inicio + 's1-') : nombre}`;
    let cuerpo;
    let respuesta;
    let checksum;
    try {
        const { size } = await stat(archivo);
        if (size > 5 * 1024 ** 3) throw new ErrorBackup('El dump supera el límite de 5 GiB de una subida individual a S3.');
        const hash = createHash('sha256');
        for await (const bloque of createReadStream(archivo)) hash.update(bloque);
        checksum = hash.digest('base64');
        cuerpo = createReadStream(archivo);
        respuesta = await cliente.send(new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: cuerpo,
            ContentLength: size,
            ...(metadata && { Metadata: metadata }),
            ServerSideEncryption: 'AES256',
            ChecksumAlgorithm: 'SHA256',
            ChecksumSHA256: checksum
        }));
    } catch (error) {
        if (error instanceof ErrorBackup) throw error;
        throw new ErrorBackup('No se pudo subir el respaldo PostgreSQL a S3.');
    } finally {
        cuerpo?.destroy();
    }
    if (respuesta?.ChecksumSHA256 !== checksum) {
        throw new ErrorBackup('S3 no confirmó el SHA-256 del respaldo PostgreSQL.');
    }
    if (!respuesta.VersionId || respuesta.VersionId === 'null') {
        throw new ErrorBackup('S3 no confirmó una versión del respaldo PostgreSQL.');
    }
    return { key, versionId: respuesta.VersionId };
}

function nuevaEjecucion() {
    return `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID()}`;
}

async function generarRespaldo(tenant, ejecucion) {
    const normalizado = validarSlug(tenant.slug);
    const bucket = process.env.BACKUP_S3_BUCKET?.trim();
    const conservarLocal = !bucket || process.env.BACKUP_KEEP_LOCAL === 'true';
    const region = process.env.AWS_REGION?.trim();
    if (bucket && !region) throw new ErrorBackup('AWS_REGION es obligatoria para respaldar en S3.');
    const pool = await obtenerPoolTenant(tenant);
    if (pool === obtenerPool(process.env.CONTROL_DATABASE_URL)) {
        throw new ErrorBackup('El tenant requiere una base operativa separada del registro de control.');
    }
    const { rows: [base] } = await pool.query(`
        SELECT current_database() AS nombre,
               to_regclass('public.control_tenants') IS NOT NULL AS control,
               EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id <> $1) AS usuarios_ajenos
    `, [tenant.tenant_id]);
    if (base.control || base.usuarios_ajenos || base.nombre !== tenant.database_name) {
        throw new ErrorBackup('La conexión operativa no coincide con el registro del tenant.');
    }
    const maximo = Number(process.env.MAX_BACKUPS_LOCAL ?? 30);
    if (conservarLocal && (!Number.isSafeInteger(maximo) || maximo < 1)) {
        throw new ErrorBackup('MAX_BACKUPS_LOCAL debe ser un entero positivo.');
    }

    const directorio = resolve(process.env.BACKUP_DIR || 'backups');
    await mkdir(directorio, { recursive: true, mode: 0o700 });
    const temporal = await mkdtemp(join(directorio, '.pg-dump-'));
    const prefijo = `caja-backup-${normalizado}-`;
    const nombre = `${prefijo}${ejecucion}.dump`;
    const archivo = join(temporal, nombre);
    const destino = join(directorio, nombre);
    let generado = false;
    let objeto;
    try {
        let dumpUrl = pool.options.connectionString;
        if (process.env.RDS_MASTER_HOST || process.env.RDS_MASTER_USERNAME || process.env.RDS_MASTER_PASSWORD) {
            const host = process.env.RDS_MASTER_HOST;
            const username = process.env.RDS_MASTER_USERNAME;
            const password = process.env.RDS_MASTER_PASSWORD;
            const appUrl = new URL(dumpUrl);
            if (!host || !username || !password || appUrl.hostname !== host ||
                decodeURIComponent(appUrl.pathname.slice(1)) !== base.nombre) {
                throw new ErrorBackup('La conexión de mantenimiento no coincide con la base operativa.');
            }
            const url = new URL('postgresql://localhost');
            url.hostname = host;
            url.port = appUrl.port || '5432';
            url.username = username;
            url.password = password;
            url.pathname = `/${base.nombre}`;
            dumpUrl = url.toString();
        }
        const { env, database, datosSensibles } = await prepararConexion(dumpUrl, temporal);
        if (database !== base.nombre) throw new ErrorBackup('La base de pg_dump no coincide con el registro del tenant.');
        const generar = snapshot => ejecutarPgDump(archivo, env, datosSensibles, snapshot);
        const metadata = bucket ? await copiarAlCorte(obtenerPool(dumpUrl), false, generar) : undefined;
        if (!bucket) await generar();
        if (!(await stat(archivo)).size) throw new ErrorBackup('pg_dump generó un archivo vacío.');
        await chmod(archivo, 0o600);
        generado = true;
        if (bucket) {
            const cliente = new S3Client({ region });
            try {
                const version = await subirRespaldoS3({ cliente, bucket, slug: normalizado, archivo, metadata });
                objeto = { ...version, esquema: metadata.version, corte: metadata.corte };
            } finally {
                cliente.destroy();
            }
        }
    } finally {
        try {
            if (generado && (conservarLocal || !objeto)) await rename(archivo, destino);
        } finally {
            await rm(temporal, { recursive: true, force: true });
        }
    }
    if (conservarLocal) {
        try {
            await podarRespaldos(directorio, prefijo, maximo);
        } catch {
            console.warn(`[${normalizado}] No se completó la retención local.`);
        }
    }

    const control = obtenerPool(process.env.CONTROL_DATABASE_URL);
    const { rowCount } = await control.query(`
        UPDATE control_tenants
        SET ultimo_backup_exitoso = CURRENT_TIMESTAMP,
            actualizado_en = CURRENT_TIMESTAMP
        WHERE tenant_id = $1 AND slug = $2 AND database_name = $3
    `, [tenant.tenant_id, normalizado, base.nombre]);
    if (rowCount !== 1) throw new ErrorBackup('El registro del tenant cambió durante el respaldo.');
    return { archivo: conservarLocal ? destino : null, objeto };
}

async function buscarTenant(slug) {
    const tenant = await obtenerTenantPorSlug(slug);
    if (!tenant) throw new ErrorBackup('El tenant solicitado debe estar registrado y activo.');
    return tenant;
}

async function respaldarTenant(slug) {
    const { archivo } = await generarRespaldo(await buscarTenant(slug), nuevaEjecucion());
    return archivo;
}

async function ejecutarRespaldos(argumento) {
    const todos = argumento === '--all';
    if (todos && !process.env.BACKUP_S3_BUCKET?.trim()) {
        throw new ErrorBackup('El respaldo de todos los tenants requiere BACKUP_S3_BUCKET.');
    }
    const ejecucion = nuevaEjecucion();
    const tenants = todos
        ? await listarTenantsParaMantenimiento(argumento)
        : [await buscarTenant(validarSlug(argumento))];
    if (!tenants.length) throw new ErrorBackup('El registro no contiene bases operativas para respaldar.');

    let exitosos = 0;
    for (const tenant of tenants) {
        let slug = '(slug inválido)';
        try {
            slug = validarSlug(tenant.slug);
            const { archivo, objeto } = await generarRespaldo(tenant, ejecucion);
            console.log(JSON.stringify({
                ejecucion, tenant: slug, estado: 'ok',
                ...(objeto || { archivo: basename(archivo) })
            }));
            exitosos += 1;
        } catch (error) {
            const codigo = ['EACCES', 'ENOENT', 'EPERM', 'ENOTDIR', 'EROFS', 'ENOSPC', '42501'].includes(error?.code)
                ? error.code : undefined;
            console.error(JSON.stringify({
                ejecucion, tenant: slug, estado: 'error',
                motivo: error instanceof ErrorBackup ? error.message : 'Falló el respaldo PostgreSQL.',
                ...(codigo ? { codigo } : {})
            }));
        }
    }
    console.log(JSON.stringify({ ejecucion, total: tenants.length, exitosos, fallidos: tenants.length - exitosos }));
    if (exitosos !== tenants.length) process.exitCode = 1;
}

if (require.main === module) {
    if (process.argv.length !== 3) {
        console.error('Uso: npm run backup -- <slug|--all>');
        process.exitCode = 1;
    } else {
        Promise.resolve().then(() => {
            configurarResolverSecretsManagerDesdeEntorno();
            return ejecutarRespaldos(process.argv[2]);
        })
            .finally(cerrarPoolsPostgres)
            .catch((error) => {
                console.error(error instanceof ErrorBackup ? error.message : 'No se pudo generar el respaldo PostgreSQL.');
                process.exitCode = 1;
            });
    }
}

module.exports = { prepararConexion, ejecutarPgDump, respaldarTenant, subirRespaldoS3, ejecutarRespaldos };
