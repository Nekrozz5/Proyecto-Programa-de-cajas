const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { conBasesPostgres } = require('../postgres-fixture');
const { VERSION_VIGENTE, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { provisionarTenant } = require('../../database/provisionar-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');

test('el aprovisionamiento inicial y repetido conserva la configuración y sincroniza developer y la versión', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, () => conBasesPostgres(['control', 'operativo', 'otro'], async ({ control, operativo, otro }, plan) => {
    const slug = 'nuevo-negocio';
    const clave = `A1${randomBytes(16).toString('hex')}`;
    const nuevaClave = `B2${randomBytes(16).toString('hex')}`;
    const anterior = process.env.DEVELOPER_PASSWORD;
    try {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        const mapa = { [slug]: plan.operativo.url, otro: plan.otro.url };
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify(mapa);
        process.env.DEVELOPER_PASSWORD = clave;
        await Promise.all([ejecutarMigracionesControl(), ejecutarMigracionesControl()]);

        const tenant = await crearTenant({ nombre: 'Nuevo negocio', slug, databaseName: plan.operativo.base });
        const segundo = await crearTenant({ nombre: 'Otro negocio', slug: 'otro', databaseName: plan.otro.base });
        const estadoControl = async () => (await control.query(`
            SELECT schema_version, actualizado_en FROM control_tenants WHERE tenant_id = $1
        `, [tenant.tenant_id])).rows[0];
        assert.equal((await estadoControl()).schema_version, 0);
        await assert.rejects(provisionarTenant('slug-desconocido'), /registrado y activo/);
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ ...mapa, [slug]: plan.otro.url });
        await assert.rejects(provisionarTenant(slug), /base operativa no coincide/);
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify(mapa);

        assert.equal((await estadoControl()).schema_version, 0);
        assert.equal((await otro.query("SELECT to_regclass('schema_migrations') AS tabla")).rows[0].tabla, null);
        const version = await provisionarTenant(slug);
        assert.equal(version, VERSION_VIGENTE);
        const publicado = await estadoControl();
        assert.equal(publicado.schema_version, version);
        const historial = await verificarHistorial(operativo);
        const leerConfiguracion = async () => (await operativo.query('SELECT * FROM configuracion_negocio')).rows;
        const usuarios = async () => (await operativo.query(`
            SELECT id, tenant_id, nombre_usuario, rol, activo, pin_o_password FROM usuarios
        `)).rows;

        const inicial = await leerConfiguracion();
        assert.equal(inicial.length, 1);
        assert.equal(inicial[0].configurado, 0);
        const usuariosIniciales = await usuarios();
        assert.equal(usuariosIniciales.length, 1);
        const [developer] = usuariosIniciales;
        assert.equal(developer.tenant_id, tenant.tenant_id);
        assert.equal(developer.rol, 'developer');
        assert.equal(developer.nombre_usuario, 'developer');
        assert.equal(developer.activo, 1);
        assert.equal(bcrypt.getRounds(developer.pin_o_password), 10);
        assert.ok(await bcrypt.compare(clave, developer.pin_o_password));

        await operativo.query(`
            UPDATE configuracion_negocio SET nombre_negocio = 'Papelería Norte', configurado = 1, iva_porcentaje = 12.5
        `);
        const configuracion = await leerConfiguracion();
        assert.deepEqual(await Promise.all([provisionarTenant(slug), provisionarTenant(slug)]), [version, version]);
        assert.deepEqual(await leerConfiguracion(), configuracion);
        assert.deepEqual(await estadoControl(), publicado);
        const repetidos = await usuarios();
        assert.equal(repetidos.length, 1);
        assert.equal(repetidos[0].id, developer.id);
        assert.ok(repetidos[0].pin_o_password === developer.pin_o_password);

        await control.query('UPDATE control_tenants SET schema_version = 0 WHERE tenant_id = $1', [tenant.tenant_id]);
        await operativo.query("UPDATE usuarios SET activo = 0, nombre_usuario = 'Developer' WHERE id = $1", [developer.id]);
        process.env.DEVELOPER_PASSWORD = nuevaClave;
        assert.equal(await provisionarTenant(slug), version);
        const [sincronizado] = await usuarios();
        assert.equal(sincronizado.id, developer.id);
        assert.equal(sincronizado.activo, 1);
        assert.equal(sincronizado.nombre_usuario, 'developer');
        assert.equal(await bcrypt.compare(clave, sincronizado.pin_o_password), true);
        assert.equal(await bcrypt.compare(nuevaClave, sincronizado.pin_o_password), false);
        await provisionarTenant(slug, { rotarDeveloper: true });
        const [rotado] = await usuarios();
        assert.ok(await bcrypt.compare(nuevaClave, rotado.pin_o_password));
        assert.deepEqual(await leerConfiguracion(), configuracion);
        assert.equal((await estadoControl()).schema_version, version);

        assert.equal(await provisionarTenant('otro'), version);
        await verificarHistorial(otro);
        assert.deepEqual((await otro.query('SELECT tenant_id FROM usuarios')).rows, [{ tenant_id: segundo.tenant_id }]);
        assert.equal((await otro.query('SELECT configurado FROM configuracion_negocio')).rows[0].configurado, 0);
        assert.deepEqual((await control.query(`
            SELECT slug, schema_version, estado FROM control_tenants ORDER BY slug
        `)).rows, [
            { slug, schema_version: version, estado: 'activo' },
            { slug: 'otro', schema_version: version, estado: 'activo' }
        ]);
        assert.deepEqual(await leerConfiguracion(), configuracion);
        assert.deepEqual(await verificarHistorial(operativo), historial);
    } finally {
        if (anterior === undefined) delete process.env.DEVELOPER_PASSWORD;
        else process.env.DEVELOPER_PASSWORD = anterior;
    }
}));
