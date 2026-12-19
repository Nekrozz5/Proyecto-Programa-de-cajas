const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool, crearEsquemaDePrueba } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, enTransaccion } = require('../../server/repositories/db');
const { abrirCaja, cerrarCaja, reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { consultarDiferencias } = require('../../server/repositories/diferencias.repo');
const { crearTokenSesion } = require('../../server/lib/sesion');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL aislado' };

async function prepararUsuarios(pool, contexto) {
    await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Propiedad', 'propiedad', 'sintetico', 'propietario'),
               ($1, 'Administración', 'admin', 'sintetico', 'admin'),
               ($1, 'Operador', 'cajero', 'sintetico', 'user'),
               ($1, 'Técnico', 'tecnico', 'sintetico', 'developer'),
               ($1, 'Suplente', 'suplente', 'sintetico', 'user')`, [contexto.tenantId]);
    await pool.query("INSERT INTO cajas_fisicas (nombre) VALUES ('Principal'), ('Barra')");
}

function revision(contexto, filtros) {
    return ejecutarConContextoTenant(contexto, () =>
        consultarDiferencias({ tenantId: contexto.tenantId, rol: 'admin', id: 2 }, filtros));
}

test('diferencias vigentes por titular, signos, QR ausente, reaperturas y contiendas', opciones, async () => {
    await conBasesPostgres(['operativa'], async ({ operativa }) => {
        const contexto = contextoOperativo(operativa);
        await ejecutarMigracionesEnPool(operativa);
        await prepararUsuarios(operativa, contexto);
        const conTenant = fn => ejecutarConContextoTenant(contexto, fn);
        const primero = await conTenant(() => abrirCaja(3, 100, 1));
        const cerrarPrimero = () => cerrarCaja(primero, 97, 2, null, 'Faltante contado');
        const instantanea = async () => {
            const [cajas, eventos, correos] = await Promise.all([
                operativa.query('SELECT * FROM cajas ORDER BY id'),
                operativa.query('SELECT * FROM eventos_auditoria ORDER BY id'),
                operativa.query('SELECT * FROM correos_cierre ORDER BY caja_id, veces_reabierta')
            ]);
            return [cajas.rows, eventos.rows, correos.rows];
        };
        const inicial = await instantanea();
        assert.deepEqual((await revision(contexto)).cierres, []);
        await assert.rejects(conTenant(() => cerrarCaja(primero, 97, 5, null, 'Prueba')), /Permiso denegado/);
        await assert.rejects(conTenant(() => cerrarCaja(primero, 97, 3)), /motivo/);
        await assert.rejects(conTenant(() => enTransaccion(async () => {
            await cerrarPrimero();
            throw new Error('Rollback deliberado');
        })), /Rollback deliberado/);
        assert.deepEqual(await instantanea(), inicial);
        const carreraCierre = await Promise.allSettled([conTenant(cerrarPrimero), conTenant(cerrarPrimero)]);
        assert.equal(carreraCierre.filter(r => r.status === 'fulfilled').length, 1);
        assert.match(carreraCierre.find(r => r.status === 'rejected').reason.message, /ya fue cerrada/);
        const segundo = await conTenant(() => abrirCaja(3, 100, 2));
        await conTenant(() => cerrarCaja(segundo, 102, 3, 0, 'Sobrante contado'));

        const inicialCerrado = await revision(contexto);
        assert.equal(inicialCerrado.totales.turnos, 2);
        assert.equal(inicialCerrado.totales.turnosConDiferencia, 2);
        assert.deepEqual(inicialCerrado.totales.efectivo, {
            neto: -1, absoluto: 5, frecuencia: 2, faltantes: 1, sobrantes: 1, declarados: 2, sinDato: 0, fueraDeEscala: 0
        });
        assert.deepEqual(inicialCerrado.totales.qr, {
            neto: 0, absoluto: 0, frecuencia: 0, faltantes: 0, sobrantes: 0, declarados: 1, sinDato: 1, fueraDeEscala: 0
        });
        const primerCierre = inicialCerrado.cierres.find(c => c.turnoId === String(primero));
        assert.equal(primerCierre.operadorId, '3');
        assert.equal(primerCierre.cerradoPorId, '2');
        assert.equal(primerCierre.reabiertoPorId, null);
        assert.equal(primerCierre.diferenciaQr, null);
        assert.equal(inicialCerrado.porOperador.length, 1);
        assert.equal(inicialCerrado.porOperador[0].operadorId, '3');
        assert.deepEqual(inicialCerrado.porOperador[0].efectivo, inicialCerrado.totales.efectivo);
        assert.equal((await revision(contexto, { operadorId: '3', cajaFisicaId: '1' })).totales.efectivo.neto, -3);
        assert.deepEqual((await revision(contexto, { cajaFisicaId: '1' })).totales.qr, {
            neto: null, absoluto: null, frecuencia: 0, faltantes: 0, sobrantes: 0, declarados: 0, sinDato: 1, fueraDeEscala: 0
        });
        assert.equal((await revision(contexto, { operadorId: '3', cajaFisicaId: '2' })).totales.efectivo.neto, 2);
        assert.equal((await revision(contexto, { operadorId: '5' })).totales.turnos, 0);
        assert.equal((await revision(contexto, { tipo: 'faltante', medio: 'efectivo' })).totales.efectivo.neto, -3);
        assert.equal((await revision(contexto, { tipo: 'sobrante' })).totales.efectivo.neto, 2);
        assert.equal((await revision(contexto, { tipo: 'faltante', medio: 'qr' })).cierres.length, 0);

        const cerrado = await instantanea();
        await assert.rejects(conTenant(cerrarPrimero), /ya fue cerrada/);
        await assert.rejects(conTenant(() => reabrirCajaConPermiso(3, primero, 'Revisión')), /Permiso denegado/);
        await assert.rejects(conTenant(() => reabrirCajaConPermiso(1, primero, ' ')), /motivo/);
        assert.deepEqual(await instantanea(), cerrado);
        const reabrir = () => reabrirCajaConPermiso(1, primero, 'Revisión del conteo');
        const carreraReapertura = await Promise.allSettled([conTenant(reabrir), conTenant(reabrir)]);
        assert.equal(carreraReapertura.filter(r => r.status === 'fulfilled').length, 1);
        assert.match(carreraReapertura.find(r => r.status === 'rejected').reason.message, /ya se encuentra abierto/);
        const reabierto = await instantanea();
        await assert.rejects(conTenant(reabrir), /ya se encuentra abierto/);
        assert.deepEqual(await instantanea(), reabierto);
        const durante = await revision(contexto);
        assert.equal(durante.totales.turnos, 1);
        assert.equal(durante.totales.efectivo.neto, 2);
        const anterior = durante.cierres.find(c => c.turnoId === String(primero));
        assert.equal(anterior.vigente, false);
        assert.equal(anterior.diferenciaEfectivo, -3);
        assert.equal(anterior.sustituidoPorId, '1');
        assert.equal(anterior.eventoCierreId, primerCierre.eventoCierreId);

        await conTenant(() => cerrarCaja(primero, 99.99, 3, 0.02, 'Recuento'));
        const final = await revision(contexto);
        assert.equal(final.cierres.length, 3);
        assert.equal(final.totales.turnos, 2);
        assert.deepEqual(final.totales.efectivo, {
            neto: 1.99, absoluto: 2.01, frecuencia: 2, faltantes: 1, sobrantes: 1, declarados: 2, sinDato: 0, fueraDeEscala: 0
        });
        assert.equal(final.totales.qr.neto, 0.02);
        assert.equal(final.totales.qr.frecuencia, 1);
        const nuevo = final.cierres.find(c => c.turnoId === String(primero) && c.vigente);
        assert.equal(nuevo.version, 1);
        assert.equal(nuevo.cerradoPorId, '3');
        assert.equal(nuevo.reabiertoPorId, '1');
        assert.equal(nuevo.eventoReaperturaAnteriorId, anterior.eventoReaperturaPosteriorId);
        assert.equal(nuevo.diferenciaEfectivo, -0.01);
        assert.equal(nuevo.diferenciaQr, 0.02);
        const faltantes = await revision(contexto, { tipo: 'faltante', medio: 'efectivo' });
        assert.equal(faltantes.cierres.length, 2);
        assert.equal(faltantes.totales.turnos, 1);
        assert.equal(faltantes.totales.efectivo.neto, -0.01);
        assert.equal((await revision(contexto, { tipo: 'sobrante', medio: 'qr' })).totales.turnos, 1);
        assert.deepEqual(await revision(contexto), final);
        const tercero = await conTenant(() => abrirCaja(5, 10, 1));
        await conTenant(() => cerrarCaja(tercero, 9, 5, null, 'Faltante suplente'));
        const agrupado = await revision(contexto);
        assert.equal(agrupado.porOperador.length, 2);
        assert.equal(agrupado.porOperador.find(r => r.operadorId === '3').efectivo.neto, 1.99);
        assert.equal(agrupado.porOperador.find(r => r.operadorId === '5').efectivo.neto, -1);
        await conTenant(reabrir);
        await conTenant(() => cerrarCaja(primero, 100, 2, 0));
        const terceraVersion = await revision(contexto, { operadorId: '3' });
        assert.equal(terceraVersion.totales.turnos, 2);
        assert.equal(terceraVersion.totales.efectivo.neto, 2);
        assert.equal(terceraVersion.totales.efectivo.absoluto, 2);
        assert.equal(terceraVersion.totales.efectivo.frecuencia, 1);
        assert.deepEqual(terceraVersion.cierres.filter(c => c.turnoId === String(primero))
            .map(c => [c.version, c.vigente, c.diferenciaEfectivo]), [
            [2, true, 0], [1, false, -0.01], [0, false, -3]
        ]);
    });
});

test('cierres heredados, fecha boliviana y ausencia de actor histórico', opciones, async () => {
    await conBasesPostgres(['operativa'], async ({ operativa }) => {
        const contexto = contextoOperativo(operativa);
        await crearEsquemaDePrueba(operativa, 7);
        await prepararUsuarios(operativa, contexto);
        // Dos instantes separados por un microsegundo a medianoche de Bolivia.
        await operativa.query(`INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial, estado, fecha_cierre,
            efectivo_esperado, efectivo_real, diferencia_efectivo, qr_esperado, qr_real, diferencia_qr)
            VALUES (3, 1, 100, 'cerrada', '2026-01-02 03:59:59.999999+00', 100, 99, -1, 4, NULL, 0),
                   (3, 2, 100, 'cerrada', '2026-01-02 04:00:00+00', 100, 102, 2, 4, 0, -4),
                   (5, 1, 100, 'cerrada', '2026-01-03 04:00:00+00', 100, 99.999, -0.001, NULL, NULL, NULL)`);
        await ejecutarMigracionesEnPool(operativa);
        const primero = await revision(contexto, { desde: '2026-01-01', hasta: '2026-01-01' });
        assert.equal(primero.cierres.length, 1);
        assert.equal(primero.cierres[0].fechaCierre, '2026-01-01 23:59:59.999999');
        assert.equal(primero.cierres[0].cerradoPorId, null);
        assert.equal(primero.cierres[0].eventoCierreId, null);
        assert.equal(primero.cierres[0].diferenciaQr, null);
        assert.equal(primero.totales.efectivo.neto, -1);
        const segundo = await revision(contexto, { desde: '2026-01-02', hasta: '2026-01-02' });
        assert.equal(segundo.cierres.length, 1);
        assert.equal(segundo.totales.efectivo.neto, 2);
        assert.equal(segundo.totales.qr.neto, -4);
        assert.equal(segundo.totales.qr.absoluto, 4);
        const fueraDeEscala = await revision(contexto, { desde: '2026-01-03', hasta: '2026-01-03' });
        assert.equal(fueraDeEscala.cierres[0].diferenciaEfectivo, null);
        assert.equal(fueraDeEscala.cierres[0].diferenciaEfectivoFueraDeEscala, '-0.001');
        assert.equal(fueraDeEscala.totales.efectivo.fueraDeEscala, 1);
        assert.equal(fueraDeEscala.totales.efectivo.sinDato, 0);
        assert.equal(fueraDeEscala.totales.efectivo.neto, null);
        await ejecutarConContextoTenant(contexto, () => reabrirCajaConPermiso(1, 1, 'Revisión histórica'));
        const historico = await revision(contexto, { hasta: '2026-01-01' });
        assert.equal(historico.cierres.length, 1);
        assert.equal(historico.cierres[0].vigente, false);
        assert.equal(historico.cierres[0].cerradoPorId, null);
        assert.equal(historico.cierres[0].sustituidoPorId, '1');
        assert.equal(historico.totales.turnos, 0);
    });
});

test('acción administrativa: sesión real, roles, aislamiento y contrato de errores', opciones, async t => {
    const { consultarDiferenciasAction } = await import('../../server/actions/diferencias.actions.js');
    let token;
    t.mock.method(require('next/headers'), 'cookies', async () => ({
        get: nombre => nombre === 'pos_session' && token ? { value: token } : undefined
    }));
    const secreto = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = randomBytes(32).toString('hex');
    t.after(() => {
        if (secreto === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = secreto;
    });
    await conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url });
        await ejecutarMigracionesControl();
        async function denegado(status, filtros) {
            const respuesta = await consultarDiferenciasAction(filtros);
            assert.equal(respuesta.ok, false);
            assert.equal(respuesta.status, status);
            assert.equal(respuesta.data, null);
        }
        await denegado(401);
        const contextos = {};
        for (const [slug, conteo] of [['uno', 97], ['dos', 102]]) {
            const pool = pools[slug];
            const contexto = contextoOperativo(pool, slug);
            contextos[slug] = contexto;
            await ejecutarMigracionesEnPool(pool);
            await prepararUsuarios(pool, contexto);
            await pools.control.query(`INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
                VALUES ($1, $2, $2, $3)`, [contexto.tenantId, slug, plan[slug].base]);
            await pool.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
                VALUES ($1, 'Terminal', 'sintetica', 'activo', 1)`, [contexto.tenantId]);
            await ejecutarConContextoTenant(contexto, async () => {
                const turno = await abrirCaja(3, 100, 1);
                assert.equal(String(turno), '1');
                await cerrarCaja(turno, conteo, 2, null, 'Revisión');
                await abrirCaja(3, 50, 2);
            });
        }
        for (const [slug, neto] of [['uno', -3], ['dos', 2]]) {
            const { tenantId } = contextos[slug];
            const ingresar = async (rol, id) => {
                token = await crearTokenSesion({ id, rol, nombre: rol, tenantId, deviceId: 1 });
            };
            await ingresar('user', 3);
            await denegado(403);
            await denegado(403, { operadorId: '3', rol: 'admin' });
            for (const [rol, id] of [['propietario', 1], ['admin', 2], ['developer', 4]]) {
                await ingresar(rol, id);
                const respuesta = await consultarDiferenciasAction({ operadorId: '3', cajaFisicaId: '1' });
                assert.equal(respuesta.ok, true, respuesta.error);
                assert.equal(respuesta.data.totales.efectivo.neto, neto);
                assert.equal(respuesta.data.cierres.length, 1);
                assert.equal(respuesta.data.cierres[0].turnoId, '1');
                assert.doesNotMatch(JSON.stringify(respuesta.data), /esperado|efectivoReal|qrReal|sintetico/i);
                assert.equal((await consultarDiferenciasAction({ cajaFisicaId: '2' })).data.cierres.length, 0);
            }
            for (const filtros of [null, { tenantId }, { operadorId: -1 }, { cajaFisicaId: '9223372036854775808' },
                { desde: '2026-02-29' }, { desde: '2026-02-02', hasta: '2026-02-01' },
                { tipo: 'cualquiera' }, { medio: 'tarjeta' }]) {
                await denegado(400, filtros);
            }
            await pools[slug].query('UPDATE sesiones_admin SET revocada_en = now() WHERE usuario_id = 4');
            await denegado(401);
        }
        await assert.rejects(ejecutarConContextoTenant(contextos.uno, () =>
            consultarDiferencias({ tenantId: contextos.dos.tenantId, rol: 'admin', id: 2 })), { status: 403 });
    });
});
