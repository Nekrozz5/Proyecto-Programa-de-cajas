const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { enTransaccionPostgres } = require('../../database/postgres');
const { aleatorio, resumen, opcionesCookie } = require('../../server/lib/sesion-plataforma');
const { iniciarAdmin, conBaseComercial } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { panel } = require('./helpers/plataforma');

test.use({ trace: 'off', screenshot: 'off', video: 'off' });

const ruta = '/admin/soporte';
const bandeja = panel + '/plataforma?vista=soporte';
const boton = (page, name) => page.getByRole('button', { name, exact: true });
const nota = 'Diagnóstico interno reservado para soporte';
const respuesta = '<strong>Prueba la impresora</strong> & confirma.';
const baseURL = escenario => 'http://' + escenarios[escenario] + '.localhost:' + process.env.POS_E2E_BOUND_PORT;

async function conControl(ejecutar) {
    const connectionString = process.env.CONTROL_DATABASE_URL;
    const base = new URL(connectionString).pathname.slice(1);
    expect(base).toMatch(/^pos_f3_[a-f0-9]{20}_0$/);
    expect(panel).toMatch(/^http:\/\/panel\.localhost:\d+$/);
    const control = new Pool({ connectionString, max: 2 });
    try {
        const { rows: [destino] } = await control.query('SELECT current_database() AS base');
        expect(destino.base).toBe(base);
        await ejecutarMigracionesPlataforma({ soporte: true });
        const slugs = [escenarios.CD, escenarios.CE];
        const { rows: negocios } = await control.query('SELECT tenant_id FROM control_tenants WHERE slug = ANY($1)', [slugs]);
        const ids = negocios.map(negocio => negocio.tenant_id);
        expect(ids).toHaveLength(2);
        const { rows: [previo] } = await control.query('SELECT id, permisos FROM plataforma_identidad WHERE titular');
        const actor = previo?.id ?? randomUUID();
        const permisos = ['sesion', 'negocios.leer', 'soporte.leer', 'soporte.gestionar', 'soporte.interno'];
        const token = aleatorio();
        const huella = resumen(panel, 'sesion', token);
        await enTransaccionPostgres(control, async cliente => {
            if (previo) {
                await cliente.query('UPDATE plataforma_identidad SET permisos = $2 WHERE id = $1',
                    [actor, [...new Set([...previo.permisos, ...permisos])]]);
            } else {
                await cliente.query(`INSERT INTO plataforma_identidad (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
                    VALUES ($1, 'soporte-e2e', $2, 'activa', $3, $4, 1)`, [actor, aleatorio(), permisos, aleatorio()]);
            }
            await cliente.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
                VALUES ($1, $2, now() - interval '1 second', now() - interval '1 second')`, [huella, actor]);
        });
        try {
            await ejecutar({ control, actor, token });
        } finally {
            await enTransaccionPostgres(control, async cliente => {
                await cliente.query('ALTER TABLE soporte_historial DISABLE TRIGGER soporte_historial_inmutable');
                await cliente.query('DELETE FROM soporte_historial WHERE tenant_id = ANY($1::uuid[])', [ids]);
                await cliente.query('ALTER TABLE soporte_historial ENABLE TRIGGER soporte_historial_inmutable');
                await cliente.query('DELETE FROM soporte_casos WHERE tenant_id = ANY($1::uuid[])', [ids]);
                await cliente.query('DELETE FROM plataforma_sesiones WHERE resumen = $1 AND actor = $2', [huella, actor]);
                if (previo) {
                    await cliente.query('UPDATE plataforma_identidad SET permisos = $2 WHERE id = $1', [actor, previo.permisos]);
                } else {
                    await cliente.query('DELETE FROM plataforma_identidad WHERE id = $1', [actor]);
                }
            });
        }
    } finally {
        await control.end();
    }
}

function esAccion(peticion, ruta) {
    return peticion.method() === 'POST' && peticion.headers()['next-action'] &&
        new URL(peticion.url()).pathname === ruta;
}

async function accion(page, path, contiene, disparar) {
    const espera = page.waitForResponse(async res => {
        if (!esAccion(res.request(), path)) return false;
        const texto = await res.text().catch(() => '');
        return typeof contiene === 'string' ? texto.includes(contiene) : contiene.test(texto);
    });
    const [res] = await Promise.all([espera, disparar()]);
    expect(res.status()).toBe(200);
    if (path === '/plataforma') expect(res.headers()['x-e2e-operativa']).toBeUndefined();
    return res;
}

async function crearCaso(page, asunto) {
    await page.getByLabel('Asunto', { exact: true }).fill(asunto);
    await page.keyboard.press('Tab');
    const descripcion = page.getByLabel('Descripción del problema', { exact: true });
    await expect(descripcion).toBeFocused();
    await descripcion.fill('La impresión se detiene al iniciar.');
    await page.keyboard.press('Tab');
    await expect(boton(page, 'Enviar solicitud')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: new RegExp(asunto) })).toBeVisible();
    return new URL(page.url()).searchParams.get('caso');
}

async function sinDesborde(page) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test('SOP-001 · dos hosts de negocio y el panel, privacidad, reenvío y cierre concurrente', async ({ browser }) => {
    test.setTimeout(120_000);
    await conControl(async ({ control, actor, token }) => {
        const viewport = { width: 360, height: 780 };
        const negocioA = await browser.newContext({ baseURL: baseURL('CD'), viewport });
        const negocioB = await browser.newContext({ baseURL: baseURL('CE'), viewport });
        const plataforma = await browser.newContext({ viewport });
        try {
            const a = await negocioA.newPage();
            const b = await negocioB.newPage();
            const central = await plataforma.newPage();
            await plataforma.addCookies([{ name: opcionesCookie(panel, 'sesion').name, value: token, url: panel,
                httpOnly: true, sameSite: 'Strict' }]);
            await iniciarAdmin(a, 'propietario', ruta);
            await expect(a.getByText('Todavía no tienes solicitudes.')).toBeVisible();
            await central.goto(bandeja);
            await expect(central.getByText('Todavía no hay solicitudes.')).toBeVisible();
            await sinDesborde(central);

            const casoA = await crearCaso(a, 'Impresora del negocio A');
            const urlA = a.url();
            await sinDesborde(a);
            await iniciarAdmin(b, 'propietario', ruta);
            const casoB = await crearCaso(b, 'Impresora del negocio B');
            expect(casoA).not.toBe(casoB);
            const { rows: casos } = await control.query(
                'SELECT id, solicitante FROM soporte_casos WHERE id = ANY($1::uuid[])', [[casoA, casoB]]);
            expect(casos).toHaveLength(2);
            expect(casos[0].solicitante).toBe(casos[1].solicitante);
            const ajeno = await accion(b, ruta, '"ok":false,"status":404',
                () => b.goto(ruta + '?caso=' + casoA));
            expect(await ajeno.text()).not.toContain('Impresora del negocio A');
            await expect(b.getByRole('alert').filter({ hasText: 'Caso no disponible.' })).toBeVisible();
            await b.getByRole('link', { name: 'Volver a mis solicitudes' }).click();
            await expect(b.getByRole('link', { name: /Impresora del negocio B/ })).toBeVisible();
            await expect(b.getByRole('link', { name: /Impresora del negocio A/ })).toHaveCount(0);

            await central.goto(bandeja);
            await expect(central.getByRole('link', { name: /Impresora del negocio B/ })).toBeVisible();
            await central.getByRole('link', { name: /Impresora del negocio A/ }).press('Enter');
            await expect(central.getByText('Eventos visibles: 1')).toBeVisible();
            await accion(central, '/plataforma', '"repetida":false', () => boton(central, 'Asignarme caso').click());
            await expect(central.getByText('Responsable: ' + actor)).toBeVisible();
            await boton(central, 'Consultar actividad interna').click();
            await expect(central.getByText('Eventos internos: 1')).toBeVisible();
            await central.getByLabel('Nota interna · solo equipo de soporte').fill(nota);
            await accion(central, '/plataforma', '"repetida":false', () => boton(central, 'Guardar nota interna').click());
            await expect(central.getByText('Eventos internos: 2')).toBeVisible();
            await expect(central.getByText(nota, { exact: true })).toBeVisible();
            await expect(central.getByLabel('Respuesta visible al solicitante')).toHaveValue('');
            const publico = await accion(a, ruta, '"total":1', () => boton(a, 'Actualizar conversación').click());
            expect(await publico.text()).not.toContain(nota);
            expect(await publico.text()).not.toContain(actor);
            await expect(a.getByText('Eventos visibles: 1')).toBeVisible();
            await expect(a.getByText(nota, { exact: true })).toHaveCount(0);
            await boton(a, 'Avisos · 0 pendientes').click();
            const avisos = a.getByRole('dialog');
            await expect(avisos).toBeVisible();
            await expect(avisos.getByText(nota, { exact: true })).toHaveCount(0);
            await a.keyboard.press('Escape');
            await expect(avisos).toBeHidden();

            const interceptar = async (route, peticion) => {
                if (!esAccion(peticion, '/plataforma') || !peticion.postData()?.includes('Prueba la impresora')) {
                    return route.fallback();
                }
                // El cliente de Playwright usa el DNS de Node. Conserva el
                // Host y Origin del navegador al conectar al fixture local.
                const enlace = new URL(peticion.url());
                const headers = { ...await peticion.allHeaders(), host: enlace.host };
                enlace.hostname = '127.0.0.1';
                const recibida = await route.fetch({ url: enlace.href, headers, maxRedirects: 0 })
                    .catch(() => { throw new Error('Falló el reenvío al fixture de soporte.'); });
                expect((await recibida.text()).includes('"repetida":false')).toBe(true);
                await route.abort();
            };
            await central.route('**/plataforma?**', interceptar);
            await central.getByLabel('Respuesta visible al solicitante').fill(respuesta);
            await boton(central, 'Publicar respuesta').click();
            await expect(central.getByRole('alert').filter({ hasText: 'Reintenta aquí' })).toBeVisible();
            await expect(central.getByLabel('Respuesta visible al solicitante')).toHaveValue(respuesta);
            await central.unroute('**/plataforma?**', interceptar);
            await accion(central, '/plataforma', '"repetida":true', () => boton(central, 'Reintentar envío').click());
            await expect(central.getByText('Eventos visibles: 2')).toBeVisible();

            const segunda = await negocioA.newPage();
            let fallo = true;
            await segunda.route('**/admin/soporte?**', async (route, peticion) => {
                if (!esAccion(peticion, ruta) || !peticion.postData()?.includes('"cursor":null') || !fallo) {
                    return route.fallback();
                }
                fallo = false;
                await expect(segunda.getByText('Cargando conversación…')).toBeVisible();
                await route.abort();
            });
            await segunda.goto(urlA);
            await expect(segunda.getByRole('alert').filter({ hasText: 'No se pudo completar la consulta.' })).toBeVisible();
            const recuperada = await accion(segunda, ruta, '"total":2', () => boton(segunda, 'Reintentar conversación').press('Enter'));
            const datos = await recuperada.text();
            expect(datos).toContain(respuesta);
            expect(datos).not.toContain(nota);
            await expect(segunda.getByText(respuesta, { exact: true })).toHaveCount(1);
            await expect(segunda.locator('strong').filter({ hasText: 'Prueba la impresora' })).toHaveCount(0);
            await sinDesborde(segunda);
            await sinDesborde(central);

            const resultadoCierre = /"repetida":false|"ok":false,"status":409/;
            const [cierreLocal, cierreCentral] = await Promise.all([
                accion(segunda, ruta, resultadoCierre, () => boton(segunda, 'Cerrar caso').click()),
                accion(central, '/plataforma', resultadoCierre, () => boton(central, 'Cerrar caso').click())
            ]);
            const ganoSoporte = (await cierreCentral.text()).includes('"repetida":false');
            expect((await cierreLocal.text()).includes('"repetida":false')).toBe(!ganoSoporte);
            await expect(boton(segunda, 'Reabrir caso')).toBeVisible();
            await expect(boton(central, 'Reabrir caso')).toBeVisible();
            await boton(central, 'Reabrir caso').click();
            await expect(central.getByText('Eventos visibles: 4')).toBeVisible();
            await boton(a, 'Actualizar conversación').click();
            await expect(a.getByText('Eventos visibles: 4')).toBeVisible();
            await expect(a.getByText(nota, { exact: true })).toHaveCount(0);
            await a.getByLabel('Mensaje', { exact: true }).fill('La impresión funciona de nuevo.');
            await boton(a, 'Enviar mensaje').click();
            await expect(a.getByText('Eventos visibles: 5')).toBeVisible();
            await boton(central, 'Actualizar conversación').click();
            await expect(central.getByText('La impresión funciona de nuevo.', { exact: true })).toBeVisible();

            const { rows: historial } = await control.query(
                'SELECT tipo, titular, interno FROM soporte_historial WHERE caso_id = $1 ORDER BY orden', [casoA]);
            expect(historial).toEqual([
                { tipo: 'crear', titular: null, interno: false },
                { tipo: 'asignar', titular: actor, interno: true },
                { tipo: 'nota', titular: actor, interno: true },
                { tipo: 'responder', titular: actor, interno: false },
                { tipo: 'cerrar', titular: ganoSoporte ? actor : null, interno: false },
                { tipo: 'reabrir', titular: actor, interno: false },
                { tipo: 'comentar', titular: null, interno: false }
            ]);
            const { rows: eventos } = await control.query(`SELECT operacion, motivo FROM plataforma_eventos
                WHERE correlacion = $1 AND operacion LIKE 'soporte.%'`, [casoA]);
            expect(eventos).toEqual(expect.arrayContaining([
                { operacion: 'soporte.panel.responder', motivo: 'reintento' },
                { operacion: ganoSoporte ? 'soporte.local.cerrar' : 'soporte.panel.cerrar', motivo: '409' }
            ]));
            for (const escenario of ['CD', 'CE']) {
                await conBaseComercial(escenario, async pool => {
                    expect((await pool.query('SELECT count(*)::int AS total FROM avisos')).rows[0].total).toBe(0);
                });
            }
        } finally {
            await Promise.all([negocioA.close(), negocioB.close(), plataforma.close()]);
        }
    });
});
