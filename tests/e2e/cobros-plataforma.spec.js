const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: esperar } = require('node:timers/promises');
const { generateSecret, generateSync } = require('otplib');
const bcrypt = require('bcryptjs');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { cifrarFactor } = require('../../server/lib/sesion-plataforma');
const { apiNavegador } = require('./helpers/ciclo-comercial');
const { panel, ingresarPlataforma, esperarAccion } = require('./helpers/plataforma');

test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000 });

const febrero = '2024-02';
const ficha = id => panel + '/plataforma?vista=cobros-negocio&id=' + id + '&periodo=' + febrero;
const resumen = mes => panel + '/plataforma?vista=cobros&periodo=' + mes;
const boton = (page, name) => page.getByRole('button', { name, exact: true });
const link = (page, name) => page.getByRole('link', { name, exact: true });
const historial = page => page.getByRole('list', { name: 'Movimientos del periodo' });
const moneda = (page, codigo) => page.getByRole('region', { name: 'Totales en ' + codigo });
const monto = (region, titulo) => region.getByText(titulo, { exact: true }).locator('..').locator('dd').first();

async function preparar(page, { accion, valor, fecha, referencia, divisa, motivo }) {
    await boton(page, accion).click();
    if (divisa) await page.getByLabel('Moneda').selectOption(divisa);
    if (valor) await page.getByLabel('Importe', { exact: true }).fill(valor);
    if (motivo) await page.getByLabel('Motivo').selectOption(motivo);
    await page.getByLabel('Fecha efectiva').fill(fecha);
    await page.getByLabel('Referencia interna').fill(referencia);
    await boton(page, 'Revisar movimiento').press('Enter');
    await expect(page.getByRole('heading', { name: 'Confirmar movimiento' })).toBeFocused();
}

async function registrar(page, entrada) {
    await preparar(page, entrada);
    await boton(page, 'Confirmar registro').press('Enter');
    await expect(historial(page)).toContainText(entrada.referencia);
}

async function aLaVista(page) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function prepararTitular(control) {
    const { rows: [anterior] } = await control.query('SELECT * FROM plataforma_identidad WHERE titular');
    if (anterior) expect(anterior.estado).toBe('activa');
    const id = anterior?.id ?? randomUUID();
    const titular = { usuario: 'cobros-e2e', password: randomBytes(20).toString('hex'), semilla: generateSecret() };
    const { rows: sesiones } = await control.query('SELECT resumen FROM plataforma_sesiones WHERE actor = $1', [id]);
    const { rows: retos } = await control.query('SELECT resumen FROM plataforma_retos WHERE actor = $1', [id]);
    const permisos = ['sesion', 'negocios.leer', 'auditoria.leer', 'suscripciones.leer',
        'suscripciones.gestionar', 'cobros.leer', 'cobros.gestionar'];
    await control.query(`INSERT INTO plataforma_identidad (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
        VALUES ($1, $2, $3, 'activa', $4, $5, 0)
        ON CONFLICT (titular) DO UPDATE SET usuario = EXCLUDED.usuario, password_hash = EXCLUDED.password_hash,
            permisos = EXCLUDED.permisos, factor = EXCLUDED.factor, ultimo_paso = EXCLUDED.ultimo_paso`,
    [id, titular.usuario, await bcrypt.hash(titular.password, 12), permisos, cifrarFactor(id, titular.semilla)]);
    return { id, titular, anterior, sesiones: sesiones.map(fila => fila.resumen), retos: retos.map(fila => fila.resumen) };
}

