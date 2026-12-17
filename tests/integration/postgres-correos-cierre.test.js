const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { promisify } = require('node:util');
const ExcelJS = require('exceljs');
const nodemailer = require('nodemailer');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant, enTransaccion } = require('../../server/repositories/db');
const { abrirCaja, cerrarCaja, reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { registrarIngresoEfectivo } = require('../../server/repositories/ventas.repo');
const { reprogramarCorreoCierre } = require('../../server/repositories/correos-cierre.repo');
const {
    crearDestinatarioPendiente, validarCodigoDestinatario, regenerarCodigoDestinatario,
    listarCorreosNotificacionVerificados, guardarConfiguracionSmtp, obtenerConfiguracionSmtp
} = require('../../server/repositories/notificaciones.repo');
const { configurarTransporterPrueba, enviarCodigoVerificacionEmail, enviarEmailPrueba } = require('../../server/lib/mailer');
const { procesarCorreosCierrePendientes } = require('../../server/lib/procesador-correos-cierre');

const primerDestino = 'primero@example.test';
const segundoDestino = 'segundo@example.test';
const ejecutarProceso = promisify(execFile);

test('el correo de cierre se recupera tras una caída, reserva de forma exclusiva y conserva cada arqueo', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async () => {
    await conBasesPostgres(['control', 'operativa'], async ({ operativa }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ cafeteria: plan.operativa.url });
        await ejecutarMigracionesControl();
        await ejecutarMigracionesEnPool(operativa);
        const tenant = await crearTenant({ nombre: 'Cafetería', slug: 'cafeteria', databaseName: plan.operativa.base });
        const contexto = contextoOperativo(operativa, tenant.slug, tenant.tenant_id);
        const conTenant = (fn) => ejecutarConContextoTenant(contexto, fn);
        const { rows: [operador] } = await operativa.query(`
            INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, 'Operador', 'operador', '', 'admin') RETURNING id
        `, [tenant.tenant_id]);
        await operativa.query("INSERT INTO cajas_fisicas (nombre) VALUES ('Terminal principal')");
        await operativa.query('INSERT INTO notificacion_destinatarios (email, verificado) VALUES ($1, 1), ($2, 1)', [primerDestino, segundoDestino]);
        await operativa.query(`
            INSERT INTO notificacion_destinatarios (email, verificado, activo)
            VALUES ($1, 0, 1), ($2, 1, 0)
        `, ['pendiente@example.test', 'inactivo@example.test']);

        const leerTrabajos = async () => (await operativa.query(`
            SELECT * FROM correos_cierre ORDER BY caja_id, veces_reabierta
        `)).rows;
        const cajaCarga = await conTenant(() => abrirCaja(operador.id, 0));
        await conTenant(() => cerrarCaja(cajaCarga, 0, operador.id));
        assert.deepEqual(await leerTrabajos(), []);

        const cajaId = await conTenant(() => abrirCaja(operador.id, 10));
        const cerrarConCorreo = (monto, observacion) => cerrarCaja(cajaId, monto, operador.id, null, observacion, { notificarCierre: true });
        await assert.rejects(conTenant(() => enTransaccion(async () => {
            await cerrarConCorreo(10, 'Cierre revertido');
            throw new Error('Reversión deliberada');
        })), /Reversión deliberada/);
        assert.deepEqual(await leerTrabajos(), []);
        assert.equal((await operativa.query('SELECT estado FROM cajas WHERE id = $1', [cajaId])).rows[0].estado, 'abierta');

        const cierres = await Promise.allSettled([
            conTenant(() => cerrarConCorreo(10, 'Primer cierre')),
            conTenant(() => cerrarConCorreo(10, 'Primer cierre'))
        ]);
        assert.equal(cierres.filter(({ status }) => status === 'fulfilled').length, 1);
        assert.match(cierres.find(({ status }) => status === 'rejected').reason.message, /ya fue cerrada/);
        assert.equal((await leerTrabajos()).length, 1);

        // El proceso muere después de la aceptación simulada y antes de actualizar PostgreSQL.
        const procesoInterrumpido = `
            const { writeSync } = require('node:fs');
            const { configurarTransporterPrueba } = require('./server/lib/mailer');
            const { iniciarProcesadorCorreosCierre } = require('./server/lib/procesador-correos-cierre');
            configurarTransporterPrueba({ sendMail: ({ messageId }) => {
                writeSync(1, messageId);
                process.exit(0);
            } });
            iniciarProcesadorCorreosCierre();
            setTimeout(() => process.exit(1), 15000);
        `;
        const { stdout: messageIdOriginal } = await ejecutarProceso(process.execPath, ['-e', procesoInterrumpido], { timeout: 20_000 });
        const [reservaInterrumpida] = await leerTrabajos();
        assert.equal(reservaInterrumpida.message_id, messageIdOriginal);
        assert.equal(reservaInterrumpida.intentos, 1);
        assert.ok(reservaInterrumpida.reserva_token);
        assert.equal(reservaInterrumpida.enviado_en, null);

        const envios = [];
        configurarTransporterPrueba({ async sendMail(correo) {
            envios.push(correo);
            if (correo.html.includes('Segundo cierre') && correo.to.includes(primerDestino)) {
                return { messageId: correo.messageId, accepted: [primerDestino], rejected: [segundoDestino] };
            }
            return { messageId: correo.messageId };
        } });
        try {
            await procesarCorreosCierrePendientes();
            assert.deepEqual(envios, []);
            await conTenant(() => reabrirCajaConPermiso(operador.id, cajaId, 'Añadir cambio'));
            await conTenant(() => registrarIngresoEfectivo(cajaId, 5, 'Cambio de reapertura', operador.id));
            await conTenant(() => cerrarConCorreo(15, 'Segundo cierre'));
            assert.deepEqual((await leerTrabajos()).map(({ caja_id, veces_reabierta }) => [String(caja_id), veces_reabierta]), [
                [String(cajaId), 0], [String(cajaId), 1]
            ]);

            await operativa.query(`
                UPDATE correos_cierre SET disponible_en = CURRENT_TIMESTAMP - INTERVAL '1 second'
                WHERE veces_reabierta = 0
            `);
            await Promise.all([procesarCorreosCierrePendientes(), procesarCorreosCierrePendientes()]);
            assert.equal(envios.length, 2);
            const primero = envios.find(({ messageId }) => messageId === messageIdOriginal);
            const segundo = envios.find(({ messageId }) => messageId !== messageIdOriginal);
            assert.equal(primero.to, `${primerDestino}, ${segundoDestino}`);
            assert.equal(segundo.to, primero.to);
            assert.match(primero.html, /Primer cierre/);
            assert.doesNotMatch(primero.html, /Segundo cierre/);
            assert.match(segundo.html, /Segundo cierre/);

            for (const [correo, monto, cantidadMovimientos] of [[primero, 10, 0], [segundo, 15, 1]]) {
                const libro = new ExcelJS.Workbook();
                await libro.xlsx.load(correo.attachments[0].content);
                assert.equal(libro.getWorksheet('Arqueos de Caja').getCell('I2').value, monto);
                const movimientos = libro.getWorksheet('Movimientos');
                const filasDeDatos = [];
                movimientos.eachRow((fila) => {
                    if (typeof fila.getCell(1).value === 'number') filasDeDatos.push(fila);
                });
                assert.equal(filasDeDatos.length, cantidadMovimientos);
            }

            const [recuperado, parcial] = await leerTrabajos();
            assert.equal(recuperado.intentos, 2);
            assert.ok(recuperado.enviado_en);
            assert.equal(recuperado.datos, null);
            assert.equal((await conTenant(() => reprogramarCorreoCierre(reservaInterrumpida, 'reserva antigua'))).changes, 0);
            assert.equal(parcial.enviado_en, null);
            assert.deepEqual(parcial.destinatarios_pendientes, [segundoDestino]);
            assert.ok(parcial.disponible_en > new Date());

            await operativa.query('UPDATE correos_cierre SET disponible_en = CURRENT_TIMESTAMP WHERE veces_reabierta = 1');
            await procesarCorreosCierrePendientes();
            assert.equal(envios.length, 3);
            assert.equal(envios[2].messageId, segundo.messageId);
            assert.equal(envios[2].to, segundoDestino);
            assert.ok((await leerTrabajos())[1].enviado_en);
        } finally {
            configurarTransporterPrueba();
        }
    });
});

