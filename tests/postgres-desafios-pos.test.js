const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');

const { conBasesPostgres } = require('./postgres-fixture');
const { cerrarPoolsPostgres } = require('../database/postgres');
const { ejecutarMigracionesControl } = require('../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');
const { crearTenant } = require('../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../server/tenancy/tenant-context');
const { crearUsuario } = require('../server/repositories/auth.repo');

const moduloDesafios = require.resolve('../server/tenancy/device-auth');
const codigoNoCanjeable = /Código de emparejamiento inválido, expirado o perteneciente a otro tenant\./;

test('desafíos POS persistidos en PostgreSQL', {
    timeout: 60_000,
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async (t) => {
    await conBasesPostgres(['control', 'a', 'b'], async ({ a, b }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ cafeteria: plan.a.url, 'otro-negocio': plan.b.url });
        const secreto = randomBytes(32).toString('hex');
        process.env.SESSION_SECRET = secreto;

        await ejecutarMigracionesControl();
        await ejecutarMigracionesEnPool(a);
        await ejecutarMigracionesEnPool(b);
        const tenantA = await crearTenant({ nombre: 'Cafetería', slug: 'cafeteria', databaseName: plan.a.base });
        const tenantB = await crearTenant({ nombre: 'Otro negocio', slug: 'otro-negocio', databaseName: plan.b.base });
        const tenantId = tenantA.tenant_id;
        const conTenant = (tenant, fn) => ejecutarConContextoTenant({ tenantId: tenant.tenant_id, tenant }, fn);
        const administradorId = await conTenant(tenantA, () =>
            crearUsuario('Titular POS', `A1${randomBytes(12).toString('hex')}`, 'propietario')
        );

        let modulo = require(moduloDesafios);
        const crear = () => conTenant(tenantA, () => modulo.crearDesafioEmparejamiento(tenantId, administradorId));
        const consumir = (codigo, tenant = tenantA) => conTenant(tenant, () =>
            modulo.consumirDesafioEmparejamiento(codigo, tenant.tenant_id)
        );
        const hash = (codigo) => createHmac('sha256', secreto).update(`${tenantId}:${codigo}`).digest('hex');

        await t.test('guarda solo el HMAC y permite canjear tras cerrar pools y recargar el módulo', async () => {
            const desafio = await crear();
            assert.ok(/^\d{8}$/.test(desafio.codigo));
            assert.equal(Date.parse(desafio.expiraEn), desafio.expiraEnEpochMs);

            const { rows } = await a.query('SELECT * FROM dispositivos_pos_desafios WHERE tenant_id = $1', [tenantId]);
            assert.equal(rows.length, 1);
            assert.ok(!Object.values(rows[0]).includes(desafio.codigo));
            assert.equal(rows[0].hash_codigo, hash(desafio.codigo));
            assert.equal(rows[0].usado_en, null);

            await cerrarPoolsPostgres();
            delete require.cache[moduloDesafios];
            const moduloRecargado = require(moduloDesafios);
            assert.notEqual(moduloRecargado, modulo);
            modulo = moduloRecargado;

            const registro = await consumir(desafio.codigo);
            assert.deepEqual(registro, {
                tenantId,
                administradorId: Number(administradorId),
                creadoEn: rows[0].creado_en.getTime(),
                expiraEn: desafio.expiraEnEpochMs
            });
            assert.equal(registro.expiraEn - registro.creadoEn, 10 * 60 * 1000);
        });

        await t.test('rechaza un código vencido y elimina su fila', async () => {
            const { codigo } = await crear();
            const params = [tenantId, hash(codigo)];
            const vencido = await a.query(`
                UPDATE dispositivos_pos_desafios SET expira_en = CURRENT_TIMESTAMP - INTERVAL '1 minute'
                WHERE tenant_id = $1 AND hash_codigo = $2
            `, params);
            assert.equal(vencido.rowCount, 1);
            await assert.rejects(consumir(codigo), codigoNoCanjeable);
            const { rowCount } = await a.query(`
                SELECT 1 FROM dispositivos_pos_desafios WHERE tenant_id = $1 AND hash_codigo = $2
            `, params);
            assert.equal(rowCount, 0);
        });

        await t.test('rechaza la reutilización de un código canjeado', async () => {
            const { codigo } = await crear();
            await consumir(codigo);
            await assert.rejects(consumir(codigo), codigoNoCanjeable);
        });

        await t.test('el código de A se rechaza en B y continúa vigente en A', async () => {
            const { codigo } = await crear();
            await assert.rejects(consumir(codigo, tenantB), codigoNoCanjeable);
            assert.equal((await consumir(codigo)).tenantId, tenantId);
        });

        await t.test('exactamente un canje concurrente tiene éxito', async () => {
            const { codigo } = await crear();
            const resultados = await Promise.allSettled([consumir(codigo), consumir(codigo)]);
            const canjeados = resultados.filter(({ status }) => status === 'fulfilled');
            const rechazados = resultados.filter(({ status }) => status === 'rejected');
            assert.equal(canjeados.length, 1);
            assert.equal(canjeados[0].value.tenantId, tenantId);
            assert.equal(rechazados.length, 1);
            assert.match(rechazados[0].reason.message, codigoNoCanjeable);
        });

        await t.test('traduce el error de la clave foránea para un administrador inexistente', async () => {
            await assert.rejects(
                conTenant(tenantA, () => modulo.crearDesafioEmparejamiento(tenantId, Number(administradorId) + 1)),
                { message: 'Administrador inválido para el desafío de emparejamiento.' }
            );
        });

        await t.test('limita a 50 los desafíos vigentes incluso con emisores concurrentes', async () => {
            const resultados = await Promise.allSettled(Array.from({ length: 51 }, crear));
            const emitidos = resultados.filter(({ status }) => status === 'fulfilled');
            const rechazados = resultados.filter(({ status }) => status === 'rejected');
            assert.equal(emitidos.length, 50);
            assert.equal(rechazados.length, 1);
            assert.match(rechazados[0].reason.message, /límite de 50 desafíos/);
            await consumir(emitidos[0].value.codigo);
            await crear();
        });
    });
});
