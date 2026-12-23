const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { setTimeout: esperar } = require('node:timers/promises');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant, configurarResolverSecretoTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant, exigirContextoTenant } = require('../../server/tenancy/tenant-context');
const { ejecutarAction } = require('../../server/actions/_wrapper');
const { obtenerUsuarioSesion, exigirUsuarioSesionAction } = require('../../server/lib/sesion');

const {
    verificarPruebaDispositivo,
    obtenerEstadoDispositivoParaSesion,
    verificarUsuarioEnTenant,
    crearUsuarioEnTenant
} = require('../../server/repositories/auth.repo');
const { crearTokenSesion, verificarTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const PIN_A = String(crypto.randomInt(1000, 5000));
const PIN_B = String(crypto.randomInt(5000, 10000));

function crearTerminal(nombre, tenantId, id, estado = 'activo') {
    const par = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return {
        id,
        tenant_id: tenantId,
        nombre,
        estado,
        clave_publica: par.publicKey.export({ type: 'spki', format: 'pem' }),
        privada: par.privateKey
    };
}

function prueba(nombre, ejecutar) {
    test(nombre, { timeout: 30_000 }, () => conBasesPostgres(['control', 'a', 'b'], async ({ control, a, b }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await control.query(`INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
            VALUES ($1, 'A', 'a', $2), ($3, 'B', 'b', $4)`, [TENANT_A, plan.a.base, TENANT_B, plan.b.base]);
        process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
        const terminalA = crearTerminal('Caja principal', TENANT_A, 1);
        const terminalB = crearTerminal('Caja principal', TENANT_B, 1);
        await Promise.all([[a, terminalA, PIN_A], [b, terminalB, PIN_B]].map(async ([pool, terminal, pin]) => {
            await ejecutarMigracionesEnPool(pool);
            const hash = await bcrypt.hash(pin, 10);
            await pool.query(`
                INSERT INTO usuarios (id, tenant_id, nombre, nombre_usuario, pin_o_password, rol)
                VALUES (7, $1, 'Ana', 'cajera', $2, 'user')
            `, [terminal.tenant_id, hash]);
            await pool.query(`
                INSERT INTO dispositivos_pos (id, tenant_id, nombre, clave_publica, creado_por, estado)
                VALUES ($1, $2, $3, $4, 7, 'activo')
            `, [terminal.id, terminal.tenant_id, terminal.nombre, terminal.clave_publica]);
        }));
        await ejecutar({ pool: a, poolB: b, terminalA, terminalB });
    }));
}

function revocar(pool, terminal) {
    return pool.query("UPDATE dispositivos_pos SET estado = 'revocado', revocado_en = CURRENT_TIMESTAMP WHERE tenant_id = $1 AND id = $2",
        [terminal.tenant_id, terminal.id]);
}

function firmar(terminal, challenge) {
    return crypto.sign('sha256', Buffer.from(challenge, 'utf8'), terminal.privada).toString('base64url');
}

prueba('1. un cajero puede autenticarse desde su dispositivo autorizado', async ({ pool, terminalA }) => {
    const challenge = crypto.randomUUID();

    const resultado = await verificarPruebaDispositivo({
        tenantId: TENANT_A,
        deviceId: terminalA.id,
        challenge,
        signature: firmar(terminalA, challenge)
    }, pool);

    assert.deepEqual(resultado, { id: 1, tenantId: TENANT_A, estado: 'activo' });
});

prueba('2. un cajero no puede autenticarse desde un dispositivo revocado', async ({ pool, terminalA }) => {
    await revocar(pool, terminalA);
    const challenge = crypto.randomUUID();

    await assert.rejects(
        verificarPruebaDispositivo({
            tenantId: TENANT_A,
            deviceId: terminalA.id,
            challenge,
            signature: firmar(terminalA, challenge)
        }, pool),
        (error) => error.status === 403
    );
});

prueba('3. un cajero no puede reutilizar credenciales o dispositivo en otro tenant', async ({ pool, poolB, terminalA }) => {
    const usuarioEnTenantCorrecto = await verificarUsuarioEnTenant(pool, TENANT_A, 'cajera', PIN_A);
    const usuarioEnTenantAjeno = await verificarUsuarioEnTenant(poolB, TENANT_B, 'cajera', PIN_A);

    assert.equal(usuarioEnTenantCorrecto.tenantId, TENANT_A);
    assert.equal(usuarioEnTenantAjeno, undefined);

    const challenge = crypto.randomUUID();
    await assert.rejects(
        verificarPruebaDispositivo({
            tenantId: TENANT_B,
            deviceId: terminalA.id,
            challenge,
            signature: firmar(terminalA, challenge)
        }, poolB),
        (error) => error.status === 403
    );
});

test('4. el propietario puede iniciar sesión sin dispositivo POS registrado', { timeout: 30_000 }, async (t) => {
    const variables = ['CONTROL_DATABASE_URL', 'TENANT_DATABASE_URLS_JSON', 'SESSION_SECRET'];
    const entornoAnterior = variables.map((nombre) => [nombre, process.env[nombre]]);
    t.after(() => {
        for (const [nombre, valor] of entornoAnterior) {
            if (valor === undefined) delete process.env[nombre];
            else process.env[nombre] = valor;
        }
    });

    await conBasesPostgres(['control', 'a'], async ({ a }, plan) => {
        const slug = 'propietario-prueba';
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ [slug]: plan.a.url });
        process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
        await ejecutarMigracionesControl();
        await ejecutarMigracionesEnPool(a);

        const { tenant_id: tenantId } = await crearTenant({ nombre: 'Negocio A', slug, databaseName: plan.a.base });
        const nombre = 'Propietario A';
        const rol = 'propietario';
        const clave = `A1${crypto.randomBytes(16).toString('hex')}`;
        const id = Number(await crearUsuarioEnTenant(a, tenantId, nombre, 'propietario-a', clave, rol));
        const usuario = { id, nombre, rol, tenantId };
        await assert.rejects(crearTokenSesion({ ...usuario, tenantId: TENANT_B }), /sin acceso al tenant/);

        const token = await crearTokenSesion(usuario);
        const payload = await verificarTokenSesion(token);
        assert.equal(payload?.id, id);
        assert.equal(payload.tenantId, tenantId);
        assert.equal(payload.deviceId, undefined);
        assert.ok(payload.sid);

        await revocarSesionesAdministrativas(tenantId, id);
        assert.equal(await verificarTokenSesion(token), null);
    });
});

