const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { prepararVersion, actualizar, verificarHistorial } = require('../fixtures/migrations');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const {
    consultarDiario, guardarProgramacion, prepararDiario, reservarEnvio, iniciarEnvio, finalizarEnvio
} = require('../../server/repositories/diario.repo');
const { procesarDiario } = require('../../scripts/reporte-diario');
const { abrirCaja, cerrarCaja, reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { configurarTransporterPrueba, enviarReporteDiario } = require('../../server/lib/mailer');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se necesita PostgreSQL de pruebas' };
const medianoche = new Date('2026-01-02T04:00:00Z');
const activar = { activo: true, hora: '00:00' };
const reloj = () => medianoche;
const despues = segundos => new Date(medianoche.getTime() + segundos * 1000);

async function preparar(pool, slug, tenantId, turnoAbierto = false) {
    const contexto = contextoOperativo(pool, slug, tenantId);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        SELECT $1, rol, rol, '', rol FROM unnest(ARRAY['propietario','admin','user','developer']) AS rol
    `, [contexto.tenantId]);
    await pool.query(`
        INSERT INTO cajas_fisicas (nombre) VALUES ('Principal');
        INSERT INTO productos (nombre, precio) VALUES ('Café', 10);
        INSERT INTO notificacion_destinatarios (email, activo, verificado)
        VALUES ('uno@example.test', 1, 1), ('dos@example.test', 1, 1),
               ('pendiente@example.test', 1, 0), ('baja@example.test', 0, 1),
               ('UNO@example.test', 1, 1), ('a@example.test,b@example.test', 1, 1);
    `);
    await pool.query(`
        INSERT INTO cajas (usuario_id, monto_inicial, estado, fecha_apertura, fecha_cierre)
        VALUES (1, 0, 'cerrada', '2026-01-01 00:00-04', '2026-01-01 11:00-04'),
               (1, 0, $1, '2026-01-01 11:00-04', $2)
    `, turnoAbierto ? ['abierta', null] : ['cerrada', '2026-01-02 01:00-04']);
    const titular = { id: 1, tenantId: contexto.tenantId };
    return { titular, conTenant: fn => ejecutarConContextoTenant(contexto, fn) };
}

async function movimientos(pool) {
    await pool.query(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, monto, metodo_pago, fecha_hora, estado)
        VALUES (1,1,'ingreso','venta',10.15,'mixto','2026-01-01 04:00Z','completado'),
               (2,1,'ingreso','venta',4.10,'qr','2026-01-02 03:59:59.999999Z','completado'),
               (2,1,'ingreso','venta',99,'qr','2026-01-02 04:00Z','completado'),
               (2,1,'ingreso','venta',30,'qr','2026-01-01 22:00Z','anulado'),
               (2,1,'ingreso','aporte_cambio',40,'efectivo','2026-01-01 23:00Z','completado'),
               (2,1,'ingreso','venta',45,'qr','2026-01-01 21:00Z','completado');
        INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
        VALUES (1,1,1,6,0,6),(1,1,1,4.15,0,4.15),(2,1,1,4.10,0,4.10),
               (3,1,1,99,0,99),(4,1,1,30,0,30);
        INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, monto, monto_qr, metodo_pago, fecha_hora)
        VALUES (2,1,'egreso','devolucion',1.05,1.05,'qr','2026-01-01 23:00Z');
        INSERT INTO devoluciones (movimiento_id, venta_id, clave, huella, rol_autorizante, motivo, resultado)
        VALUES (7,1,gen_random_uuid(),'prueba','admin','Retorno de prueba','{}');
        INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
        VALUES (1,'efectivo',6),(1,'qr',4.15),(2,'pedidos_ya',4.10),(4,'qr',30),(7,'qr',1.05);
    `);
}

