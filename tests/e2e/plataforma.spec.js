const { test, expect } = require('@playwright/test');
const { panel, inscribirTitular, ingresarPlataforma, credenciales, confirmarInscripcion } = require('./helpers/plataforma');
const { apiNavegador } = require('./helpers/ciclo-comercial');

test.use({ trace: 'off', screenshot: 'off', video: 'off' });
const puerto = process.env.POS_E2E_BOUND_PORT;
const comercio = 'http://cafeteria.localhost:' + puerto;
const ruta = panel + '/plataforma';
const enlace = (page, name) => page.getByRole('link', { name, exact: true });
const boton = (page, name) => page.getByRole('button', { name, exact: true });
const ingreso = page => page.getByRole('heading', { name: 'Ingreso privado' });
const marca = 'segunda-cafeteria';

async function repetir(request, accion, origin, cookie, destino = panel) {
    const headers = accion.headers();
    const res = await request.post('http://127.0.0.1:' + puerto + '/plataforma', {
        headers: {
            host: new URL(destino).host, origin, cookie,
            'content-type': headers['content-type'], 'next-action': headers['next-action'],
            accept: 'text/x-component'
        },
        data: accion.postDataBuffer(), maxRedirects: 0
    });
    expect(res.headers()['x-e2e-operativa']).toBeUndefined();
    expect(res.headers()['cache-control']).toContain('no-store');
    return res;
}

async function sinDatos(res) {
    expect((await res.text()).includes(marca)).toBe(false);
}

async function accionDenegada(res) {
    expect(res.status()).toBe(200);
    const texto = await res.text();
    expect(/"ok":false,"status":40[13]/.test(texto)).toBe(true);
    expect(texto.includes(marca)).toBe(false);
}