prueba('5. revocar el dispositivo invalida una sesión de cajero previamente abierta', async ({ pool, terminalA }) => {
    await ejecutarConContextoTenant(contextoOperativo(pool, 'a', TENANT_A), async () => {
        const token = await crearTokenSesion({ id: 7, nombre: 'Ana A', rol: 'user', tenantId: TENANT_A, deviceId: terminalA.id });
        assert.ok(await verificarTokenSesion(token), 'la sesión es válida con la terminal activa');
        assert.equal(await obtenerEstadoDispositivoParaSesion(TENANT_A, terminalA.id, pool), true);

        await revocar(pool, terminalA);

        assert.equal(await obtenerEstadoDispositivoParaSesion(TENANT_A, terminalA.id, pool), false);
        assert.equal(await verificarTokenSesion(token), null);
    });
});

prueba('6. dos tenants pueden tener usuarios y dispositivos con el mismo nombre sin mezclarse', async ({ pool, poolB, terminalA, terminalB }) => {
    const usuarioA = await verificarUsuarioEnTenant(pool, TENANT_A, 'CAJERA', PIN_A);
    const usuarioB = await verificarUsuarioEnTenant(poolB, TENANT_B, 'cajera', PIN_B);

    assert.equal(terminalA.nombre, terminalB.nombre);
    assert.equal(usuarioA.nombreUsuario, usuarioB.nombreUsuario);
    assert.equal(usuarioA.tenantId, TENANT_A);
    assert.equal(usuarioB.tenantId, TENANT_B);
    assert.equal(await obtenerEstadoDispositivoParaSesion(TENANT_A, 1, pool), true);
    assert.equal(await obtenerEstadoDispositivoParaSesion(TENANT_B, 1, poolB), true);
});

prueba('7. la revocación durante la validación impide aceptar la prueba del dispositivo', async ({ pool, terminalA }) => {
    const cliente = await pool.connect();
    let rechazo;
    try {
        await cliente.query('BEGIN');
        await revocar(cliente, terminalA);
        const challenge = crypto.randomUUID();
        rechazo = assert.rejects(verificarPruebaDispositivo({
            tenantId: TENANT_A,
            deviceId: terminalA.id,
            challenge,
            signature: firmar(terminalA, challenge)
        }, pool), { status: 403 });
        // El SELECT lee la fila activa anterior. El UPDATE debe esperar a que
        // finalice la revocación y reevaluar el predicado con la versión nueva.
        const { rows: [{ pid }] } = await cliente.query('SELECT pg_backend_pid() AS pid');
        const limite = Date.now() + 5000;
        let bloqueada = false;
        while (!bloqueada && Date.now() < limite) {
            const { rows } = await pool.query(`
                SELECT EXISTS (
                    SELECT FROM pg_stat_activity
                    WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
                ) AS bloqueada
            `, [pid]);
            bloqueada = rows[0].bloqueada;
            if (!bloqueada) await esperar(20);
        }
        assert.ok(bloqueada, 'la verificación debe disputar el bloqueo de fila con otra conexión');
        await cliente.query('COMMIT');
    } finally {
        try {
            await cliente.query('ROLLBACK');
        } finally {
            cliente.release();
            await rechazo;
        }
    }
});