test('CLI de comprobación sin escrituras, negocio activo y ningún destinatario habilitado', opciones, async () => {
    await conBasesPostgres(['control', 'local'], async ({ local }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ diario: plan.local.url });
        await ejecutarMigracionesControl();
        await ejecutarMigracionesEnPool(local);
        const tenant = await crearTenant({ nombre: 'Diario', slug: 'diario', databaseName: plan.local.base });
        const { titular, conTenant } = await preparar(local, 'diario', tenant.tenant_id);
        assert.deepEqual((await conTenant(() => consultarDiario(titular, undefined, medianoche))).programacion,
            { activo: false, hora: '07:00' });
        await conTenant(() => guardarProgramacion(titular, activar));
        const env = { ...process.env, REPORTE_DIARIO_MODO: 'interno', FORCE_COLOR: '0' };
        await assert.rejects(promisify(execFile)(process.execPath,
            ['scripts/reporte-diario.js', '--ejecutar'], { timeout: 20000, env }),
        error => error.code === 1 && /deshabilitada por REPORTE_DIARIO_MODO/.test(error.stderr));
        const { stdout } = await promisify(execFile)(process.execPath,
            ['scripts/reporte-diario.js', '--comprobar', 'diario', '2020-01-01'], {
                timeout: 20000, env
            });
        assert.match(stdout, /00:00/);
        assert.match(stdout, /destinatarios: 2\b/);
        assert.match(stdout, /vencido: true\b/);
        assert.doesNotMatch(stdout, /@/);
        assert.equal((await local.query('SELECT * FROM reportes_diarios')).rowCount, 0);
        await local.query('UPDATE notificacion_destinatarios SET activo = 0 WHERE activo = 1');
        assert.equal(await conTenant(() => prepararDiario(medianoche)), 'sin_destinatarios');
        assert.equal((await local.query('SELECT * FROM reportes_diarios')).rowCount, 0);
    });
});

test('diario sin panel a las 07:00, dos instancias, reinicio y arranque tardío por negocio', opciones, async () => {
    await conBasesPostgres(['control', 'a', 'b'], async ({ a, b }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ primero: plan.a.url, segundo: plan.b.url });
        await ejecutarMigracionesControl();
        const alta = async (pool, slug, base) => {
            await ejecutarMigracionesEnPool(pool);
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: base });
            return preparar(pool, slug, tenant.tenant_id, true);
        };
        const uno = await alta(a, 'primero', plan.a.base);
        const dos = await alta(b, 'segundo', plan.b.base);
        // Sin conexión para este negocio. Los otros dos deben seguir procesándose.
        await crearTenant({ nombre: 'Aislado', slug: 'aislado', databaseName: 'sin_conexion' });
        await movimientos(a);
        await a.query("INSERT INTO notificacion_destinatarios (email, verificado) VALUES ('duda@example.test',1)");
        const programar = (negocio, activo, hora = '07:00') =>
            negocio.conTenant(() => guardarProgramacion(negocio.titular, { activo, hora }));
        await programar(uno, true);
        await programar(dos, false, '08:17');

        // Cada proceso arranca el programador con el registro real del clúster de prueba.
        const hijo = `
            const { iniciarProcesadorReporteDiario } = require('./server/lib/procesador-reporte-diario');
            const { configurarTransporterPrueba } = require('./server/lib/mailer');
            const { cerrarPoolsPostgres } = require('./database/postgres');
            let ahora = new Date(process.env.INSTANTE);
            let siguiente;
            const intentos = [], buzon = [];
            configurarTransporterPrueba({ async sendMail({ to, messageId, subject, text }) {
                const mensaje = { to, messageId, subject, text, hora: ahora.toISOString() };
                intentos.push(mensaje);
                if (to === 'duda@example.test') throw Object.assign(new Error('privado'), { code: 'ETIMEDOUT' });
                if (to === 'dos@example.test' && ahora.getUTCHours() === 11 && ahora.getUTCMinutes() === 0) {
                    return { rejected: [to] };
                }
                buzon.push(mensaje);
                return { accepted: [to] };
            } });
            iniciarProcesadorReporteDiario({
                reloj: () => ahora,
                programar(ciclo, ms) {
                    siguiente = { ciclo, ms };
                    return { unref() {} };
                }
            });
            (async () => {
                for (let i = 0; i < Number(process.env.CICLOS); i++) {
                    ahora = new Date(+ahora + siguiente.ms);
                    await siguiente.ciclo();
                }
                console.log(JSON.stringify({ intentos, buzon, demora: siguiente.ms }));
            })().finally(cerrarPoolsPostgres);
        `;
        const arrancar = async (hora, ciclos = 1) => {
            const { stdout, stderr } = await promisify(execFile)(process.execPath, ['-e', hijo], {
                timeout: 20000, env: { ...process.env, REPORTE_DIARIO_MODO: 'interno',
                    INSTANTE: '2026-01-02T' + hora + ':00-04:00', CICLOS: String(ciclos) }
            });
            assert.match(stderr, /No se pudo procesar un negocio/);
            assert.doesNotMatch(stderr, /aislado|privado|@|sin_conexion|primero|segundo/);
            return JSON.parse(stdout);
        };
        assert.deepEqual(await arrancar('06:59'), { intentos: [], buzon: [], demora: 60_000 });
        assert.equal((await a.query('SELECT version FROM reportes_diarios')).rowCount, 0);
        const procesos = await Promise.all([arrancar('06:59', 2), arrancar('06:59', 2)]);
        const intentos = procesos.flatMap(p => p.intentos);
        assert.deepEqual(intentos.map(m => m.to).sort(), ['dos@example.test', 'duda@example.test', 'uno@example.test']);
        assert.ok(intentos.every(m => m.hora === '2026-01-02T11:00:00.000Z' &&
            m.subject.includes('2026-01-01') && m.text.includes('Total: 14,25 / 1,05 / 13,20')));
        const recibidos = procesos.flatMap(p => p.buzon);
        assert.deepEqual(recibidos.map(m => m.to), ['uno@example.test']);
        assert.equal((await b.query('SELECT version FROM reportes_diarios')).rowCount, 0);
        const reinicio = await arrancar('07:05');
        assert.deepEqual(reinicio.intentos, reinicio.buzon);
        assert.deepEqual(reinicio.buzon.map(m => m.messageId), [intentos.find(m => m.to === 'dos@example.test').messageId]);
        const vista = await uno.conTenant(() => consultarDiario(uno.titular, '2026-01-01', despues(30000)));
        assert.deepEqual(vista.envios.map(e => [e.estado, e.intentos]), [['enviado', 1], ['enviado', 2], ['incierto', 1]]);
        assert.equal(vista.resumenEmitido.netas, 1320);
        assert.equal(vista.version, 1);
        await programar(dos, true, '08:17');
        assert.deepEqual((await arrancar('08:16')).intentos, []);
        const tarde = await arrancar('14:37');
        assert.deepEqual(tarde.intentos, tarde.buzon);
        assert.deepEqual(tarde.buzon.map(m => m.to).sort(), ['dos@example.test', 'uno@example.test']);
        assert.ok(tarde.buzon.every(m => m.text.includes('Tickets: 0') && m.messageId.includes(dos.titular.tenantId)));
        assert.deepEqual((await arrancar('15:00')).intentos, []);
        for (const pool of [a, b]) {
            assert.deepEqual((await pool.query("SELECT to_char(fecha,'YYYY-MM-DD') AS dia, version FROM reportes_diarios")).rows,
                [{ dia: '2026-01-01', version: 1 }]);
        }
    });
});

