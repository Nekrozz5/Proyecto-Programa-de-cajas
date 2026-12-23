/** Reconstruye exclusivamente negocio_001 en PostgreSQL local y prepara Factura.bo mock. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { cerrarPoolsPostgres } = require('../database/postgres');
const { provisionarTenant } = require('../database/provisionar-tenant');
const { sembrarCafeteria } = require('./seed_cafeteria');

const BASE = 'negocio_001';
const SLUG = 'cafeteria';

function urlLocal(nombre, texto, baseEsperada) {
    const url = new URL(texto || '');
    if (url.protocol !== 'postgresql:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
        decodeURIComponent(url.pathname.slice(1)) !== baseEsperada) {
        throw new Error(`${nombre} debe apuntar a ${baseEsperada} en PostgreSQL local.`);
    }
    return url;
}

function guardarEnvLocal(clave, valor) {
    const archivo = path.resolve(process.cwd(), '.env.local');
    const lineas = fs.readFileSync(archivo, 'utf8').split(/\r?\n/);
    const posicion = lineas.findIndex((linea) => linea.startsWith(`${clave}=`));
    const linea = `${clave}=${valor}`;
    if (posicion < 0) lineas.push(linea);
    else lineas[posicion] = linea;
    fs.writeFileSync(archivo, lineas.join('\n'), { mode: 0o600 });
    fs.chmodSync(archivo, 0o600);
    process.env[clave] = valor;
}

async function leerCuentaMock() {
    if (!process.env.FACTURABO_SANDBOX_API_KEY) throw new Error('Falta la clave sandbox en .env.local.');
    const respuesta = await fetch('https://apisandbox.factura.bo/v1/cuenta', {
        headers: { 'X-API-KEY': process.env.FACTURABO_SANDBOX_API_KEY },
        signal: AbortSignal.timeout(10000), cache: 'no-store'
    });
    const cuerpo = await respuesta.json();
    const cuenta = cuerpo.datos || {};
    if (!respuesta.ok || !cuerpo.ok || cuenta.entorno !== 'mock' || cuenta.es_prueba !== true ||
        !/^\d{5,15}$/.test(String(cuenta.nit || ''))) {
        throw new Error('La clave no corresponde a una cuenta mock de Factura.bo sandbox.');
    }
    return cuenta;
}

function respaldar(url) {
    const carpeta = path.resolve(process.cwd(), 'backups');
    fs.mkdirSync(carpeta, { recursive: true, mode: 0o700 });
    const marca = new Date().toISOString().replace(/[:.]/g, '-');
    const archivo = path.join(carpeta, `negocio_001-antes-v12-${marca}.dump`);
    const resultado = spawnSync('pg_dump', ['-Fc', '-f', archivo, '-h', url.hostname,
        '-p', url.port || '5432', '-U', decodeURIComponent(url.username), BASE], {
        env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) }, encoding: 'utf8'
    });
    if (resultado.status !== 0) throw new Error('Falló el respaldo local; no se reescribió la base.');
    fs.chmodSync(archivo, 0o600);
    return archivo;
}

async function ejecutar() {
    if (!process.argv.includes('--confirmar-negocio-001')) {
        throw new Error('Uso: node --env-file-if-exists=.env.local scripts/recrear-cafeteria-local.js --confirmar-negocio-001');
    }
    if (process.env.TENANT_HOST_SUFFIX !== 'localhost') throw new Error('Solo se permite TENANT_HOST_SUFFIX=localhost.');
    const urlTenant = urlLocal('TENANT_DATABASE_URL', process.env.TENANT_DATABASE_URL, BASE);
    urlLocal('CONTROL_DATABASE_URL', process.env.CONTROL_DATABASE_URL, 'control_plane');
    const urlMantenimiento = urlLocal('POSTGRES_TEST_URL', process.env.POSTGRES_TEST_URL, 'postgres');
    const mapa = JSON.parse(process.env.TENANT_DATABASE_URLS_JSON || '{}');
    urlLocal('TENANT_DATABASE_URLS_JSON.cafeteria', mapa[SLUG], BASE);
    const cuenta = await leerCuentaMock();
    const control = new Client({ connectionString: process.env.CONTROL_DATABASE_URL });
    const admin = new Client({ connectionString: urlMantenimiento.toString() });
    await control.connect();
    await admin.connect();
    try {
        const { rows: tenants } = await control.query(
            'SELECT tenant_id, slug, database_name FROM control_tenants WHERE database_name = $1', [BASE]);
        if (tenants.length !== 1 || tenants[0].slug !== SLUG) throw new Error('La base está asociada a otro tenant; cancelado.');
        const { rows: [conexion] } = await admin.query(
            "SELECT current_database() AS db, inet_server_addr()::text AS ip");
        if (conexion.db !== 'postgres' || !['127.0.0.1/32', '::1/128', '127.0.0.1', '::1'].includes(conexion.ip)) {
            throw new Error('La conexión de mantenimiento no es PostgreSQL local.');
        }
        const respaldo = respaldar(urlTenant);
        if (!process.env.CAFETERIA_SEED_PASSWORD) {
            guardarEnvLocal('CAFETERIA_SEED_PASSWORD', crypto.randomBytes(18).toString('base64url'));
        }
        if (!process.env.CAFETERIA_SEED_PIN) {
            guardarEnvLocal('CAFETERIA_SEED_PIN', String(crypto.randomInt(1000, 10000)));
        }

        await admin.query(`DROP DATABASE ${BASE} WITH (FORCE)`);
        await admin.query(`CREATE DATABASE ${BASE} TEMPLATE template0`);
        await control.query(`UPDATE control_tenants SET schema_version = 0, estado = 'activo',
            base_oid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = $2),
            generacion_acceso = gen_random_uuid(),
            ultimo_error_provisionamiento = NULL WHERE tenant_id = $1`, [tenants[0].tenant_id, BASE]);
        await provisionarTenant(SLUG);
        await sembrarCafeteria();

        const tenant = new Client({ connectionString: urlTenant.toString() });
        await tenant.connect();
        try {
            await tenant.query('BEGIN');
            await tenant.query(`UPDATE configuracion_negocio SET nit_negocio = $1,
                proveedor_fiscal = 'facturabo', proveedor_fiscal_habilitado = TRUE,
                modalidad_fiscal_autorizada = TRUE, actividad_economica_sin = '620000',
                sucursal_fiscal = 0, punto_venta_fiscal = 0 WHERE id = 1`, [String(cuenta.nit)]);
            await tenant.query(`INSERT INTO productos (nombre, precio, costo, categoria, unidad_medida,
                tipo_inventario, codigo_producto_fiscal, codigo_sin, unidad_medida_sin)
                VALUES ('Servicio de prueba API sandbox (sin valor fiscal)', 10, 0, 'Pruebas', 'unidades',
                    'libre', 'TEST-SANDBOX-001', 83141, 58)`);
            await tenant.query('COMMIT');
            const { rows: [verificacion] } = await tenant.query(`SELECT
                (SELECT max(version) FROM schema_migrations) AS version,
                (SELECT count(*) FROM solicitudes_fiscales WHERE estado = 'emitida') AS facturas_reales,
                (SELECT count(*) FROM solicitudes_fiscales WHERE estado = 'pendiente') AS solicitudes_pendientes,
                (SELECT count(*) FROM productos WHERE codigo_producto_fiscal = 'TEST-SANDBOX-001') AS productos_prueba`);
            if (Number(verificacion.version) !== 12 || Number(verificacion.facturas_reales) !== 0 ||
                Number(verificacion.productos_prueba) !== 1) throw new Error('La verificación local posterior al seed falló.');
            guardarEnvLocal('FACTURABO_MOCK_LOCAL_ENABLED', '1');
            console.log(JSON.stringify({ base: BASE, version: verificacion.version,
                solicitudesPendientes: Number(verificacion.solicitudes_pendientes),
                facturasReales: Number(verificacion.facturas_reales), respaldo,
                sandbox: 'mock local habilitado; sin emisión durante la reconstrucción' }));
        } catch (error) {
            await tenant.query('ROLLBACK').catch(() => {});
            throw error;
        } finally { await tenant.end(); }
    } finally { await admin.end(); await control.end(); await cerrarPoolsPostgres(); }
}

ejecutar().catch((error) => { console.error(error.message); process.exitCode = 1; });
