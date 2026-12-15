const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, generateKeyPairSync, randomBytes } = require('node:crypto');
const { fork } = require('node:child_process');
const { once } = require('node:events');

const { conBasesPostgres } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../../server/tenancy/tenant-context');
const { crearUsuario } = require('../../server/repositories/auth.repo');

const {
    crearDesafioEmparejamiento,
    consumirDesafioEmparejamiento,
    confirmarEmparejamiento
} = require('../../server/tenancy/device-auth');
const codigoNoCanjeable = /Código de emparejamiento inválido, expirado o perteneciente a otro tenant\./;

async function ejecutarEnOtroProceso(peticion) {
    const proceso = fork(require.resolve('../proceso-desafios-pos'), {
        execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    const salida = once(proceso, 'close');
    try {
        const mensaje = once(proceso, 'message', { signal: AbortSignal.timeout(10_000) });
        proceso.send(peticion);
        const [{ resultado, error }] = await Promise.race([
            mensaje,
            salida.then(() => { throw new Error('El proceso POS terminó sin responder.'); })
        ]);
        const [codigoSalida] = await salida;
        assert.equal(codigoSalida, 0);
        if (error) throw new Error(error);
        return resultado;
    } finally {
        if (proceso.connected) proceso.kill();
        await salida;
    }
}

function datosTerminal(nombre, codigo) {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return { nombre, codigo, clavePublica: publicKey.export({ format: 'pem', type: 'spki' }).trim() };
}

test('desafíos POS persistidos en PostgreSQL', {
    timeout: 60_000,
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async (t) => {
    await conBasesPostgres(['control', 'a', 'b'], async ({ a, b }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
        process.env.TENANT_HOST_SUFFIX = 'localhost';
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

        const crear = () => conTenant(tenantA, () => crearDesafioEmparejamiento(tenantId, administradorId));
        const consumir = (codigo, tenant = tenantA) => conTenant(tenant, () =>
            consumirDesafioEmparejamiento(codigo, tenant.tenant_id)
        );
        const confirmar = (datos, tenant = tenantA) => conTenant(tenant, () =>
            confirmarEmparejamiento({ ...datos, tenantId: tenant.tenant_id })
        );
        const confirmarEnOtroProceso = (datos, tenant = tenantA) =>
            ejecutarEnOtroProceso({ accion: 'confirmar', slug: tenant.slug, datos });
        const hash = (codigo) => createHmac('sha256', secreto).update(`${tenantId}:${codigo}`).digest('hex');

        await t.test('guarda solo el HMAC y confirma en otro proceso mientras el emisor sigue activo', async () => {
            const desafio = await crear();
            assert.ok(/^\d{8}$/.test(desafio.codigo));
            assert.equal(Date.parse(desafio.expiraEn), desafio.expiraEnEpochMs);

            const { rows } = await a.query('SELECT * FROM dispositivos_pos_desafios WHERE tenant_id = $1', [tenantId]);
            assert.equal(rows.length, 1);
            assert.ok(!Object.values(rows[0]).includes(desafio.codigo));
            assert.equal(rows[0].hash_codigo, hash(desafio.codigo));
            assert.equal(rows[0].usado_en, null);

            assert.equal(desafio.expiraEnEpochMs - rows[0].creado_en.getTime(), 10 * 60 * 1000);
            const terminal = datosTerminal('Terminal en otro proceso', desafio.codigo);
            const dispositivo = await confirmarEnOtroProceso(terminal);
            assert.equal(dispositivo.tenantId, tenantId);
            assert.equal(dispositivo.estado, 'activo');
            assert.equal(dispositivo.clavePublica, terminal.clavePublica);
        });

        await t.test('confirma en un proceso nuevo después de que el emisor termine', async () => {
            const { codigo } = await ejecutarEnOtroProceso({ accion: 'crear', slug: tenantA.slug, administradorId });
            const dispositivo = await confirmarEnOtroProceso(datosTerminal('Terminal tras reinicio', codigo));
            assert.equal(dispositivo.tenantId, tenantId);
            assert.equal(dispositivo.estado, 'activo');
        });

        await t.test('rechaza un código vencido aunque su fila quede fuera del primer lote de limpieza', async () => {
            const { codigo } = await crear();
            const params = [tenantId, hash(codigo)];
            const vencido = await a.query(`
                UPDATE dispositivos_pos_desafios SET expira_en = CURRENT_TIMESTAMP - INTERVAL '1 minute'
                WHERE tenant_id = $1 AND hash_codigo = $2
            `, params);
            assert.equal(vencido.rowCount, 1);
            await a.query(`
                INSERT INTO dispositivos_pos_desafios (tenant_id, hash_codigo, administrador_id, expira_en)
                SELECT $1, lpad(n::text, 64, '0'), $2, CURRENT_TIMESTAMP - INTERVAL '2 minutes'
                FROM generate_series(1, 101) AS lote(n)
            `, [tenantId, administradorId]);
            const filasVencidas = async () => (await a.query(`
                SELECT hash_codigo FROM dispositivos_pos_desafios
                WHERE tenant_id = $1 AND expira_en <= CURRENT_TIMESTAMP
            `, [tenantId])).rows.map(({ hash_codigo }) => hash_codigo);
            const terminal = datosTerminal('Terminal con código vencido', codigo);
            await assert.rejects(confirmar(terminal), codigoNoCanjeable);
            const pendientes = await filasVencidas();
            assert.equal(pendientes.length, 2);
            assert.ok(pendientes.includes(hash(codigo)));
            await assert.rejects(confirmar(terminal), codigoNoCanjeable);
            assert.deepEqual(await filasVencidas(), []);
        });

        await t.test('rechaza la reutilización de un código canjeado', async () => {
            const { codigo } = await crear();
            await confirmar(datosTerminal('Primera terminal', codigo));
            await assert.rejects(confirmar(datosTerminal('Segunda terminal', codigo)), codigoNoCanjeable);
        });

        await t.test('el código de A se rechaza en B y continúa vigente en A', async () => {
            const { codigo } = await crear();
            const terminal = datosTerminal('Terminal aislada', codigo);
            await assert.rejects(confirmarEnOtroProceso(terminal, tenantB), codigoNoCanjeable);
            assert.equal((await confirmarEnOtroProceso(terminal)).tenantId, tenantId);
            assert.equal((await b.query('SELECT id FROM dispositivos_pos')).rowCount, 0);
        });

        await t.test('dos confirmaciones concurrentes solo vinculan una terminal', async () => {
            const { codigo } = await crear();
            const terminales = [datosTerminal('Terminal paralela 1', codigo), datosTerminal('Terminal paralela 2', codigo)];
            const resultados = await Promise.allSettled(terminales.map((terminal) => confirmarEnOtroProceso(terminal)));
            const canjeados = resultados.filter(({ status }) => status === 'fulfilled');
            const rechazados = resultados.filter(({ status }) => status === 'rejected');
            assert.equal(canjeados.length, 1);
            assert.equal(canjeados[0].value.tenantId, tenantId);
            assert.equal(rechazados.length, 1);
            assert.match(rechazados[0].reason.message, codigoNoCanjeable);
            const { rows } = await a.query('SELECT clave_publica, estado FROM dispositivos_pos WHERE clave_publica = ANY($1)', [
                terminales.map(({ clavePublica }) => clavePublica)
            ]);
            assert.deepEqual(rows, [{ clave_publica: canjeados[0].value.clavePublica, estado: 'activo' }]);
        });

        await t.test('un fallo al activar revierte el dispositivo pendiente y conserva el código', async () => {
            const { codigo } = await crear();
            const terminal = datosTerminal('Terminal con activación fallida', codigo);
            await a.query(`
                CREATE FUNCTION simular_fallo_activacion() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RETURN NULL; END;
                $$;
                CREATE TRIGGER simular_fallo_activacion BEFORE UPDATE OF estado ON dispositivos_pos
                FOR EACH ROW WHEN (NEW.estado = 'activo') EXECUTE FUNCTION simular_fallo_activacion()
            `);
            try {
                await assert.rejects(confirmar(terminal), /La terminal no pudo alcanzar el estado activo/);
                const { rows: [desafio] } = await a.query(`
                    SELECT usado_en FROM dispositivos_pos_desafios WHERE tenant_id = $1 AND hash_codigo = $2
                `, [tenantId, hash(codigo)]);
                assert.equal(desafio.usado_en, null);
                assert.equal((await a.query('SELECT id FROM dispositivos_pos WHERE clave_publica = $1', [terminal.clavePublica])).rowCount, 0);
            } finally {
                await a.query('DROP TRIGGER simular_fallo_activacion ON dispositivos_pos');
            }
            assert.equal((await confirmar(terminal)).estado, 'activo');
        });

        await t.test('traduce el error de la clave foránea para un administrador inexistente', async () => {
            await assert.rejects(
                conTenant(tenantA, () => crearDesafioEmparejamiento(tenantId, Number(administradorId) + 1)),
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
