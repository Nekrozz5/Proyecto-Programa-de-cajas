const { test, expect } = require('@playwright/test');

const puerto = process.env.POS_E2E_BOUND_PORT;
const A = `http://cafeteria.localhost:${puerto}`;
const B = `http://segunda-cafeteria.localhost:${puerto}`;
const P = `http://panel.localhost:${puerto}`;
const X = `http://ajeno.test:${puerto}`;

async function sinOperativa(respuesta, estado) {
    expect(respuesta.status(), respuesta.url()).toBe(estado);
    expect(await respuesta.headerValue('x-e2e-operativa')).toBeNull();
    expect(await respuesta.headerValue('set-cookie')).toBeNull();
    expect(await respuesta.headerValue('cache-control')).toContain('no-store');
}

async function iniciarSesion(page, host, marca) {
    const datos = page.waitForResponse(`${host}/api/caja`);
    expect((await page.goto(host)).status()).toBe(200);
    const caja = await datos;
    expect(caja.status(), caja.url()).toBe(200);
    expect(await caja.headerValue('x-e2e-operativa')).toBe('1');
    await expect(page.getByText(marca, { exact: true })).toBeVisible();
    const estado = await page.evaluate(async (credenciales) => {
        const res = await fetch('/api/auth', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credenciales)
        });
        return res.status;
    }, {
        accion: 'login', nombreUsuario: 'propietario e2e', pin: process.env.POS_E2E_CLAVE
    });
    expect(estado).toBe(200);
}

async function cookiePOS(context, host) {
    return (await context.cookies(host)).find(({ name }) => name === 'pos_session');
}

async function postHermano(page, destino) {
    // El navegador fija Origin en una navegación POST sin preflight.
    const origen = new URL(page.url()).origin;
    const recibida = page.waitForResponse((res) => res.url() === destino && res.request().method() === 'POST');
    await page.evaluate((url) => {
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = url;
        form.innerHTML = '<input name="accion" value="logout">';
        document.body.append(form);
        form.submit();
    }, destino);
    const respuesta = await recibida;
    await page.waitForURL(destino);
    expect(await respuesta.headerValue('x-e2e-origen')).toBe(origen);
    await sinOperativa(respuesta, 403);
    await page.goto(`${origen}/api/health`);
}

test('15.01 · A y B conservan cookies distintas y rechazan escrituras de un origen hermano', async ({ page, context }) => {
    await iniciarSesion(page, A, 'Cafetería de prueba');
    const primera = await cookiePOS(context, A);
    expect(primera?.domain).toBe('cafeteria.localhost');
    expect(primera.httpOnly).toBe(true);
    expect(primera.path).toBe('/');
    expect(primera.sameSite).toBe('Lax');
    for (const host of [B, P, X]) expect(Boolean(await cookiePOS(context, host))).toBe(false);
    // Incluso si alguien traslada el valor manualmente, el JWT de A no abre A ni B.
    await context.addCookies([{ name: primera.name, value: primera.value, url: B, httpOnly: true }]);
    const copiada = await page.goto(`${B}/api/auth`);
    await sinOperativa(copiada, 200);
    expect((await copiada.json()).usuarioSesion).toBeNull();
    await context.clearCookies({ name: 'pos_session', domain: new URL(B).hostname });
    await iniciarSesion(page, B, 'Segundo negocio de prueba');
    const segunda = await cookiePOS(context, B);
    expect(segunda?.domain).toBe('segunda-cafeteria.localhost');
    expect(segunda.value !== primera.value).toBe(true);
    await postHermano(page, `${A}/api/auth`);
    await postHermano(page, `${P}/api/plataforma/login`);
    await page.goto(A);
    await postHermano(page, `${B}/caja/pos`);
    await postHermano(page, `${P}/plataforma`);
    await sinOperativa(await page.goto(`${P}/plataforma`), 200);
    expect(Boolean(await cookiePOS(context, P))).toBe(false);
    await postHermano(page, `${B}/api/auth`);
    await sinOperativa(await page.goto(X), 400);
    await postHermano(page, `${P}/api/plataforma/login`);
    for (const [host, anterior] of [[A, primera], [B, segunda]]) {
        expect((await cookiePOS(context, host))?.value === anterior.value).toBe(true);
        const respuesta = await page.goto(`${host}/api/auth`);
        expect(respuesta.status()).toBe(200);
        expect(await respuesta.headerValue('x-e2e-operativa')).toBe('1');
        for (const ruta of ['/plataforma', '/plataforma/negocios', '/api/plataforma/negocios']) {
            await sinOperativa(await page.goto(host + ruta), 404);
        }
    }
    const cierre = await page.evaluate(async () => {
        const res = await fetch('/api/auth', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accion: 'logout' })
        });
        return res.status;
    });
    expect(cierre).toBe(200);
    expect(Boolean(await cookiePOS(context, B))).toBe(false);
    expect((await cookiePOS(context, A))?.value === primera.value).toBe(true);
});

