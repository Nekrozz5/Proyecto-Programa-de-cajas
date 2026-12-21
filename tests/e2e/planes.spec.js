const { randomBytes, randomUUID } = require('node:crypto');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { cerrarPoolsPostgres, obtenerPool } = require('../../database/postgres');
const { opcionesCookie, resumen } = require('../../server/lib/sesion-plataforma');
const { panel } = require('./helpers/plataforma');
const { escenarios } = require('./helpers/datos-comerciales');
const {
    test, expect, estacion, iniciarAdmin, vender, productos, cerrarTurno, consultarArqueo, consultarPagos
} = require('./helpers/ciclo-comercial');

test.use({ escenario: 'BS', actionTimeout: 10000, trace: 'off', screenshot: 'off', video: 'off' });

const boton = (page, name) => page.getByRole('button', { name, exact: true });
const ficha = id => `${panel}/plataforma?vista=ficha&id=${id}`;
const planes = id => `${panel}/plataforma?vista=planes&id=${id}`;

function resumenSesionE2E(token) {
    const entorno = process.env;
    process.env = { ...entorno, NODE_ENV: 'development' };
    try {
        return resumen(panel, 'sesion', token);
    } finally {
        process.env = entorno;
    }
}

async function conSesionCentral(usar) {
    const url = process.env.CONTROL_DATABASE_URL;
    if (!/^\/pos_f3_[a-f0-9]{20}_0$/.test(new URL(url).pathname) || !/^http:\/\/panel\.localhost:\d+$/.test(panel)) {
        throw new Error('El recorrido de planes requiere el control temporal de Playwright.');
    }
    await ejecutarMigracionesPlataforma({ planes: true });
    const control = obtenerPool(url, { max: 2 });
    const { rows: [titular] } = await control.query('SELECT id, permisos, estado FROM plataforma_identidad');
    const id = titular?.id ?? randomUUID();
    const permisos = ['sesion', 'negocios.leer', 'planes.leer', 'planes.versionar', 'planes.asignar'];
    const token = randomBytes(32).toString('hex');
    const clave = resumenSesionE2E(token);
    try {
        // 15.04 cubre el ingreso completo. Aquí se prepara una sesión ya autenticada
        // y el panel aún debe verificarla en el documento y en cada operación.
        if (titular) {
            expect(titular.estado).toBe('activa');
            await control.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2',
                [[...new Set([...titular.permisos, ...permisos])], id]);
        } else {
            await control.query(`INSERT INTO plataforma_identidad
                (id, usuario, password_hash, factor, ultimo_paso, estado, permisos)
                VALUES ($1, 'planes-e2e', $2, $2, 1, 'activa', $3)`, [id, randomUUID(), permisos]);
        }
        await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
            VALUES ($1, $2, clock_timestamp(), clock_timestamp())`, [clave, id]);
        const { name } = opcionesCookie(panel, 'sesion');
        const cookie = { name, value: token, url: panel, httpOnly: true, sameSite: 'Strict' };
        await usar(control, cookie);
    } finally {
        await control.query('DELETE FROM plataforma_sesiones WHERE resumen = $1 AND actor = $2', [clave, id]);
        if (titular) {
            await control.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2', [titular.permisos, id]);
        } else {
            await control.query('DELETE FROM plataforma_identidad WHERE id = $1', [id]);
        }
        await cerrarPoolsPostgres();
    }
}

async function revisar(page, valor) {
    await expect(page.getByLabel('Plan y versión')).toBeVisible();
    await page.getByLabel('Plan y versión').selectOption(valor);
    await boton(page, 'Revisar cambio').press('Enter');
    await expect(page.getByRole('heading', { name: 'Confirmar cambio de plan' })).toBeFocused();
}

async function confirmar(page, nombre) {
    await boton(page, 'Confirmar asignación').press('Enter');
    await expect(page.getByRole('region', { name: 'Asignación actual' })).toContainText(nombre);
}

async function editarPremium(page, nivel, precio) {
    const editar = boton(page, 'Editar condiciones de Premium');
    await expect(editar).toBeVisible();
    await editar.press('Enter');
    await page.getByLabel('Comparación de ventas').selectOption(nivel);
    await page.getByLabel('Disponible desde (UTC)').fill('2025-01-01T12:00');
    await page.getByLabel('Precio preliminar en unidades menores').fill(precio);
    await page.getByLabel('Moneda', { exact: true }).fill(precio ? 'BOB' : '');
    await boton(page, 'Guardar nueva versión').press('Enter');
}

async function abrirComparacion(page) {
    await iniciarAdmin(page, 'admin', '/admin/inteligencia');
    const pestaña = boton(page, 'Comparación de ventas');
    await expect(pestaña).toBeVisible();
    await pestaña.press('Enter');
    const region = page.getByRole('region', { name: 'Comparación de ventas entre periodos' });
    await expect(region).toBeVisible();
    return region;
}

async function aplicarFiltros(region) {
    await expect(region.getByLabel('Caja física')).toBeVisible();
    await region.getByLabel('Caja física').selectOption({ label: estacion }, { timeout: 5000 });
    await region.getByLabel('Canal de venta').selectOption('local');
}

function siguienteAccionComparacion(page) {
    return page.waitForRequest(req => new URL(req.url()).pathname === '/admin/inteligencia'
        && req.method() === 'POST' && req.postData()?.includes('hastaExclusivo'), { timeout: 10000 });
}

// Repite la petición generada por la pantalla, con la misma sesión local.
async function denegada(page, peticion) {
    const headers = {
        'next-action': await peticion.headerValue('next-action'),
        'content-type': await peticion.headerValue('content-type'), accept: 'text/x-component'
    };
    const respuesta = await page.evaluate(async ({ headers, body, url }) => {
        const res = await fetch(url, { method: 'POST', headers, body });
        return { http: res.status, denegada: /"ok":false,"success":false,"data":null,.*"status":403/.test(await res.text()) };
    }, { headers, body: peticion.postData(), url: peticion.url() });
    expect(respuesta).toEqual({ http: 200, denegada: true });
}

test('16.02 · catálogo versionado, revisión concurrente, permisos locales y cierre de caja', async ({
    page, browser, playwright, paginaAdmin: admin, turno, consultar
}) => {
    test.setTimeout(150_000);
    const venta = await vender(page, productos.efectivo, 'efectivo');
    await conSesionCentral(async (control, cookie) => {
        const { rows: negocios } = await control.query(
            'SELECT tenant_id FROM control_tenants WHERE slug IN ($1, $2) ORDER BY slug', [escenarios.BS, escenarios.BT]);
        const [uno, dos] = negocios.map(n => n.tenant_id);
        // El panel oculta una pestaña en segundo plano y la recarga al volver.
        // Dos navegadores dejan la vista previa visible durante el otro cambio.
        const navegadorCentral = await playwright.chromium.launch();
        const contexto = await navegadorCentral.newContext({ viewport: { width: 360, height: 800 } });
        const concurrente = await browser.newContext();
        const otro = await browser.newContext({
            baseURL: `http://${escenarios.BT}.localhost:${process.env.POS_E2E_BOUND_PORT}`
        });
        try {
            await contexto.addCookies([cookie]);
            await concurrente.addCookies([cookie]);
            const central = await contexto.newPage();
            await central.goto(ficha(uno));
            await expect(central.getByRole('heading', { name: escenarios.BS })).toBeVisible({ timeout: 25_000 });
            let lecturas = 0;
            let desbloquear;
            const espera = new Promise(resolve => { desbloquear = resolve; });
            await central.route(/vista=planes/, async route => {
                if (route.request().method() === 'POST' && ++lecturas === 2) {
                    await espera;
                    await route.abort();
                } else await route.continue();
            });
            await central.getByRole('link', { name: 'Gestionar planes' }).press('Enter');
            try {
                await expect(central.getByText('Cargando planes…', { exact: true })).toBeVisible();
            } finally {
                desbloquear();
            }
            await expect(central.locator('main').getByRole('alert')).toContainText('No se pudieron cargar los planes.');
            await boton(central, 'Reintentar consulta de planes').press('Enter');
            await expect(central.getByText('Sin asignación', { exact: true })).toBeVisible();
            const catalogo = central.getByRole('region', { name: 'Comparar planes' });
            for (const plan of ['Básico', 'Estándar', 'Premium']) {
                await expect(catalogo.getByRole('heading', { name: plan, exact: true })).toBeVisible();
            }
            await expect(catalogo.getByText('Sin precio configurado')).toHaveCount(3);

            await revisar(central, 'premium:1');
            const previa = central.getByRole('heading', { name: 'Confirmar cambio de plan' }).locator('..');
            await expect(previa.getByText(`${escenarios.BS} (${escenarios.BS})`, { exact: true })).toBeVisible();
            await expect(previa.getByText('Fecha prevista de asignación')).toBeVisible();
            await expect(previa.locator('time[datetime]')).toHaveCount(2);
            expect(await central.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await central.keyboard.press('Tab');
            await expect(boton(central, 'Confirmar asignación')).toBeFocused();
            await confirmar(central, 'Premium · versión 1');

            await admin.setViewportSize({ width: 360, height: 800 });
            const comparacion = await abrirComparacion(admin);
            await aplicarFiltros(comparacion);
            const [peticionFiltrada] = await Promise.all([
                siguienteAccionComparacion(admin), boton(comparacion, 'Comparar').press('Enter')
            ]);
            await expect(comparacion.getByRole('region', { name: 'Ventas netas', exact: true })).toContainText('Bs 25.00');

            await editarPremium(central, 'general', '3456');
            await expect(central.getByText('Premium · versión 2 guardada.')).toBeVisible();
            await expect(catalogo.getByText('3456 unidades menores · BOB')).toBeVisible();
            await editarPremium(central, 'ninguna', '');
            await expect(central.getByText('Premium · versión 3 guardada.')).toBeVisible();
            await expect(central.getByRole('region', { name: 'Asignación actual' })).toContainText('Premium · versión 1');

            await revisar(central, 'basico:1');
            const segunda = await concurrente.newPage();
            await segunda.goto(planes(uno));
            await revisar(segunda, 'estandar:1');
            await confirmar(segunda, 'Estándar · versión 1');
            await segunda.close();
            await boton(central, 'Confirmar asignación').press('Enter');
            await expect(central.locator('main').getByRole('alert')).toContainText('vuelve a confirmar');
            await expect(central.getByRole('region', { name: 'Asignación actual' })).toContainText('Estándar · versión 1');
            await expect(boton(central, 'Confirmar asignación')).toHaveCount(0);

            await denegada(admin, peticionFiltrada);
            await boton(comparacion, 'Comparar').press('Enter');
            await expect(comparacion.getByText('El plan actual permite consultar totales generales.')).toBeVisible();
            await expect(comparacion.getByLabel('Caja física')).toHaveCount(0);
            await expect(comparacion.getByLabel('Canal de venta')).toHaveCount(0);
            expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            const [peticionGeneral] = await Promise.all([
                siguienteAccionComparacion(admin), boton(comparacion, 'Comparar').press('Enter')
            ]);
            await expect(comparacion.getByRole('region', { name: 'Ventas netas', exact: true })).toContainText('Bs 25.00');
            await revisar(central, 'basico:1');
            await expect(previa.getByText('Estándar · versión 1 → Básico · versión 1')).toBeVisible();
            await expect(previa.getByText('Consulta general → Sin comparación')).toBeVisible();
            await confirmar(central, 'Básico · versión 1');
            const historial = central.getByRole('region', { name: /Asignaciones anteriores/ });
            await expect(historial.getByRole('listitem')).toHaveCount(2);
            await expect(historial).toContainText('Premium · versión 1');
            await expect(historial).toContainText('Estándar · versión 1');
            await denegada(admin, peticionGeneral);
            await boton(comparacion, 'Comparar').press('Enter');
            await expect(comparacion.getByText('Comparación no disponible con el plan actual.')).toBeVisible();
            await expect(boton(comparacion, 'Comparar')).toHaveCount(0);

            const comparacionDos = await abrirComparacion(await otro.newPage());
            await aplicarFiltros(comparacionDos);
            await boton(comparacionDos, 'Comparar').press('Enter');
            await expect(comparacionDos.getByText('Sin ventas ni devoluciones en ambos periodos.')).toBeVisible();
            const asignaciones = await control.query('SELECT codigo, version FROM plataforma_asignaciones WHERE tenant_id = $1 ORDER BY revision', [uno]);
            expect(asignaciones.rows).toEqual([
                { codigo: 'premium', version: 1 }, { codigo: 'estandar', version: 1 }, { codigo: 'basico', version: 1 }
            ]);
            expect((await control.query('SELECT 1 FROM plataforma_asignaciones WHERE tenant_id = $1', [dos])).rowCount).toBe(0);
            expect((await control.query(`SELECT count(*)::int AS total FROM plataforma_eventos
                WHERE operacion = 'planes.asignar' AND resultado = 'rechazado' AND motivo = 'conflicto' AND destino = $1`, [uno])).rows[0].total).toBe(1);
        } finally {
            await Promise.all([navegadorCentral.close(), concurrente.close(), otro.close()]);
        }
    });

    await cerrarTurno(page, turno, 125);
    expect(await consultarArqueo(consultar, turno)).toMatchObject({ estado: 'cerrada', efectivo_esperado: '125.00', diferencia_efectivo: '0.00' });
    expect(await consultarPagos(consultar, venta)).toEqual([{ metodo_pago: 'efectivo', monto: '25.00' }]);
});