test('vencimiento, intentos y renovación del código controlan la activación del destinatario', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async () => {
    await conBasesPostgres(['operativa'], async ({ operativa }) => {
        await ejecutarMigracionesEnPool(operativa);
        const contexto = contextoOperativo(operativa);
        await ejecutarConContextoTenant(contexto, async () => {
            const email = 'verificacion@example.test';
            const anterior = '1234';
            const vigenteHasta = new Date(Date.now() + 15 * 60_000);
            const { id } = await crearDestinatarioPendiente({
                email, codigo: anterior, expira: new Date(Date.now() - 60_000).toISOString()
            });
            const leerEstado = async () => (await operativa.query(`
                SELECT verificado, intentos_fallidos, codigo_verificacion, codigo_expira, verificado_en
                FROM notificacion_destinatarios WHERE id = $1
            `, [id])).rows[0];

            const vencido = await leerEstado();
            await assert.rejects(validarCodigoDestinatario(id, anterior), /ha expirado/);
            assert.deepEqual(await leerEstado(), vencido);
            assert.deepEqual(await listarCorreosNotificacionVerificados(), []);

            const codigoBloqueado = '2468';
            await regenerarCodigoDestinatario(id, codigoBloqueado, vigenteHasta.toISOString());
            for (let intento = 1; intento <= 5; intento += 1) {
                await assert.rejects(validarCodigoDestinatario(id, '0000'), /incorrecto/);
                const estado = await leerEstado();
                assert.equal(estado.intentos_fallidos, intento);
                assert.equal(estado.verificado, 0);
            }
            const bloqueado = await leerEstado();
            await assert.rejects(validarCodigoDestinatario(id, codigoBloqueado), /Demasiados intentos/);
            assert.deepEqual(await leerEstado(), bloqueado);
            assert.deepEqual(await listarCorreosNotificacionVerificados(), []);

            const codigo = '3579';
            await regenerarCodigoDestinatario(id, codigo, vigenteHasta.toISOString());
            assert.deepEqual(await leerEstado(), {
                verificado: 0, intentos_fallidos: 0, codigo_verificacion: codigo,
                codigo_expira: vigenteHasta, verificado_en: null
            });

            const mensajes = [];
            configurarTransporterPrueba({ async sendMail(mensaje) {
                mensajes.push(mensaje);
                return { messageId: 'codigo-simulado' };
            } });
            try {
                assert.equal((await enviarCodigoVerificacionEmail({ email, codigo })).enviado, true);
                assert.equal(mensajes.length, 1);
                assert.equal(mensajes[0].to, email);
                assert.match(mensajes[0].subject, /Código de Verificación: 3579/);
                assert.deepEqual(await listarCorreosNotificacionVerificados(), []);
            } finally {
                configurarTransporterPrueba();
            }

            await assert.rejects(validarCodigoDestinatario(id, codigoBloqueado), /incorrecto/);
            assert.equal((await validarCodigoDestinatario(id, codigo)).exito, true);
            const verificado = await leerEstado();
            assert.ok(verificado.verificado_en instanceof Date);
            assert.deepEqual(verificado, {
                verificado: 1, intentos_fallidos: 0, codigo_verificacion: null,
                codigo_expira: null, verificado_en: verificado.verificado_en
            });
            assert.deepEqual(await listarCorreosNotificacionVerificados(), [email]);
        });
    });
});

