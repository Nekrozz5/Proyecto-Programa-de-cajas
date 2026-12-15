const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const { conBasesPostgres } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../../server/tenancy/tenant-context');
const { crearUsuario, verificarUsuario } = require('../../server/repositories/auth.repo');
const {
    crearDesafioEmparejamiento,
    canjearDesafioEmparejamientoConLimite
} = require('../../server/tenancy/device-auth');

const codigoInexistente = '00000000';
const codigoNoCanjeable = /Código de emparejamiento inválido, expirado o perteneciente a otro tenant\./;
const codigoMalformado = { message: 'El código de emparejamiento no es válido.' };
const bloqueado = {
    status: 429,
    message: /^Demasiados intentos de emparejamiento\. Intenta nuevamente en \d+:[0-5]\d \(min:seg\)\.$/
};

test('límite persistente para el canje de códigos POS', {
    timeout: 60_000,
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async (t) => {
    await conBasesPostgres(['control', 'a', 'b'], async ({ a, b }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.SESSION_SECRET = randomBytes(32).toString('hex');
        await ejecutarMigracionesControl();
        await ejecutarMigracionesEnPool(a);
        await ejecutarMigracionesEnPool(b);

        const tenantA = await crearTenant({ nombre: 'Cafetería', slug: 'cafeteria', databaseName: plan.a.base });
        const tenantB = await crearTenant({ nombre: 'Otro negocio', slug: 'otro-negocio', databaseName: plan.b.base });
        const conTenant = (tenant, pool, fn) => ejecutarConContextoTenant({ tenantId: tenant.tenant_id, tenant, pool }, fn);
        const claveAdmin = `A1${randomBytes(12).toString('hex')}`;
        const administradorA = await conTenant(tenantA, a, () => crearUsuario('Titular POS', claveAdmin, 'propietario'));
        const administradorB = await conTenant(tenantB, b, () => crearUsuario('Titular POS', claveAdmin, 'propietario'));

        const crearA = () => conTenant(tenantA, a, () => crearDesafioEmparejamiento(tenantA.tenant_id, administradorA));
        const canjearA = (codigo, ip) => conTenant(tenantA, a, () =>
            canjearDesafioEmparejamientoConLimite({ codigo, ip, tenantId: tenantA.tenant_id })
        );
        const claveTenantA = `emparejar:tenant:${tenantA.tenant_id}`;
        const ipA = '192.0.2.1';
        const ipB = '192.0.2.2';
        const claveIp = (ip) => `emparejar:ip:${ip}`;
        const contadoresA = async (...claves) => {
            const { rows } = await a.query('SELECT clave, contador FROM login_intentos WHERE clave = ANY($1::text[])', [claves]);
            return Object.fromEntries(rows.map(({ clave, contador }) => [clave, contador]));
        };
        const reiniciarContadores = () => a.query("DELETE FROM login_intentos WHERE clave LIKE 'emparejar:%'");

        await t.test('bloquea la sexta tentativa por IP y un canje desde otra IP limpia solo su contador', async () => {
            for (let intento = 0; intento < 5; intento += 1) {
                await assert.rejects(canjearA(codigoInexistente, ipA), codigoNoCanjeable);
            }
            const { codigo } = await crearA();
            await assert.rejects(canjearA(codigo, ipA), bloqueado);
            await assert.rejects(canjearA('inválido', ipB), codigoMalformado);
            assert.deepEqual(await contadoresA(claveTenantA, claveIp(ipA), claveIp(ipB)), {
                [claveTenantA]: 6,
                [claveIp(ipA)]: 5,
                [claveIp(ipB)]: 1
            });

            assert.equal((await canjearA(codigo, ipB)).tenantId, tenantA.tenant_id);
            assert.deepEqual(await contadoresA(claveTenantA, claveIp(ipA), claveIp(ipB)), {
                [claveTenantA]: 6,
                [claveIp(ipA)]: 5
            });
        });

        await t.test('bloquea el tenant tras 20 IP distintas, aísla B y permite el canje al vencer el bloqueo', async () => {
            await reiniciarContadores();
            for (let intento = 1; intento <= 20; intento += 1) {
                await assert.rejects(canjearA(codigoInexistente, `198.51.100.${intento}`), codigoNoCanjeable);
            }
            const { codigo } = await crearA();
            const ipNueva = '198.51.100.21';
            await assert.rejects(canjearA(codigo, ipNueva), bloqueado);
            assert.deepEqual(await contadoresA(claveTenantA, claveIp(ipNueva)), { [claveTenantA]: 20 });

            await conTenant(tenantB, b, async () => {
                const desafio = await crearDesafioEmparejamiento(tenantB.tenant_id, administradorB);
                const canje = await canjearDesafioEmparejamientoConLimite({
                    codigo: desafio.codigo, tenantId: tenantB.tenant_id, ip: ipNueva
                });
                assert.equal(canje.tenantId, tenantB.tenant_id);
            });

            await a.query(`
                UPDATE login_intentos
                SET primer_intento = CURRENT_TIMESTAMP - INTERVAL '31 minutes',
                    bloqueado_hasta = CURRENT_TIMESTAMP - INTERVAL '1 minute'
                WHERE clave = $1
            `, [claveTenantA]);
            assert.equal((await canjearA(codigo, ipNueva)).tenantId, tenantA.tenant_id);
        });

        await t.test('un código malformado con IP default incrementa únicamente el contador del tenant', async () => {
            await reiniciarContadores();
            await assert.rejects(canjearA('12a', 'default'), codigoMalformado);
            const { rows } = await a.query("SELECT clave, contador FROM login_intentos WHERE clave LIKE 'emparejar:%'");
            assert.deepEqual(rows, [{ clave: claveTenantA, contador: 1 }]);
            const { codigo } = await crearA();
            assert.equal((await canjearA(codigo, 'default')).tenantId, tenantA.tenant_id);
            assert.deepEqual(await contadoresA(claveTenantA, claveIp('default')), { [claveTenantA]: 1 });
        });

        await t.test('los fallos y un canje exitoso conservan los contadores de login', async (sub) => {
            const trustProxyAnterior = process.env.TRUST_PROXY;
            sub.after(() => {
                if (trustProxyAnterior === undefined) delete process.env.TRUST_PROXY;
                else process.env.TRUST_PROXY = trustProxyAnterior;
            });
            process.env.TRUST_PROXY = 'true';
            await reiniciarContadores();
            const nombreUsuario = 'titular pos';
            const claveCuenta = `cuenta:${tenantA.tenant_id}:usuario:${nombreUsuario}`;
            const claveIpLogin = `ip:${ipA}`;
            assert.equal(await conTenant(tenantA, a, () => verificarUsuario(nombreUsuario, 'incorrecta', ipA)), undefined);
            assert.deepEqual(await contadoresA(claveCuenta, claveIpLogin), { [claveCuenta]: 1, [claveIpLogin]: 1 });

            await assert.rejects(canjearA('inválido', ipA), codigoMalformado);
            const { codigo } = await crearA();
            await canjearA(codigo, ipA);
            assert.deepEqual(await contadoresA(claveCuenta, claveIpLogin), { [claveCuenta]: 1, [claveIpLogin]: 1 });
        });

        await t.test('las solicitudes simultáneas respetan el tope del tenant', async () => {
            await reiniciarContadores();
            const fallos = await Promise.allSettled(Array.from({ length: 21 }, (_, indice) =>
                canjearA('inválido', `203.0.113.${indice + 1}`)
            ));
            assert.equal(fallos.filter(({ reason }) => reason?.message === codigoMalformado.message).length, 20);
            const bloqueos = fallos.filter(({ reason }) => reason?.status === 429);
            assert.equal(bloqueos.length, 1);
            assert.match(bloqueos[0].reason.message, bloqueado.message);
            assert.deepEqual(await contadoresA(claveTenantA), { [claveTenantA]: 20 });
        });
    });
});