test('dos negocios con IDs iguales, permisos vigentes, medios y límites locales', opciones, async () => {
    await conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        await ejecutarMigracionesEnPool(a);
        await ejecutarMigracionesEnPool(b);
        const uno = await preparar(a, 'primero');
        const dos = await preparar(b, 'segundo');
        await movimientos(a);
        const consultar = usuario => consultarDiario(usuario, '2026-01-01', medianoche);
        await uno.conTenant(async () => {
            for (const usuario of [dos.titular, { ...uno.titular, id: 2, rol: 'propietario' }, { ...uno.titular, id: 3 }]) {
                await assert.rejects(consultar(usuario), { status: 403 });
            }
            await assert.rejects(consultarDiario(uno.titular, '2026-01-02', medianoche), { status: 400 });
            const vista = await consultar(uno.titular);
            assert.equal(vista.destinatarios, 2);
            assert.deepEqual(vista.resumen, {
                tickets: 2, turnos: 2, cobradas: 1425, devoluciones: 105, netas: 1320, sinConciliar: 0,
                medios: {
                    efectivo: { cobradas: 600, devoluciones: 0, netas: 600 },
                    qr: { cobradas: 415, devoluciones: 105, netas: 310 },
                    pedidos_ya: { cobradas: 410, devoluciones: 0, netas: 410 },
                    yango: { cobradas: 0, devoluciones: 0, netas: 0 }
                }
            });
            assert.deepEqual(await consultar({ ...uno.titular, id: 4 }), vista);
            await a.query('UPDATE usuarios SET activo = 0 WHERE id = 4');
            await assert.rejects(consultar({ ...uno.titular, id: 4 }), { status: 403 });
        });
        assert.equal((await dos.conTenant(() => consultar(dos.titular))).resumen.netas, 0);
        for (const negocio of [uno, dos]) {
            await negocio.conTenant(async () => {
                await guardarProgramacion(negocio.titular, activar);
                await prepararDiario(medianoche);
            });
        }
        const primero = await uno.conTenant(() => reservarEnvio(medianoche));
        const segundo = await dos.conTenant(() => reservarEnvio(medianoche));
        assert.equal(primero.destinatario_id, segundo.destinatario_id);
        assert.notEqual(primero.messageId, segundo.messageId);
        assert.equal(await dos.conTenant(() => iniciarEnvio(primero, medianoche)), false);
        assert.equal(segundo.resumen.netas, 0);
        assert.equal(primero.resumen.netas, 1320);
    });
});