// El control es desechable y también lo usan las demás pruebas. Restaurar
// sus filas al terminar y acotar el borrado al negocio y al actor del ensayo.
async function retirarDatos(control, ids, actor, tarifaId, asignacionId) {
    const cliente = await control.connect();
    try {
        await cliente.query('BEGIN');
        if (actor) {
            // El ingreso bloquea esta fila hasta confirmar su sesión. Esperarlo
            // antes de enumerar y retirar los datos del actor de prueba.
            await cliente.query('SELECT id FROM plataforma_identidad WHERE id = $1 FOR UPDATE', [actor.id]);
            await cliente.query('ALTER TABLE plataforma_cobros DISABLE TRIGGER plataforma_cobros_inmutables');
            await cliente.query('DELETE FROM plataforma_cobros WHERE actor = $1 AND tenant_id = ANY($2::uuid[])', [actor.id, ids]);
            await cliente.query('ALTER TABLE plataforma_cobros ENABLE TRIGGER plataforma_cobros_inmutables');
            await cliente.query('DELETE FROM plataforma_sesiones WHERE actor = $1 AND resumen <> ALL($2::text[])', [actor.id, actor.sesiones]);
            await cliente.query('DELETE FROM plataforma_retos WHERE actor = $1 AND resumen <> ALL($2::text[])', [actor.id, actor.retos]);
            if (actor.anterior) {
                const { usuario, password_hash, permisos, factor, ultimo_paso } = actor.anterior;
                await cliente.query(`UPDATE plataforma_identidad SET usuario = $2, password_hash = $3,
                    permisos = $4, factor = $5, ultimo_paso = $6 WHERE id = $1`,
                [actor.id, usuario, password_hash, permisos, factor, ultimo_paso]);
            } else await cliente.query('DELETE FROM plataforma_identidad WHERE id = $1', [actor.id]);
        }
        if (ids.length) {
            await cliente.query('ALTER TABLE plataforma_suscripciones DISABLE TRIGGER plataforma_suscripciones_inmutables');
            await cliente.query('DELETE FROM plataforma_suscripciones WHERE tenant_id = ANY($1::uuid[])', [ids]);
            await cliente.query('ALTER TABLE plataforma_suscripciones ENABLE TRIGGER plataforma_suscripciones_inmutables');
        }
        if (tarifaId) {
            await cliente.query('ALTER TABLE plataforma_asignaciones DISABLE TRIGGER plataforma_asignaciones_inmutables');
            await cliente.query('DELETE FROM plataforma_asignaciones WHERE operacion_id = $1', [asignacionId]);
            await cliente.query('ALTER TABLE plataforma_asignaciones ENABLE TRIGGER plataforma_asignaciones_inmutables');
            await cliente.query('ALTER TABLE plataforma_planes DISABLE TRIGGER plataforma_planes_inmutables');
            await cliente.query('DELETE FROM plataforma_planes WHERE operacion_id = $1', [tarifaId]);
            await cliente.query('ALTER TABLE plataforma_planes ENABLE TRIGGER plataforma_planes_inmutables');
        }
        await cliente.query('COMMIT');
    } catch (error) {
        await cliente.query('ROLLBACK');
        throw error;
    } finally {
        cliente.release();
    }
}