test('cada negocio usa su configuración SMTP vigente y el transporte simula autenticación y timeout', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async (t) => {
    const claveAnterior = process.env.SMTP_ENCRYPTION_KEY;
    process.env.SMTP_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    const envios = [];
    let falloSmtp;
    const transporte = t.mock.method(nodemailer, 'createTransport', () => ({
        async sendMail({ from, to }) {
            envios.push({ from, to });
            if (falloSmtp) throw falloSmtp;
            return { messageId: 'prueba-simulada' };
        }
    }));

    try {
        await conBasesPostgres(['primera', 'segunda'], async ({ primera, segunda }) => {
            await ejecutarMigracionesEnPool(primera);
            await ejecutarMigracionesEnPool(segunda);
            const contextoPrimero = contextoOperativo(primera, 'correo-uno');
            const contextoSegundo = contextoOperativo(segunda, 'correo-dos');
            const configPrimera = {
                host: 'smtp-uno.invalid', puerto: 587, secure: false, usuario: 'uno@example.test',
                password: randomBytes(16).toString('hex'), remitenteNombre: 'Ensayo uno', activo: true
            };
            const configSegunda = {
                host: 'smtp-dos.invalid', puerto: 465, secure: true, usuario: 'dos@example.test',
                password: randomBytes(16).toString('hex'), remitenteNombre: 'Ensayo dos', activo: true
            };
            const configActualizada = {
                ...configPrimera, host: 'smtp-nuevo.invalid', puerto: 2525,
                password: randomBytes(16).toString('hex'), remitenteNombre: 'Ensayo actualizado'
            };
            await primera.query('INSERT INTO notificacion_destinatarios (email, verificado) VALUES ($1, 1)', [primerDestino]);
            await segunda.query('INSERT INTO notificacion_destinatarios (email, verificado) VALUES ($1, 1)', [segundoDestino]);

            await ejecutarConContextoTenant(contextoPrimero, () => guardarConfiguracionSmtp(configPrimera));
            await ejecutarConContextoTenant(contextoSegundo, () => guardarConfiguracionSmtp(configSegunda));
            assert.equal((await ejecutarConContextoTenant(contextoPrimero, enviarEmailPrueba)).enviado, true);
            assert.equal((await ejecutarConContextoTenant(contextoSegundo, enviarEmailPrueba)).enviado, true);
            await ejecutarConContextoTenant(contextoPrimero, () => guardarConfiguracionSmtp(configActualizada));
            assert.equal((await ejecutarConContextoTenant(contextoPrimero, enviarEmailPrueba)).enviado, true);
            assert.equal((await ejecutarConContextoTenant(contextoSegundo, enviarEmailPrueba)).enviado, true);

            const esperadas = [configPrimera, configSegunda, configActualizada, configSegunda];
            assert.equal(transporte.mock.callCount(), esperadas.length);
            assert.equal(envios.length, esperadas.length);
            for (const [indice, config] of esperadas.entries()) {
                const [{ host, port, secure, auth }] = transporte.mock.calls[indice].arguments;
                assert.deepEqual([host, port, secure, auth.user], [config.host, config.puerto, config.secure, config.usuario]);
                assert.ok(auth.pass === config.password, 'El transporte usa la credencial del negocio');
                assert.equal(envios[indice].from, `"${config.remitenteNombre}" <${config.usuario}>`);
            }
            assert.deepEqual(envios.map(({ to }) => to), [primerDestino, segundoDestino, primerDestino, segundoDestino]);

            for (const contexto of [contextoPrimero, contextoSegundo]) {
                const visible = await ejecutarConContextoTenant(contexto, obtenerConfiguracionSmtp);
                assert.ok(visible.password === '••••••••', 'La configuración devuelve la máscara');
                const { rows: [{ id, cifrada }] } = await contexto.pool.query(`
                    SELECT id, password LIKE 'enc:v1:%' AS cifrada FROM configuracion_smtp WHERE id = 1
                `);
                assert.deepEqual({ id, cifrada }, { id: 1, cifrada: true });
            }

            for (const [code, message] of [['EAUTH', 'Autenticación rechazada'], ['ETIMEDOUT', 'Tiempo de espera agotado']]) {
                falloSmtp = Object.assign(new Error(message), { code });
                assert.deepEqual(await ejecutarConContextoTenant(contextoPrimero, enviarEmailPrueba), {
                    enviado: false, error: message
                });
            }
        });
    } finally {
        if (claveAnterior === undefined) delete process.env.SMTP_ENCRYPTION_KEY;
        else process.env.SMTP_ENCRYPTION_KEY = claveAnterior;
    }
});