test('correo diario sin adjuntos, con transporte simulado y comprobación final antes de enviar', opciones, async () => {
    await conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        const { conTenant, titular } = await preparar(local, 'local');
        const enviados = [];
        configurarTransporterPrueba({ async sendMail(mensaje) {
            enviados.push(mensaje);
            return { accepted: [mensaje.to] };
        } });
        try {
            await conTenant(async () => {
                const vista = await consultarDiario(titular, undefined, medianoche);
                const trabajo = { ...vista, version: 2, email: 'uno@example.test', messageId: '<uno@example.test>' };
                assert.equal(await enviarReporteDiario(trabajo, async () => false), null);
                for (const email of ['pendiente@example.test', 'baja@example.test']) {
                    assert.equal(await enviarReporteDiario({ ...trabajo, email }, async () => true), 'cancelado');
                }
                assert.equal(enviados.length, 0);
                assert.equal(await enviarReporteDiario(trabajo, async () => true), 'enviado');
                assert.equal(enviados.length, 1);
                assert.equal(enviados[0].to, 'uno@example.test');
                assert.equal(enviados[0].attachments, undefined);
                assert.match(enviados[0].subject, /Corrección v2 .*2026-01-01/);
                assert.match(enviados[0].text, /Total: 0,00 \/ 0,00 \/ 0,00/);
                await local.query('INSERT INTO configuracion_smtp (id, activo) VALUES (1, 0)');
                assert.equal(await enviarReporteDiario(trabajo, async () => true), 'fallido');
                assert.equal(enviados.length, 1);
            });
        } finally {
            configurarTransporterPrueba();
        }
    });
});

test('reservas caducadas, baja durante la reserva, interrupción y timeout sin reenvío', opciones, async () => {
    await conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        const { titular, conTenant } = await preparar(local, 'local');
        await local.query("INSERT INTO notificacion_destinatarios (email, verificado) VALUES ('tres@example.test',1)");
        const mensajes = [];
        configurarTransporterPrueba({ async sendMail({ to }) {
            mensajes.push(to);
            throw Object.assign(new Error('Sin respuesta'), { code: 'ETIMEDOUT' });
        } });
        try {
            await conTenant(async () => {
                await guardarProgramacion(titular, activar);
                await prepararDiario(medianoche);
                const anterior = await reservarEnvio(medianoche);
                const interrumpido = await reservarEnvio(medianoche);
                assert.equal(await iniciarEnvio(interrumpido, medianoche), true);
                const baja = await reservarEnvio(medianoche);
                await local.query('UPDATE notificacion_destinatarios SET activo = 0 WHERE id = $1', [baja.destinatario_id]);
                assert.equal(await iniciarEnvio(baja, medianoche), false);
                assert.equal(await reservarEnvio(despues(299)), null);
                const vigente = await reservarEnvio(despues(300));
                assert.equal(vigente.messageId, anterior.messageId);
                assert.notEqual(vigente.reserva_token, anterior.reserva_token);
                assert.equal(await iniciarEnvio(anterior, despues(300)), false);
                assert.equal(await finalizarEnvio(anterior, 'fallido', despues(300)), false);
                await procesarDiario({ reloj: () => despues(600) });
                await procesarDiario({ reloj: () => despues(3600) });
                assert.deepEqual(mensajes, ['uno@example.test']);
                assert.equal(await finalizarEnvio(interrumpido, 'enviado', despues(3600)), false);
                const vista = await consultarDiario(titular, undefined, medianoche);
                assert.deepEqual(vista.envios.map(e => e.estado), ['incierto','incierto','cancelado']);
                assert.ok((await local.query('SELECT email FROM envios_diarios')).rows.every(r => r.email === null));
            });
        } finally {
            configurarTransporterPrueba();
        }
    });
});

