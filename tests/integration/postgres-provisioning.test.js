const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const bcrypt = require('bcryptjs');
const { conBasesPostgres } = require('../postgres-fixture');
const { VERSION_VIGENTE, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { provisionarTenant } = require('../../database/provisionar-tenant');
const { crearTenant, hayConflictoPanel } = require('../../server/tenancy/tenant-registry');
const { exigirEntradaPlataforma } = require('../../server/tenancy/request-context');

test('15.01 · reserva previa a migraciones, recursos y registro, incluso con altas simultáneas', async () => {
    await conBasesPostgres(['control'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        for (const slug of ['panel', 'PANEL', ' Panel ']) {
            const alta = () => crearTenant({ nombre: 'Prueba', slug, databaseName: 'inexistente' });
            await Promise.all([alta(), alta(), provisionarTenant(slug)].map((intento) =>
                assert.rejects(intento, /reservado/)));
            const bootstrap = spawnSync(process.execPath, ['scripts/bootstrap-tenant.js', slug], {
                env: { CONTROL_DATABASE_URL: plan.control.url }, encoding: 'utf8', timeout: 10000
            });
            assert.equal(bootstrap.status, 1);
            assert.match(bootstrap.stderr, /No se pudo validar el slug/);
        }
        const { rows: [estado] } = await control.query(`
            SELECT to_regclass('control_tenants') AS registro,
                   EXISTS (SELECT FROM pg_database WHERE datname = 'negocio_panel') AS base
        `);
        assert.deepEqual(estado, { registro: null, base: false });
    });
});

test('15.01 · una colisión previa en cualquier estado bloquea el panel y conserva el registro', async (t) => {
    const previo = process.env;
    process.env = {
        ...previo, NODE_ENV: 'test', TENANT_HOST_SUFFIX: 'localhost', TENANCY_MODE: 'AWS_MULTI_TENANT',
        PORT: '3000', POS_E2E_BOUND_PORT: '3000', PANEL_HABILITADO: 'true', PANEL_ORIGEN: 'http://panel.localhost:3000'
    };
    t.after(() => { process.env = previo; });
    await conBasesPostgres(['control'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const request = { method: 'GET', headers: new Headers({ host: 'panel.localhost:3000' }) };
        const vecino = await crearTenant({ nombre: 'Vecino', slug: 'panel-2', databaseName: 'sin_base' });
        assert.equal(await hayConflictoPanel(), false);
        assert.deepEqual(await exigirEntradaPlataforma(request), { origen: process.env.PANEL_ORIGEN });
        for (const estado of ['activo', 'suspendido', 'migrando', 'error', 'archivado']) {
            const { rows } = await control.query(`
                UPDATE control_tenants SET slug = $1, estado = $2 WHERE tenant_id = $3 RETURNING *
            `, [' \tPaNeL\u00a0', estado, vecino.tenant_id]);
            assert.equal(await hayConflictoPanel(), true);
            await assert.rejects(exigirEntradaPlataforma(request), { status: 503 });
            await assert.rejects(provisionarTenant(' PANEL '), /reservado/);
            assert.deepEqual((await control.query('SELECT * FROM control_tenants')).rows, rows);
        }
    });
});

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

test('17.01 · mantenimiento entrega la credencial generada solo a la custodia y no la rota al repetir', async t => {
    const anterior = process.env;
    process.env = { ...anterior };
    delete process.env.DEVELOPER_PASSWORD;
    t.after(() => { process.env = anterior; });
    await conBasesPostgres(['control', 'operativo'], async ({ operativo }, plan) => {
        const slug = 'mantenimiento';
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ [slug]: plan.operativo.url });
        await ejecutarMigracionesControl();
        const tenant = await crearTenant({ nombre: 'Mantenimiento', slug, databaseName: plan.operativo.base });
        let entregas = 0;
        let recibida;
        const opciones = { returnCredentials: true, custodiarDeveloper: async (tenantId, valor) => {
            assert.equal(tenantId, tenant.tenant_id);
            entregas++;
            recibida = valor;
        } };
        const inicial = await provisionarTenant(slug, opciones);
        assert.deepEqual(Object.keys(inicial).sort(), ['generada', 'version']);
        assert.equal(inicial.generada, true);
        assert.deepEqual(await provisionarTenant(slug, opciones), { version: VERSION_VIGENTE, generada: false });
        assert.equal(entregas, 1);
        await assert.rejects(provisionarTenant(slug, { rotarDeveloper: true }), /custodia/);
        const { rows: [usuario] } = await operativo.query("SELECT pin_o_password FROM usuarios WHERE rol = 'developer'");
        assert.ok(await bcrypt.compare(recibida, usuario.pin_o_password));
    });
});
