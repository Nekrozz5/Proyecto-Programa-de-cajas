const fs = require('node:fs');
const path = require('node:path');
const { cerrarPoolsPostgres, obtenerPool } = require('../database/postgres');
const { provisionarTenant } = require('../database/provisionar-tenant');
const { motivoPasswordDeveloperInvalida } = require('../server/lib/secretos');
const { crearTenant } = require('../server/tenancy/tenant-registry');
const { sembrarCafeteria, validarConfiguracionFixture, validarUrlControlSeed } = require('./seed_cafeteria');

const DEMO_SLUG = 'demo';
const DEMO_DATABASE = 'negocio_demo';

function urlParaBase(urlTexto, database) {
    const url = new URL(urlTexto);
    url.pathname = `/${database}`;
    return url.toString();
}

async function crearBaseDemoSiNoExiste(controlUrl, databaseName) {
    const admin = obtenerPool(urlParaBase(controlUrl, 'postgres'));
    const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
    if (!rows.length) {
        await admin.query(`CREATE DATABASE "${databaseName}"`);
        console.log(`Base de demostración creada: ${databaseName}`);
    } else {
        console.log(`Base de demostración existente: ${databaseName}`);
    }
}

async function prepararTenantDemo(controlUrl, databaseName) {
    const control = obtenerPool(controlUrl);
    const { rows: [existente] } = await control.query(
        'SELECT database_name FROM control_tenants WHERE slug = $1',
        [DEMO_SLUG]
    );
    if (existente && existente.database_name !== databaseName) {
        throw new Error('El tenant demo está registrado con otra base operativa.');
    }
    await crearBaseDemoSiNoExiste(controlUrl, databaseName);
    if (existente) {
        console.log('Tenant demo ya registrado; se conservará sin modificarlo.');
        return;
    }

    await crearTenant({ nombre: 'Negocio Demo', slug: DEMO_SLUG, databaseName });
    console.log('Tenant demo registrado en el registro de control.');
}

function prepararResolverDemo(urlDemo) {
    let mapa;
    try {
        mapa = JSON.parse(process.env.TENANT_DATABASE_URLS_JSON || '{}');
    } catch {
        throw new Error('TENANT_DATABASE_URLS_JSON no contiene JSON válido.');
    }
    if (!mapa || typeof mapa !== 'object' || Array.isArray(mapa)) {
        throw new Error('TENANT_DATABASE_URLS_JSON debe contener un mapa de conexiones.');
    }
    mapa[DEMO_SLUG] = urlDemo;
    return JSON.stringify(mapa);
}

function guardarResolverDemo(resolver) {
    const archivo = path.resolve(process.cwd(), '.env.local');
    if (!fs.existsSync(archivo)) return;

    const contenido = fs.readFileSync(archivo, 'utf8');
    const lineas = contenido.split(/\r?\n/);
    const indice = lineas.findIndex((linea) => linea.startsWith('TENANT_DATABASE_URLS_JSON='));
    const lineaNueva = `TENANT_DATABASE_URLS_JSON=${resolver}`;

    if (indice >= 0) lineas[indice] = lineaNueva;
    else lineas.push(lineaNueva);

    fs.writeFileSync(archivo, lineas.join('\n'), 'utf8');
    console.log('Resolver demo guardado en .env.local. Reinicia Next.js para cargarlo.');
}

async function sembrarDemo({ databaseName = DEMO_DATABASE, soloConfigurar = false } = {}) {
    if (typeof databaseName !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(databaseName)) {
        throw new Error('El nombre de la base demo debe ser un identificador PostgreSQL válido.');
    }
    const controlUrl = validarUrlControlSeed();
    const urlDemo = urlParaBase(controlUrl, databaseName);
    if (decodeURIComponent(new URL(controlUrl).pathname) === `/${databaseName}`) {
        throw new Error('La base demo debe ser distinta de CONTROL_DATABASE_URL.');
    }
    const resolver = prepararResolverDemo(urlDemo);
    if (soloConfigurar) {
        guardarResolverDemo(resolver);
        return;
    }

    const credenciales = { password: process.env.DEMO_SEED_PASSWORD, pin: process.env.DEMO_SEED_PIN };
    validarConfiguracionFixture(credenciales, 'DEMO');
    const motivo = motivoPasswordDeveloperInvalida(process.env.DEVELOPER_PASSWORD);
    if (motivo) throw new Error(motivo);

    await prepararTenantDemo(controlUrl, databaseName);
    process.env.TENANT_DATABASE_URLS_JSON = resolver;

    await provisionarTenant(DEMO_SLUG);
    await sembrarCafeteria({ slug: DEMO_SLUG, ...credenciales, prefijo: 'DEMO' });
    guardarResolverDemo(resolver);
    console.log('Base demo cargada. Ábrela en http://demo.localhost:3000');
}

if (require.main === module) {
    sembrarDemo({ soloConfigurar: process.argv.includes('--configure-only') })
        .finally(cerrarPoolsPostgres)
        .catch((error) => {
            console.error(error.message);
            process.exitCode = 1;
        });
}

module.exports = { sembrarDemo };