test('hora programada, día sin ventas, cierre independiente y corrección explícita una sola vez', opciones, async () => {
    await conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        const { titular, conTenant } = await preparar(local, 'local');
        const mensajes = [];
        configurarTransporterPrueba({ async sendMail(m) {
            mensajes.push(m);
            return { accepted: [m.to] };
        } });
        try {
            await conTenant(async () => {
                const revisar = () => procesarDiario({ reloj: () => despues(120), fecha: '2026-01-01' });
                await guardarProgramacion(titular, { activo: true, hora: '00:01' });
                assert.equal((await procesarDiario({ reloj })).resultado, 'temprano');
                assert.equal(mensajes.length, 0);
                await procesarDiario({ reloj: () => despues(60) });
                assert.equal(mensajes.length, 2);
                assert.ok(mensajes.every(m => m.text.includes('Tickets: 0')));
                const id = await abrirCaja(1, 0);
                await cerrarCaja(id, 0, 1, null, '', { notificarCierre: true });
                await reabrirCajaConPermiso(1, id, 'Revisión tardía');
                await cerrarCaja(id, 0, 1, null, '', { notificarCierre: true });
                assert.equal((await local.query('SELECT * FROM correos_cierre')).rowCount, 2);
                assert.equal((await revisar()).resultado, 'existente');
                assert.equal(mensajes.length, 2);
                await movimientos(local);
                await procesarDiario({ reloj: () => despues(90) });
                const previa = await consultarDiario(titular, undefined, despues(100));
                assert.equal(previa.cambios, true);
                assert.equal(previa.resumenEmitido.netas, 0);
                assert.equal(previa.resumen.netas, 1320);
                assert.equal(mensajes.length, 2);
                await Promise.all([revisar(), revisar()]);
                await revisar();
                assert.equal(mensajes.length, 4);
                assert.equal(new Set(mensajes.map(m => m.messageId)).size, 4);
                assert.ok(mensajes.slice(2).every(m => m.subject.includes('Corrección v2')));
                const final = await consultarDiario(titular, undefined, despues(130));
                assert.deepEqual([final.version, final.correccion, final.cambios], [2, true, false]);
                assert.equal(final.envios.length, 4);
                await assert.rejects(local.query('UPDATE reportes_diarios SET resumen = $1 WHERE version = 1', [{}]));
            });
        } finally {
            configurarTransporterPrueba();
        }
    });
});

test('v26 a vigente, rechazo sin efectos, configuración repetible y reversión de toda la cola', opciones, async () => {
    await conBasesPostgres(['local'], async ({ local }) => {
        const historia = await prepararVersion(local, 26);
        const { titular, conTenant } = await preparar(local, 'local');
        await movimientos(local);
        await actualizar(local, historia);
        await actualizar(local, await verificarHistorial(local));
        await conTenant(async () => {
            const ver = () => consultarDiario(titular, undefined, medianoche);
            assert.equal((await ver()).resumen.netas, 1320);
            assert.equal((await procesarDiario({ reloj })).resultado, 'inactivo');
            await assert.rejects(guardarProgramacion({ ...titular, id: 2 }, activar), { status: 403 });
            await assert.rejects(guardarProgramacion(titular, { ...activar, hora: '24:00' }), { status: 400 });
            assert.equal((await local.query('SELECT * FROM programacion_diario')).rowCount, 0);
            for (let i = 0; i < 2; i++) assert.deepEqual(await guardarProgramacion(titular, activar), activar);
            assert.equal((await local.query('SELECT * FROM programacion_diario')).rowCount, 1);
            const vista = await procesarDiario({ reloj, comprobar: true });
            assert.equal(vista.vencido, true);
            assert.equal(vista.version, 0);
            assert.deepEqual(vista.envios, []);
            await local.query('ALTER TABLE envios_diarios ADD CONSTRAINT prueba_rechazar_segundo CHECK (destinatario_id <> 2)');
            await assert.rejects(prepararDiario(medianoche), { code: '23514' });
            assert.deepEqual(await ver(), vista);
        });
    });
});