prueba('9. bloquear una cuenta no bloquea el mismo ID de usuario en otro tenant', async ({ pool, poolB }) => {
    for (let intento = 0; intento < 20; intento += 1) {
        assert.equal(await verificarUsuarioEnTenant(pool, TENANT_A, 'cajera', PIN_B, `origen-${intento}`), undefined);
    }
    await assert.rejects(verificarUsuarioEnTenant(pool, TENANT_A, 'cajera', PIN_A), /exceso de intentos fallidos/);
    assert.equal((await verificarUsuarioEnTenant(poolB, TENANT_B, 'cajera', PIN_B)).tenantId, TENANT_B);
});

test('15.01 · comparar Host y sesión antes de resolver un secreto o abrir una base de negocio', async (t) => {
    const previo = process.env;
    process.env = {
        ...previo, NODE_ENV: 'test', TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: 'localhost',
        PORT: '3000', POS_E2E_BOUND_PORT: '3000', PANEL_HABILITADO: 'true',
        PANEL_ORIGEN: 'http://panel.localhost:3000', SESSION_SECRET: crypto.randomBytes(32).toString('hex')
    };
    t.after(() => {
        configurarResolverSecretoTenant(null);
        process.env = previo;
    });
    await conBasesPostgres(['control', 'a', 'b'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const resoluciones = [];
        configurarResolverSecretoTenant(async (slug) => {
            resoluciones.push(slug);
            return plan[slug].url;
        });
        const negocios = {};
        for (const slug of ['a', 'b']) {
            const { tenant_id: tenantId } = await crearTenant({
                slug, nombre: slug, databaseName: plan[slug].base, databaseSecretRef: slug
            });
            await ejecutarMigracionesEnPool(pools[slug]);
            const rol = 'propietario';
            const id = Number(await crearUsuarioEnTenant(pools[slug], tenantId, 'Titular', 'titular',
                `A1${crypto.randomBytes(16).toString('hex')}`, rol));
            const token = await crearTokenSesion({ id, nombre: 'Titular', rol, tenantId });
            negocios[slug] = { tenantId, id, token };
        }
        assert.equal(negocios.a.id, negocios.b.id);
        assert.notEqual(negocios.a.tenantId, negocios.b.tenantId);
        let headers;
        t.mock.method(require('next/headers'), 'headers', async () => headers);
        const accion = t.mock.fn(() => exigirContextoTenant().tenantId);
        for (const [propio, hermano] of [['a', 'b'], ['b', 'a']]) {
            const { tenantId, token } = negocios[propio];
            for (const [destino, origen, status] of [
                ['panel', 'panel', 404], [hermano, hermano, 401], [propio, hermano, 403],
                [propio, 'panel', 403], [propio, null, 403], [propio, propio, 200]
            ]) {
                const host = `${destino}.localhost:3000`;
                headers = new Headers({ host, cookie: `pos_session=${token}` });
                if (origen) headers.set('origin', `http://${origen}.localhost:3000`);
                resoluciones.length = 0;
                const antes = accion.mock.callCount();
                const resultado = await ejecutarAction(['propietario'], accion);
                const peticion = { method: 'POST', headers };
                if (status === 200) {
                    assert.equal(resultado.data, tenantId);
                    assert.equal((await obtenerUsuarioSesion(peticion)).tenantId, tenantId);
                    assert.equal((await exigirUsuarioSesionAction()).tenantId, tenantId);
                    assert.deepEqual(resoluciones, [propio, propio, propio]);
                    continue;
                }
                assert.equal(resultado.ok, false);
                assert.equal(resultado.data, null);
                assert.equal(resultado.status, status);
                assert.equal(accion.mock.callCount(), antes);
                await assert.rejects(exigirUsuarioSesionAction(), { status });
                if (status === 401) assert.equal(await obtenerUsuarioSesion(peticion), null);
                else await assert.rejects(obtenerUsuarioSesion(peticion), { status });
                assert.deepEqual(resoluciones, []);
            }
        }
    });
});
