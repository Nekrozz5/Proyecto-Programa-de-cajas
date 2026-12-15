const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const ExcelJS = require('exceljs');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant, enTransaccion } = require('../../server/repositories/db');
const { abrirCaja, cerrarCaja, reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { registrarIngresoEfectivo } = require('../../server/repositories/ventas.repo');
const { reprogramarCorreoCierre } = require('../../server/repositories/correos-cierre.repo');
const { configurarTransporterPrueba } = require('../../server/lib/mailer');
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

            await operativa.query(`
                UPDATE correos_cierre SET disponible_en = CURRENT_TIMESTAMP - INTERVAL '1 second'
                WHERE veces_reabierta = 0
            `);
            await Promise.all([procesarCorreosCierrePendientes(), procesarCorreosCierrePendientes()]);
            assert.equal(envios.length, 2);
            const primero = envios.find(({ messageId }) => messageId === messageIdOriginal);
            const segundo = envios.find(({ messageId }) => messageId !== messageIdOriginal);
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