test('dos fracciones de centavo no se compensan, el rechazo conserva la versión previa', opciones, async () => {
    await conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        const { titular, conTenant } = await preparar(local, 'local');
        await movimientos(local);
        await conTenant(async () => {
            await guardarProgramacion(titular, activar);
            await prepararDiario(medianoche);
            const inicial = (await local.query('SELECT * FROM envios_diarios ORDER BY destinatario_id')).rows;
            await local.query(`
                INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
                VALUES (1,'qr',0.005), (1,'qr',0.005)
            `);
            await assert.rejects(prepararDiario(medianoche, '2026-01-01'), { status: 409 });
            assert.equal((await local.query('SELECT * FROM reportes_diarios')).rowCount, 1);
            assert.deepEqual((await local.query('SELECT * FROM envios_diarios ORDER BY destinatario_id')).rows, inicial);
            await guardarProgramacion(titular, { ...activar, activo: false });
            assert.equal(await reservarEnvio(medianoche), null);
        });
    });
});

test('dos procesos al cambio de día y reintento exclusivo del buzón rechazado', opciones, async () => {
    await conBasesPostgres(['local'], async ({ local }, plan) => {
        await ejecutarMigracionesEnPool(local);
        const { titular, conTenant } = await preparar(local, 'local');
        await movimientos(local);
        // Un destinatario histórico puede haberse verificado antes de normalizar sus datos.
        await local.query('UPDATE notificacion_destinatarios SET email = $1 WHERE email = $2',
            ['\t Dos@example.test \t', 'dos@example.test']);
        await conTenant(() => guardarProgramacion(titular, activar));
        // Cada proceso tiene su pool, reloj, transporte y memoria independientes.
        const hijo = `
            const { Pool } = require('pg');
            const { ejecutarConContextoTenant } = require('./server/repositories/db');
            const { procesarDiario } = require('./scripts/reporte-diario');
            const { configurarTransporterPrueba } = require('./server/lib/mailer');
            const pool = new Pool({ connectionString: process.env.BASE_TEMPORAL });
            const tenantId = process.env.TENANT_TEMPORAL;
            configurarTransporterPrueba({ async sendMail({ to, messageId, text }) {
                console.log(JSON.stringify({ to, messageId, text }));
                return to === 'dos@example.test' ? { rejected: [to] } : { accepted: [to] };
            } });
            ejecutarConContextoTenant({ tenantId, tenant: { tenant_id: tenantId, slug: 'local' }, pool },
                () => procesarDiario({ reloj: () => new Date('2026-01-02T04:00Z') })).finally(() => pool.end());
        `;
        const lanzar = () => promisify(execFile)(process.execPath, ['-e', hijo], {
            timeout: 20000, env: { ...process.env, BASE_TEMPORAL: plan.local.url, TENANT_TEMPORAL: titular.tenantId }
        });
        const salidas = await Promise.all([lanzar(), lanzar()]);
        const iniciales = salidas.flatMap(r => r.stdout.trim().split('\n').filter(Boolean).map(linea => JSON.parse(linea)));
        assert.deepEqual(iniciales.map(m => m.to).sort(), ['dos@example.test', 'uno@example.test']);
        assert.equal(new Set(iniciales.map(m => m.messageId)).size, 2);
        assert.ok(iniciales.every(m => m.text.includes('Total: 14,25 / 1,05 / 13,20')));
        const reintentos = [];
        configurarTransporterPrueba({ async sendMail({ to, messageId, text }) {
            reintentos.push({ to, messageId, text });
            return { accepted: [to] };
        } });
        try {
            await conTenant(async () => {
                const ver = () => consultarDiario(titular, undefined, medianoche);
                const ciclo = s => procesarDiario({ reloj: () => despues(s) });
                assert.deepEqual((await ver()).envios.map(e => e.estado), ['enviado', 'fallido']);
                await ciclo(29);
                assert.deepEqual(reintentos, []);
                await Promise.all([ciclo(30), ciclo(30)]);
                await ciclo(3600);
                assert.deepEqual(reintentos, [iniciales.find(m => m.to === 'dos@example.test')]);
                assert.deepEqual((await ver()).envios.map(e => [e.estado, e.intentos]), [['enviado',1],['enviado',2]]);
            });
        } finally {
            configurarTransporterPrueba();
        }
    });
});
