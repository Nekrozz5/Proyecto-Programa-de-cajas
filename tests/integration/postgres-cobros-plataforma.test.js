const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { conBasesPostgres, cabecerasNegocio, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { resumen, crearCsrf, opcionesCookie } = require('../../server/lib/sesion-plataforma');
const {
    registrarCobroPlataformaAction: registrar, consultarCobrosPlataformaAction: consultar,
    resumenCobrosPlataformaAction: mensual
} = require('../../server/actions/cobros-plataforma.actions');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere un clúster aislado' };
const secreto = () => randomBytes(32).toString('hex');
const periodo = '2024-02';

function entorno(t, valores) {
    for (const [clave, valor] of Object.entries(valores)) {
        const previo = process.env[clave];
        process.env[clave] = valor;
        t.after(() => {
            if (previo === undefined) delete process.env[clave];
            else process.env[clave] = previo;
        });
    }
}

async function instalarSesion(t, control, https) {
    const origen = https ? 'https://panel.admicash.com' : 'http://panel.localhost:3456';
    entorno(t, {
        PANEL_HABILITADO: 'true', PANEL_ORIGEN: origen, PORT: '3456', POS_E2E_BOUND_PORT: '3456',
        TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: https ? 'admicash.com' : 'localhost',
        TRUST_PROXY: String(https), PANEL_PROXY_SECRET: secreto(), PANEL_SESSION_KEY: secreto(),
        PANEL_TOTP_KEY_V1: secreto(), SESSION_SECRET: secreto()
    });
    const actor = randomUUID();
    const token = secreto();
    const csrf = crearCsrf(origen, 'sesion', token);
    const peticion = new Headers({
        host: new URL(origen).host, origin: origen, cookie: opcionesCookie(origen, 'sesion').name + '=' + token
    });
    if (https) {
        peticion.set('x-forwarded-proto', 'https');
        peticion.set('x-panel-ingress', process.env.PANEL_PROXY_SECRET);
    }
    t.mock.method(require('next/headers'), 'headers', async () => peticion);
    await control.query(`
        INSERT INTO plataforma_identidad (id, usuario, password_hash, estado, factor, ultimo_paso, permisos)
        VALUES ($1, 'titular', 'simulado', 'activa', 'simulado', 1,
            ARRAY['sesion','negocios.leer','cobros.leer','cobros.gestionar'])
    `, [actor]);
    await control.query(`
        INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
        VALUES ($1, $2, clock_timestamp(), clock_timestamp())
    `, [resumen(origen, 'sesion', token), actor]);
    return { actor, csrf, peticion };
}

function prueba(nombre, verificar, { https = false, locales = false, instalar = true } = {}) {
    const nombres = locales ? ['control', 'uno', 'dos'] : ['control'];
    test('cobros · ' + nombre, opciones, t => conBasesPostgres(nombres, async (pools, plan) => {
        const { control } = pools;
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await ejecutarMigracionesPlataforma({ suscripciones: true, cobros: instalar });
        const sesion = await instalarSesion(t, control, https);
        const uno = randomUUID();
        const dos = randomUUID();
        for (const [slug, id] of Object.entries({ uno, dos })) {
            await control.query(`
                INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
                VALUES ($1, $2, $2, $3)
            `, [id, slug, plan[slug]?.base ?? slug]);
            await control.query(`
                INSERT INTO plataforma_suscripciones (tenant_id, revision, operacion_id, tipo, efectiva_desde, vence_el, dia_ancla)
                VALUES ($1, 1, $2, 'alta', '2024-02-01', '2024-03-01', 1)
            `, [id, randomUUID()]);
        }
        const pacto = {
            csrf: sesion.csrf, tenantId: uno, periodo, operacionId: randomUUID(), tipo: 'compromiso', moneda: 'BOB',
            importeMenor: 10000, fechaEfectiva: '2024-01-31', referencia: 'PAC-1', motivo: 'acuerdo'
        };
        const pago = {
            ...pacto, tipo: 'pago', operacionId: randomUUID(), origenId: pacto.operacionId, importeMenor: 4000,
            fechaEfectiva: '2024-02-29', referencia: 'REC-1', motivo: 'recepcion_confirmada'
        };
        const reversion = {
            ...pago, tipo: 'reversion', operacionId: randomUUID(), origenId: pago.operacionId,
            fechaEfectiva: '2024-04-01', referencia: 'REV-1', motivo: 'importe_erroneo'
        };
        await verificar({ t, pools, control, uno, dos, ...sesion, pacto, pago, reversion });
    }));
}

function datos(respuesta) {
    assert.equal(respuesta.status, 200, respuesta.error);
    return respuesta.data;
}

test('cobros · una instalación incompleta revierte la migración y permite recuperar el control', opciones, () =>
    conBasesPostgres(['control'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await control.query('CREATE TABLE plataforma_cobros (legado INTEGER)');
        const instalar = () => ejecutarMigracionesPlataforma({ cobros: true });
        await assert.rejects(instalar(), /Instalación de cobros incompleta/);
        const { rows: [estado] } = await control.query(`
            SELECT to_regclass('plataforma_migraciones') AS versiones,
                to_regclass('plataforma_suscripciones') AS suscripciones
        `);
        assert.deepEqual(estado, { versiones: null, suscripciones: null });
        await control.query('ALTER TABLE plataforma_cobros RENAME TO legado_simulado');
        await instalar();
        const { rows } = await control.query('SELECT version FROM plataforma_migraciones ORDER BY version');
        assert.deepEqual(rows.map(fila => fila.version), [1, 2, 3]);
        assert.equal((await control.query('SELECT FROM plataforma_cobros')).rowCount, 0);
        assert.equal((await control.query("SELECT to_regclass('plataforma_pruebas') AS tabla")).rows[0].tabla, null);
    }));

prueba('control v3 sin cobros, actualización concurrente, historial, reinstalación y cierre fuera del laboratorio',
    async ({ control, csrf, pacto }) => {
        const versiones = async () => (await control.query('SELECT * FROM plataforma_migraciones ORDER BY version')).rows;
        const inicial = await versiones();
        assert.deepEqual(inicial.map(fila => fila.version), [1, 2, 3]);
        assert.equal((await registrar(pacto)).status, 503);
        const actualizar = () => ejecutarMigracionesPlataforma({ cobros: true });
        await Promise.all([actualizar(), actualizar()]);
        const guardado = datos(await registrar(pacto));
        await ejecutarMigracionesPlataforma({ pruebas: true });
        await actualizar();
        assert.deepEqual(await versiones(), inicial);
        assert.deepEqual(datos(await registrar(pacto)), guardado);
        const url = process.env.POSTGRES_TEST_URL;
        try {
            delete process.env.POSTGRES_TEST_URL;
            await assert.rejects(actualizar(), /temporal/);
            assert.equal((await mensual({ csrf, mes: periodo })).status, 503);
        } finally {
            process.env.POSTGRES_TEST_URL = url;
        }
    }, { instalar: false });

prueba('dos empresas, cambio de tarifa y mes, reintento concurrente y reversión posterior',
    async ({ control, uno, dos, actor, csrf, pacto, pago, reversion }) => {
        const ficha = () => consultar({ csrf, tenantId: uno, periodo });
        const suscripciones = async () => (await control.query('SELECT * FROM plataforma_suscripciones ORDER BY tenant_id, revision')).rows;
        await control.query(`
            INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
            VALUES ($1, 1, 'estandar', 1, $2)
        `, [uno, randomUUID()]);
        await control.query(`
            INSERT INTO plataforma_suscripciones (tenant_id, revision, operacion_id, tipo, efectiva_desde, vence_el, dia_ancla)
            VALUES ($1, 2, $2, 'renovar', '2024-02-20', '2024-04-01', 1)
        `, [uno, randomUUID()]);
        const antes = await suscripciones();
        assert.deepEqual(datos(await mensual({ csrf, mes: periodo })), { mes: periodo, porMoneda: [], saldos: [] });
        assert.equal(datos(await ficha()).saldo, null);
        datos(await registrar(pacto));
        const otro = { ...pacto, tenantId: dos, operacionId: randomUUID(), moneda: 'USD', importeMenor: 2501 };
        datos(await registrar(otro));
        datos(await registrar({ ...pago, tenantId: dos, operacionId: randomUUID(), moneda: 'USD',
            origenId: otro.operacionId, importeMenor: 501 }));
        await control.query(`
            INSERT INTO plataforma_planes (codigo, version, comparacion, precio_menor, moneda, efectiva_desde, operacion_id)
            VALUES ('estandar', 2, 'general', 18000, 'BOB', now(), $1)
        `, [randomUUID()]);
        await control.query(`
            INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
            VALUES ($1, 2, 'estandar', 2, $2)
        `, [uno, randomUUID()]);
        datos(await registrar(pago));
        assert.equal(datos(await ficha()).saldo.saldoMenor, '6000');
        const segundo = { ...pago, operacionId: randomUUID(), fechaEfectiva: '2024-03-01', importeMenor: 6000, referencia: 'REC-2' };
        const [a, b] = await Promise.all([registrar(segundo), registrar(segundo)]);
        assert.deepEqual(datos(a), datos(b));
        assert.deepEqual(datos(await registrar(segundo)), datos(a));
        assert.deepEqual(datos(await ficha()).saldo, { tenantId: uno, periodo, moneda: 'BOB',
            esperadoMenor: '10000', abonadoNetoMenor: '10000', saldoMenor: '0' });

        const correccion = datos(await registrar(reversion));
        assert.deepEqual(datos(await registrar(reversion)), correccion);
        assert.equal(datos(await registrar(pago)).operacionId, pago.operacionId);
        const { historial, saldo } = datos(await ficha());
        assert.equal(saldo.abonadoNetoMenor, '6000');
        assert.equal(saldo.saldoMenor, '4000');
        assert.deepEqual(historial.map(fila => [fila.tipo, fila.importeMenor, fila.origenId]), [
            ['compromiso', 10000, null], ['pago', 4000, pacto.operacionId],
            ['pago', 6000, pacto.operacionId], ['reversion', 4000, pago.operacionId]
        ]);
        assert.ok(historial.every(fila => fila.actor === actor && fila.tenantId === uno));
        assert.deepEqual(datos(await mensual({ csrf, mes: periodo })), {
            mes: periodo, porMoneda: [
                { moneda: 'BOB', esperadoMenor: '10000', recibidoNetoMenor: '4000' },
                { moneda: 'USD', esperadoMenor: '2501', recibidoNetoMenor: '501' }
            ], saldos: [saldo, { tenantId: dos, periodo, moneda: 'USD', esperadoMenor: '2501',
                abonadoNetoMenor: '501', saldoMenor: '2000' }]
        });
        for (const [mes, recibidoNetoMenor] of [['2024-03', '6000'], ['2024-04', '-4000']]) {
            assert.deepEqual(datos(await mensual({ csrf, mes })), {
                mes, porMoneda: [{ moneda: 'BOB', esperadoMenor: '0', recibidoNetoMenor }], saldos: []
            });
        }
        assert.deepEqual(await suscripciones(), antes);
        const auditoria = await control.query(`
            SELECT actor, destino, resultado, motivo FROM plataforma_eventos
            WHERE operacion = 'cobros.registrar' AND correlacion = $1
        `, [segundo.operacionId]);
        assert.deepEqual(auditoria.rows, Array(3).fill({ actor, destino: uno, resultado: 'aceptado', motivo: 'ok' }));
    });

prueba('el mes acredita 100 una sola vez y queda en 60 tras la rectificación del mismo mes',
    async ({ csrf, pacto, pago, reversion }) => {
        const mes = async () => datos(await mensual({ csrf, mes: periodo })).porMoneda;
        datos(await registrar(pacto));
        assert.deepEqual(await mes(), [{ moneda: 'BOB', esperadoMenor: '10000', recibidoNetoMenor: '0' }]);
        datos(await registrar(pago));
        const segundo = { ...pago, operacionId: randomUUID(), referencia: 'REC-2', importeMenor: 6000 };
        datos(await registrar(segundo));
        datos(await registrar(segundo));
        assert.deepEqual(await mes(), [{ moneda: 'BOB', esperadoMenor: '10000', recibidoNetoMenor: '10000' }]);
        datos(await registrar({ ...reversion, fechaEfectiva: pago.fechaEfectiva }));
        assert.deepEqual(await mes(), [{ moneda: 'BOB', esperadoMenor: '10000', recibidoNetoMenor: '6000' }]);
    });

prueba('saldo en competencia, referencias, UUID incompatibles y reversión única e íntegra',
    async ({ control, uno, dos, csrf, pacto, pago, reversion }) => {
        datos(await registrar(pacto));
        const ficha = async () => datos(await consultar({ csrf, tenantId: uno, periodo }));
        const esperando = { ...pacto, operacionId: randomUUID(), referencia: 'PAC-2', moneda: 'USD' };
        assert.equal((await registrar(esperando)).status, 409);
        assert.equal((await registrar({ ...pacto, tenantId: dos })).status, 409);
        assert.equal((await registrar({ ...pacto, tenantId: randomUUID() })).status, 404);
        for (const cambio of [
            { tenantId: dos }, { moneda: 'USD' }, { periodo: '2024-03' },
            { importeMenor: 10001 }, { fechaEfectiva: '9999-01-01' }
        ]) assert.equal((await registrar({ ...pago, ...cambio })).status, 409);
        datos(await registrar(pago));
        assert.equal((await registrar({ ...pago, importeMenor: 4001 })).status, 409);
        assert.equal((await registrar({ ...pago, operacionId: randomUUID() })).status, 409);
        for (const cambio of [
            { origenId: pacto.operacionId }, { importeMenor: 2000 }, { fechaEfectiva: '2024-02-28' },
            { tenantId: dos }, { moneda: 'USD' }, { periodo: '2024-03' }
        ]) assert.equal((await registrar({ ...reversion, ...cambio })).status, 409);
        const disputar = (base, referencia) => registrar({ ...base, operacionId: randomUUID(), referencia });
        const abonos = await Promise.all([disputar(pago, 'REC-2'), disputar(pago, 'REC-3')]);
        assert.deepEqual(abonos.map(r => r.status).sort(), [200, 409]);
        assert.equal((await ficha()).saldo.saldoMenor, '2000');
        const reversos = await Promise.all([disputar(reversion, 'REV-2'), disputar(reversion, 'REV-3')]);
        assert.deepEqual(reversos.map(r => r.status).sort(), [200, 409]);
        assert.equal((await ficha()).saldo.saldoMenor, '6000');
        datos(await disputar({ ...pago, importeMenor: 6000, fechaEfectiva: '2024-04-02' }, 'REC-4'));
        const { saldo, historial } = await ficha();
        assert.equal(saldo.saldoMenor, '0');
        assert.equal(historial.length, 5);
        await assert.rejects(control.query('UPDATE plataforma_cobros SET importe_menor = 1 WHERE operacion_id = $1',
            [pago.operacionId]), /solo inserción/);
        assert.deepEqual(await ficha(), { tenantId: uno, periodo, saldo, historial });
    });

prueba('HTTPS simulado, ingreso, CSRF, origen y permisos vigentes en cada acción',
    async ({ t, control, uno, actor, peticion, csrf, pacto }) => {
        const intentos = [
            [registrar, pacto], [consultar, { tenantId: uno, csrf, periodo }], [mensual, { csrf, mes: periodo }]
        ];
        const advertencias = [];
        t.mock.method(console, 'warn', mensaje => advertencias.push(mensaje));
        async function denegar(cambio = {}, estados = [401, 403]) {
            for (const [accion, entrada] of intentos) {
                const respuesta = await accion({ ...entrada, ...cambio });
                assert.equal(respuesta.ok, false);
                assert.ok(estados.includes(respuesta.status), 'Se esperaba denegación, llegó ' + respuesta.status);
                assert.ok(!respuesta.data);
            }
        }
        datos(await mensual({ csrf, mes: periodo }));
        for (const [nombre, cambio] of [['host', 'uno.admicash.com'], ['origin', 'https://uno.admicash.com'],
            ['x-panel-ingress', 'invalido']]) {
            const original = peticion.get(nombre);
            peticion.set(nombre, cambio);
            await denegar({}, nombre === 'host' ? [404] : [403]);
            peticion.set(nombre, original);
        }
        await denegar({ csrf: 'invalido' });
        const cambiar = permisos => control.query('UPDATE plataforma_identidad SET permisos = $2 WHERE id = $1', [actor, permisos]);
        await cambiar(['sesion', 'cobros.leer', 'cobros.gestionar']);
        await denegar();
        await cambiar(['sesion', 'negocios.leer']);
        await denegar();
        await cambiar(['sesion', 'negocios.leer', 'cobros.leer']);
        datos(await mensual({ csrf, mes: periodo }));
        assert.equal((await registrar(pacto)).status, 403);
        await cambiar(['sesion', 'negocios.leer', 'cobros.gestionar']);
        assert.equal((await registrar({ ...pacto, actor: randomUUID() })).status, 400);
        assert.equal((await registrar({ ...pacto, motivo: 'privado' })).status, 400);
        datos(await registrar(pacto));
        assert.equal((await consultar({ tenantId: uno, csrf, periodo })).status, 403);
        await cambiar(['sesion', 'negocios.leer', 'cobros.leer', 'cobros.gestionar']);
        await control.query('UPDATE plataforma_sesiones SET revocada_en = now() WHERE actor = $1', [actor]);
        await denegar();
        const { rows } = await control.query('SELECT * FROM plataforma_eventos');
        assert.ok(rows.some(e => e.operacion === 'cobros.registrar' && e.resultado === 'rechazado' && e.motivo === 'permiso'));
        assert.ok(rows.some(e => e.operacion === 'cobros.registrar' && e.resultado === 'aceptado' && e.actor === actor));
        assert.ok(advertencias.length > 0);
        const registro = JSON.stringify({ rows, advertencias });
        for (const privado of [csrf, peticion.get('cookie').split('=')[1], process.env.PANEL_PROXY_SECRET,
            pacto.referencia, 'privado']) assert.equal(registro.includes(privado), false);
    }, { https: true });

prueba('rechaza dos sesiones POS con el mismo ID local y un contexto de negocio aun con cookie central',
    async ({ t, pools, control, uno, dos, peticion, csrf, pacto }) => {
        t.mock.method(console, 'warn', () => {});
        const cookie = peticion.get('cookie');
        const origen = peticion.get('origin');
        const host = peticion.get('host');
        for (const [slug, tenantId] of Object.entries({ uno, dos })) {
            const pool = pools[slug];
            await ejecutarMigracionesEnPool(pool);
            await pool.query(`INSERT INTO usuarios (id, tenant_id, nombre, nombre_usuario, pin_o_password, rol)
                VALUES (1, $1, 'Cajero', 'cajero', 'simulado', 'user')`, [tenantId]);
            await pool.query(`INSERT INTO dispositivos_pos (id, tenant_id, nombre, clave_publica, estado, creado_por)
                VALUES (1, $1, 'Terminal', 'simulada', 'activo', 1)`, [tenantId]);
            const contexto = contextoOperativo(pool, slug, tenantId);
            const token = await ejecutarConContextoTenant(contexto, () =>
                crearTokenSesion({ id: 1, nombre: 'Cajero', rol: 'user', deviceId: 1, tenantId }));
            const local = cabecerasNegocio(slug, token);
            for (const [clave, valor] of local) peticion.set(clave, valor);
            assert.equal((await registrar(pacto)).status, 404);
            peticion.set('host', host);
            peticion.set('origin', origen);
            for (const respuesta of [await registrar(pacto), await consultar({ tenantId, periodo, csrf }),
                await mensual({ mes: periodo, csrf })]) {
                assert.ok([401, 403].includes(respuesta.status));
                assert.ok(!respuesta.data);
            }
            peticion.set('cookie', cookie);
            await ejecutarConContextoTenant(contexto, async () => {
                assert.equal((await registrar(pacto)).status, 403);
                assert.equal((await mensual({ mes: periodo, csrf })).status, 403);
            });
            assert.equal((await pool.query("SELECT to_regclass('plataforma_cobros') AS tabla")).rows[0].tabla, null);
        }
        assert.equal((await control.query('SELECT FROM plataforma_cobros')).rowCount, 0);
        datos(await registrar(pacto));
    }, { locales: true });

prueba('un fallo de auditoría revierte también el movimiento y permite el reintento',
    async ({ t, control, pacto, pago }) => {
        t.mock.method(console, 'warn', () => {});
        datos(await registrar(pacto));
        await control.query(`
            CREATE FUNCTION impedir_evento_cobro() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF NEW.operacion = 'cobros.registrar' THEN RAISE EXCEPTION 'Fallo sintético'; END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER impedir_evento BEFORE INSERT ON plataforma_eventos
                FOR EACH ROW EXECUTE FUNCTION impedir_evento_cobro()
        `);
        assert.equal((await registrar(pago)).status, 503);
        const contar = async () => (await control.query(
            'SELECT FROM plataforma_cobros WHERE operacion_id = $1', [pago.operacionId])).rowCount;
        assert.equal(await contar(), 0);
        await control.query('ALTER TABLE plataforma_eventos DISABLE TRIGGER impedir_evento');
        datos(await registrar(pago));
        assert.equal(await contar(), 1);
    });