test('PLAN-005 · concilia cobros del titular, verifica la sesión reciente y separa el POS',
    async ({ page, browser, request }) => {
        test.setTimeout(180_000);
        const connectionString = process.env.CONTROL_DATABASE_URL;
        expect(new URL(connectionString).pathname).toMatch(/^\/pos_f3_[a-f0-9]{20}_0$/);
        expect(panel).toMatch(/^http:\/\/panel\.localhost:\d+$/);
        const control = new Pool({ connectionString, max: 1 });
        const ids = [];
        let actor;
        let tarifaId;
        const asignacionId = randomUUID();
        const local = await browser.newPage();
        try {
            await ejecutarMigracionesPlataforma({ cobros: true });
            const { rows: [uno, dos] } = await control.query(`
                SELECT tenant_id FROM control_tenants WHERE slug IN ('cafeteria', 'segunda-cafeteria') ORDER BY slug`);
            const a = uno.tenant_id;
            const b = dos.tenant_id;
            for (const id of [a, b]) {
                expect((await control.query('SELECT FROM plataforma_suscripciones WHERE tenant_id = $1', [id])).rowCount).toBe(0);
                expect((await control.query('SELECT FROM plataforma_cobros WHERE tenant_id = $1', [id])).rowCount).toBe(0);
                await control.query(`INSERT INTO plataforma_suscripciones
                    (tenant_id, revision, tipo, operacion_id, efectiva_desde, vence_el, dia_ancla)
                    SELECT $1, 1, 'alta', $2, current_date - 1, current_date + 29, 1`, [id, randomUUID()]);
                ids.push(id);
            }
            actor = await prepararTitular(control);
            const { titular } = actor;
            await page.goto(panel);
            await ingresarPlataforma(page, titular);
            await page.goto(ficha(a));
            await link(page, 'Suscripciones y renovaciones').click();
            await page.getByLabel('Operación').selectOption('renovar');
            await boton(page, 'Revisar cambio').click();
            await boton(page, 'Confirmar cambio').click();
            await expect(page.getByText(/#2 · Renovación/)).toBeVisible();
            const vigencia = async () => (await control.query(`
                SELECT tenant_id, revision, tipo, vence_el FROM plataforma_suscripciones
                WHERE tenant_id = ANY($1::uuid[]) ORDER BY tenant_id, revision`, [ids])).rows;
            const anterior = await vigencia();

            await page.goto(resumen(febrero));
            await expect(monto(moneda(page, 'BOB'), 'Importe pactado')).toHaveText('Pendiente de definir');
            await expect(monto(moneda(page, 'BOB'), 'Recibido neto')).toHaveText('0,00 BOB');
            await page.goto(ficha(a));
            await registrar(page, { accion: 'Registrar compromiso', valor: '100', fecha: '2024-02-01', referencia: 'PAC-1' });
            const nuevaTarifa = randomUUID();
            const { rows: [plan] } = await control.query(`INSERT INTO plataforma_planes
                (codigo, version, comparacion, precio_menor, moneda, efectiva_desde, operacion_id)
                SELECT 'estandar', MAX(version) + 1, 'general', 18000, 'BOB', now(), $1
                FROM plataforma_planes WHERE codigo = 'estandar' RETURNING version`, [nuevaTarifa]);
            tarifaId = nuevaTarifa;
            await control.query(`INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
                SELECT $1, COALESCE(MAX(revision), 0) + 1, 'estandar', $2, $3
                FROM plataforma_asignaciones WHERE tenant_id = $1`, [a, plan.version, asignacionId]);
            await preparar(page, { accion: 'Registrar abono', valor: '40', fecha: '2024-02-02', referencia: 'REC-1' });
            let primerAbono = 0;
            page.on('request', req => {
                if (req.method() === 'POST' && req.postData()?.includes('"REC-1"')) primerAbono++;
            });
            await boton(page, 'Confirmar registro').dblclick();
            await expect(historial(page)).toContainText('REC-1');
            expect(primerAbono).toBe(1);

            // El primer envío se confirma en el servidor y solo se pierde la respuesta.
            await page.evaluate(() => {
                const enviar = window.fetch;
                window.fetch = async (url, opciones) => {
                    const respuesta = await enviar(url, opciones);
                    if (opciones?.method === 'POST' && String(opciones.body).includes('"REC-2"')) {
                        window.fetch = enviar;
                        await respuesta.arrayBuffer();
                        throw new TypeError('Respuesta interrumpida en el ensayo');
                    }
                    return respuesta;
                };
            });
            await preparar(page, { accion: 'Registrar abono', valor: '60', fecha: '2024-03-01', referencia: 'REC-2' });
            await boton(page, 'Confirmar registro').click();
            await expect(boton(page, 'Reintentar el mismo movimiento')).toBeVisible();
            await control.query(`UPDATE plataforma_sesiones SET mfa_en = now() - interval '6 minutes'
                WHERE actor = $1 AND resumen <> ALL($2::text[])`, [actor.id, actor.sesiones]);
            await boton(page, 'Reintentar el mismo movimiento').click();
            await expect(page.getByRole('heading', { name: 'Verificación de acceso' })).toBeVisible();
            await page.getByLabel('Usuario', { exact: true }).fill(titular.usuario);
            await page.getByLabel('Contraseña', { exact: true }).fill(titular.password);
            await boton(page, 'Verificar credenciales').click();
            const codigo = page.getByLabel('Código del autenticador');
            await expect(codigo).toBeVisible();
            const ahora = Date.now();
            if (titular.paso === Math.floor(ahora / 30000) || ahora % 30000 > 26000) await esperar(30100 - ahora % 30000);
            await codigo.fill(generateSync({ secret: titular.semilla }));
            await esperarAccion(page, () => boton(page, 'Verificar código').press('Enter'));
            await expect(boton(page, 'Reintentar el mismo movimiento')).toBeVisible();
            await boton(page, 'Reintentar el mismo movimiento').press('Enter');
            await expect(historial(page)).toContainText('REC-2');
            await expect(monto(page, 'Saldo actual')).toHaveText('0,00 BOB');

            await page.setViewportSize({ width: 375, height: 812 });
            await registrar(page, { accion: 'Rectificar REC-1', fecha: '2024-04-01', referencia: 'REV-1', motivo: 'duplicado' });
            await expect(historial(page).getByRole('listitem')).toHaveCount(4);
            await expect(historial(page).getByText('Rectificado', { exact: true })).toBeVisible();
            await expect(link(page, 'Origen · REC-1')).toBeVisible();
            await expect(monto(page, 'Saldo actual')).toHaveText('40,00 BOB');
            expect(await vigencia()).toEqual(anterior);
            await aLaVista(page);

            await page.goto(ficha(b));
            await registrar(page, { accion: 'Registrar compromiso', valor: '25,01', divisa: 'USD', fecha: '2024-02-01', referencia: 'PAC-1' });
            await registrar(page, { accion: 'Registrar abono', valor: '5,01', fecha: '2024-02-03', referencia: 'REC-1' });
            await page.goto(resumen(febrero));
            await expect(monto(moneda(page, 'BOB'), 'Importe pactado')).toHaveText('100,00 BOB');
            await expect(monto(moneda(page, 'BOB'), 'Recibido neto')).toHaveText('40,00 BOB');
            await expect(monto(moneda(page, 'USD'), 'Recibido neto')).toHaveText('5,01 USD');
            await expect(monto(moneda(page, 'USD'), 'Saldo actual')).toHaveText('20,00 USD');
            await aLaVista(page);
            await page.getByRole('combobox', { name: 'Negocio', exact: true }).selectOption(a);
            await page.getByRole('combobox', { name: 'Moneda', exact: true }).selectOption('BOB');
            await page.getByRole('main').getByLabel('Periodo', { exact: true }).fill('2024-03');
            await boton(page, 'Filtrar cobros').click();
            await expect(moneda(page, 'USD')).toHaveCount(0);
            await expect(monto(moneda(page, 'BOB'), 'Recibido neto')).toHaveText('60,00 BOB');
            await expect(monto(moneda(page, 'BOB'), 'Importe pactado')).toHaveText('Pendiente de definir');
            await link(page, 'REC-2 · cafeteria').click();
            const destino = new URL(page.url());
            expect(destino.searchParams.get('periodo')).toBe(febrero);
            expect(destino.hash).toMatch(/^#mov-[a-f0-9-]{36}$/);
            await expect(page.locator(destino.hash)).toContainText('REC-2');
            await expect(page.locator(destino.hash)).toBeFocused();
            await page.goto(resumen('2024-04'));
            await expect(monto(moneda(page, 'BOB'), 'Recibido neto')).toHaveText('−40,00 BOB');
            await expect(link(page, 'REV-1 · cafeteria')).toBeVisible();

            await page.goto(ficha(a).replace(febrero, '2024-05'));
            await registrar(page, { accion: 'Registrar compromiso', valor: '100', fecha: '2024-05-01', referencia: 'PAC-2' });
            await registrar(page, { accion: 'Registrar abono', valor: '40', fecha: '2024-05-02', referencia: 'REC-3' });
            await registrar(page, { accion: 'Registrar abono', valor: '60', fecha: '2024-05-02', referencia: 'REC-4' });
            await page.goto(resumen('2024-05'));
            await expect(monto(moneda(page, 'BOB'), 'Recibido neto')).toHaveText('100,00 BOB');
            await link(page, 'REC-3 · cafeteria').click();
            await registrar(page, { accion: 'Rectificar REC-3', fecha: '2024-05-03', referencia: 'REV-2', motivo: 'duplicado' });
            await page.goto(resumen('2024-05'));
            await expect(monto(moneda(page, 'BOB'), 'Recibido neto')).toHaveText('60,00 BOB');
            await expect(monto(moneda(page, 'BOB'), 'Saldo actual')).toHaveText('40,00 BOB');

            const { rows: auditoria } = await control.query(`
                SELECT e.resultado, e.motivo FROM plataforma_eventos e JOIN plataforma_cobros c
                    ON e.correlacion = c.operacion_id
                WHERE c.tenant_id = $1 AND c.referencia = 'REC-2' AND e.actor = $2 AND e.destino = $1
                    AND e.operacion = 'cobros.registrar' ORDER BY e.instante`, [a, actor.id]);
            expect(auditoria).toEqual([
                { resultado: 'aceptado', motivo: 'ok' }, { resultado: 'rechazado', motivo: 'vigencia' },
                { resultado: 'aceptado', motivo: 'ok' }
            ]);
            const rectificacion = link(page, 'REV-2 · cafeteria');
            const correlacion = (await rectificacion.getAttribute('href')).split('#mov-')[1];
            await rectificacion.click();
            await link(page, 'Ver auditoría del negocio').click();
            const evento = page.locator('details').filter({ hasText: correlacion });
            await evento.locator('summary').click();
            await expect(evento.getByText(correlacion, { exact: true })).toBeVisible();
            await expect(page.getByText('REV-1', { exact: false })).toHaveCount(0);

            const comercio = 'http://cafeteria.localhost:' + process.env.POS_E2E_BOUND_PORT;
            await local.goto(comercio + '/caja');
            const login = await apiNavegador(local, '/api/auth', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accion: 'login', nombreUsuario: 'propietario e2e', pin: process.env.POS_E2E_CLAVE })
            });
            expect(login.status).toBe(200);
            expect((await local.goto(comercio + '/plataforma?vista=cobros'))?.status()).toBe(404);
            await control.query("UPDATE plataforma_identidad SET permisos = array_remove(permisos, 'cobros.leer') WHERE id = $1", [actor.id]);
            await page.goto(resumen(febrero));
            await expect(page.locator('main').getByRole('alert')).toHaveText('Permiso de cobros requerido.');
            await expect(moneda(page, 'BOB')).toHaveCount(0);
            await control.query("UPDATE plataforma_identidad SET permisos = array_append(permisos, 'cobros.leer') WHERE id = $1", [actor.id]);
            const accion = page.waitForRequest(req => req.method() === 'POST' && req.postData()?.includes('"desglose":true'));
            await page.goto(resumen(febrero));
            const lectura = await accion;
            const localCookie = (await local.context().cookies(comercio)).find(c => c.name === 'pos_session');
            const headers = lectura.headers();
            const denegada = await request.post('http://127.0.0.1:' + process.env.POS_E2E_BOUND_PORT + '/plataforma', {
                headers: { host: new URL(panel).host, origin: panel, cookie: localCookie.name + '=' + localCookie.value,
                    'next-action': headers['next-action'], 'content-type': headers['content-type'], accept: 'text/x-component' },
                data: lectura.postDataBuffer(), maxRedirects: 0
            });
            const respuesta = await denegada.text();
            expect(respuesta.includes('"ok":false,"status":401') || respuesta.includes('"ok":false,"status":403')).toBe(true);
            expect(respuesta.includes('REC-1')).toBe(false);
            await local.goto(resumen(febrero));
            await expect(local.getByRole('heading', { name: 'Ingreso privado' })).toBeVisible();
        } finally {
            await local.close();
            try {
                await retirarDatos(control, ids, actor, tarifaId, asignacionId);
            } finally {
                await control.end();
            }
        }
    });