test('15.01 · raíz fija sin POS, recursos aislados y sonda mínima en el navegador', async ({ page, context }) => {
    await context.addCookies([{ name: 'pos_session', url: P, value: 'sintetica' }]);
    const navegaciones = [];
    page.on('request', (req) => navegaciones.push(req.url()));
    const destino = await page.goto(`${P}/?returnTo=${X}/caja`);
    expect(destino.url()).toBe(`${P}/plataforma`);
    const salto = await destino.request().redirectedFrom().response();
    await sinOperativa(salto, 307);
    expect(await salto.headerValue('location')).toBe(`${P}/plataforma`);
    await sinOperativa(destino, 200);
    await expect(page.getByRole('heading', { name: 'Ingreso privado' })).toBeVisible();
    expect(navegaciones.some((url) => /\/api\/caja|\/manifest.json|\/icons\//.test(url))).toBe(false);
    for (const ruta of ['/admin', '/admin/usuarios', '/caja', '/caja/pos', '/api/auth', '/api/caja',
        '/api/configuracion', '/api/reportes', '/manifest.json', '/icons/icon-192.svg', '/_next/image',
        '/plataforma/desconocida', '/api/health/detalles']) {
        await sinOperativa(await page.goto(P + ruta), 404);
    }
    await sinOperativa(await page.goto(`http://panel.localhost.ajeno.test:${puerto}/`), 400);
    for (const host of [A, B, P, `http://127.0.0.1:${puerto}`]) {
        const salud = await page.goto(`${host}/api/health`);
        await sinOperativa(salud, 200);
        expect(await salud.json()).toEqual({ status: 'ok' });
    }
});

test('15.01 · sin JavaScript, recursos versionados y métodos de acceso directo', async ({ browser, playwright }) => {
    const pagina = await browser.newPage({ javaScriptEnabled: false });
    const api = await playwright.request.newContext({ baseURL: `http://127.0.0.1:${puerto}` });
    try {
        await sinOperativa(await pagina.goto(P), 200);
        expect(await pagina.locator('noscript').textContent()).toContain('JavaScript');
        expect(pagina.url()).toBe(`${P}/plataforma`);
        await pagina.goto(A);
        const recurso = await pagina.locator('script[src^="/_next/static/"]').first().getAttribute('src');
        for (const host of [P, A, B]) {
            const respuesta = await pagina.goto(host + recurso);
            expect(respuesta.status()).toBe(200);
            expect(await respuesta.headerValue('set-cookie')).toBeNull();
            expect(await respuesta.headerValue('x-e2e-operativa')).toBeNull();
        }
        // Solo para variantes de transporte que el navegador no permite construir.
        const panel = new URL(P).host;
        const negocio = new URL(A).host;
        for (const [method, ruta, host, extras, status] of [
            ['GET', '/', 'panel.localhost:1', {}, 400],
            ['GET', '/', 'cafeteria.localhost:1', {}, 400],
            ['GET', '/plataforma', panel, { 'x-forwarded-host': negocio }, 400],
            ['GET', '/admin/usuarios', panel, { rsc: '1', 'next-router-prefetch': '1' }, 404],
            ['GET', '/plataforma', negocio, { rsc: '1' }, 404],
            ['GET', '/', `inexistente.localhost:${puerto}`, {}, 404],
            ['GET', '/api/caja', `inexistente.localhost:${puerto}`, {}, 404],
            ['POST', '/api/auth', negocio, {}, 403],
            ['POST', '/api/auth', panel, { origin: P }, 404],
            ['POST', '/plataforma', panel, { origin: P, 'next-action': 'pos' }, 404],
            ['POST', '/api/plataforma/alta', panel, { origin: P }, 404],
            ['POST', '/api/plataforma/login', negocio, { origin: A }, 404],
            ['POST', '/api/health', panel, {}, 405],
            ['POST', '/', panel, { origin: P }, 405]
        ]) {
            const respuesta = await api.fetch(ruta, { method, headers: { host, ...extras }, maxRedirects: 0 });
            expect(respuesta.status(), `${method} ${host}${ruta}`).toBe(status);
            expect(respuesta.headers()['set-cookie']).toBeUndefined();
            expect(respuesta.headers()['x-e2e-operativa']).toBeUndefined();
            expect(respuesta.headers()['location']).toBeUndefined();
            expect(respuesta.headers()['cache-control']).toContain('no-store');
        }
    } finally {
        await api.dispose();
        await pagina.close();
    }
});