test('15.04 · titular, directorio, ficha, auditoría, revocación y recuperación', async ({ page, context, request }) => {
    test.setTimeout(210000);
    const prohibidas = [];
    let sondeos = 0;
    page.on('request', req => {
        // La comprobación de conexión del panel no usa ninguna API de negocio.
        if (req.url() === panel + '/api/health' && req.method() === 'GET' && req.postData() === null) {
            sondeos++;
            return;
        }
        if (/\/(api\/|manifest\.json|icons\/)/.test(req.url())) prohibidas.push(new URL(req.url()).pathname);
    });
    page.on('response', res => {
        if (res.headers()['x-e2e-operativa']) prohibidas.push('operativa');
    });
    const titular = await inscribirTitular(page);
    await expect(ingreso(page)).toBeVisible();
    await ingresarPlataforma(page, titular);
    // La navegación entre filtros puede conservar temporalmente la vista anterior oculta.
    const vista = page.getByRole('main');
    const total = Object.keys(JSON.parse(process.env.TENANT_DATABASE_URLS_JSON)).length;
    await expect(vista.locator('dd').first()).toHaveText(String(total));
    await enlace(page, 'Negocios').focus();
    await page.keyboard.press('Enter');
    await expect(vista.getByText('Página 1')).toBeVisible();
    await boton(page, 'Siguiente').click();
    await expect(vista.getByText('Página 2')).toBeVisible();
    await expect(vista.locator('dd').first()).toHaveText(String(total));
    await boton(page, 'Anterior').click();
    await expect(vista.getByText('Página 1')).toBeVisible();
    await vista.getByLabel('Estado').selectOption('suspendido');
    await boton(page, 'Filtrar').click();
    await expect(vista.getByText('Sin negocios para estos filtros.')).toBeVisible();
    await vista.getByLabel('Estado').selectOption('activo');
    await vista.getByLabel('Buscar negocio').fill('cafeteria');
    await boton(page, 'Filtrar').click();
    await expect(vista.locator('dd').first()).toHaveText('2');
    const consulta = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('vista=ficha'));
    await enlace(page, 'Ver ficha de ' + marca).click();
    await expect(page.getByRole('heading', { name: marca })).toBeVisible();
    const profunda = page.url();
    const accion = (await consulta).request();
    const cookie = await accion.headerValue('cookie');
    const sesion = (await context.cookies(panel)).find(c => c.name === 'prueba_admicash_panel');
    expect(sesion?.httpOnly).toBe(true);
    expect(sesion.sameSite).toBe('Strict');
    expect(sesion.domain).toBe('panel.localhost');
    expect((await context.cookies(comercio)).some(c => c.name === sesion.name)).toBe(false);
    const pos = await request.get('http://127.0.0.1:' + puerto + '/api/auth', {
        headers: { host: new URL(comercio).host, cookie: 'pos_session=' + sesion.value }
    });
    expect((await pos.json()).usuarioSesion).toBeNull();
    expect(pos.headers()['x-e2e-operativa']).toBeUndefined();
    const control = await repetir(request, accion, panel, cookie);
    expect((await control.text()).includes(marca)).toBe(true);
    const cruzada = await repetir(request, accion, comercio, cookie);
    expect(cruzada.status()).toBe(403);
    await sinDatos(cruzada);
    expect((await repetir(request, accion, comercio, cookie, comercio)).status()).toBe(404);
    await enlace(page, 'Ver auditoría del negocio').click();
    await expect(vista.getByText('negocios.leer', { exact: true }).first()).toBeVisible();
    await vista.locator('summary').first().click();
    await expect(vista.locator('details[open]').getByText(new URL(profunda).searchParams.get('id'), { exact: true })).toBeVisible();
    await vista.getByLabel('Destino (UUID)').fill('invalido');
    await boton(page, 'Filtrar').click();
    await expect(vista.getByRole('alert')).toContainText('Parámetros');
    await boton(page, 'Reintentar').click();
    await expect(vista.getByRole('alert')).toBeVisible();
    await enlace(page, 'Limpiar').click();
    await boton(page, 'Siguiente').click();
    await expect(vista.getByText('Página 2')).toBeVisible();

    const otra = await context.newPage();
    await otra.goto(profunda);
    await expect(otra.getByRole('heading', { name: marca })).toBeVisible({ timeout: 15000 });
    // El HTML inicial no debe ofrecer acciones de seguridad antes de conectar sus eventos.
    const sinScripts = await context.newPage();
    try {
        await sinScripts.route('**/_next/static/**/*.js*', ruta => ruta.abort());
        await sinScripts.goto(ruta + '?vista=seguridad');
        await expect(boton(sinScripts, 'Cerrar todas las sesiones')).toBeDisabled();
        await expect(boton(sinScripts, 'Guardar y cerrar sesiones')).toBeDisabled();
        await expect(boton(sinScripts, 'Salir')).toBeDisabled();
    } finally {
        await sinScripts.close();
    }
    await enlace(page, 'Seguridad').click();
    await boton(page, 'Cerrar todas las sesiones').click();
    await expect(ingreso(page)).toBeVisible();
    await expect(otra.getByText(/Acceso interrumpido|Ingreso privado/)).toBeVisible();
    await expect(otra.getByText(marca)).toHaveCount(0);
    await otra.close();
    await accionDenegada(await repetir(request, accion, panel, cookie));
    await page.goBack();
    await expect(ingreso(page)).toBeVisible();
    await expect(page.getByText('negocios.leer')).toHaveCount(0);
    await sinDatos(await page.goto(profunda));
    await expect(ingreso(page)).toBeVisible();

    await page.setViewportSize({ width: 375, height: 812 });
    await credenciales(page, titular);
    await boton(page, 'Usar código de recuperación').click();
    await vista.getByLabel('Código de recuperación').fill(titular.reserva);
    await boton(page, 'Reemplazar el factor').click();
    await confirmarInscripcion(page, titular);
    await expect(ingreso(page)).toBeVisible();
    const nuevaFicha = page.waitForResponse(r => r.request().method() === 'POST'
        && r.url() === profunda && r.request().postData()?.includes('tenantId'));
    await ingresarPlataforma(page, titular);
    await expect(page.getByRole('heading', { name: marca })).toBeVisible();
    const lectura = (await nuevaFicha).request();
    const nuevaCookie = await lectura.headerValue('cookie');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await enlace(page, 'Ver auditoría del negocio').click();
    await expect(vista.getByText('negocios.leer', { exact: true }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await boton(page, 'Salir').click();
    await expect(ingreso(page)).toBeVisible();
    await accionDenegada(await repetir(request, lectura, panel, nuevaCookie));
    await page.goBack();
    await expect(ingreso(page)).toBeVisible();
    await expect(page.getByText(marca)).toHaveCount(0);
    await sinDatos(await page.goto(profunda));
    expect(sondeos).toBeGreaterThan(0);
    expect(prohibidas).toEqual([]);

    for (const slug of ['cafeteria', marca]) {
        const host = 'http://' + slug + '.localhost:' + puerto;
        await page.goto(host + '/caja');
        const login = await apiNavegador(page, '/api/auth', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accion: 'login', nombreUsuario: 'propietario e2e', pin: process.env.POS_E2E_CLAVE })
        });
        expect(login.status).toBe(200);
        const caja = await apiNavegador(page, '/api/caja');
        expect(caja.status).toBe(200);
        expect(caja.datos.configuracionNegocio.nombre_negocio).toBe(slug === marca ? 'Segundo negocio de prueba' : 'Cafetería de prueba');
        const local = (await context.cookies(host)).find(c => c.name === 'pos_session');
        await accionDenegada(await repetir(request, accion, panel, 'pos_session=' + local.value));
        await context.addCookies([{ name: local.name, value: local.value, url: panel }]);
        await sinDatos(await page.goto(profunda));
        await expect(ingreso(page)).toBeVisible();
    }
});
