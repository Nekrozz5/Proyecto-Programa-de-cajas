const { test, expect } = require('@playwright/test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { Pool } = require('pg');
const { urlPruebas } = require('../postgres-fixture');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { enTransaccionPostgres } = require('../../database/postgres');
const { panel, conPanelSuscripciones } = require('./helpers/plataforma');

const slug = 'alta-sur-e2e';
const boton = (page, name) => page.getByRole('button', { name, exact: true });
const enlace = (page, name) => page.getByRole('link', { name, exact: true });
const sinDesborde = async page => expect(await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

// El fixture es dueño de la base hasta que termine la suite. Solo se admite
// la reserva de este lote, distinta del control y de los negocios del POS.
async function conBaseVacia(control, ejecutar) {
    const mantenimiento = urlPruebas();
    const { rows: [{ nombre }] } = await control.query('SELECT current_database() AS nombre');
    expect(nombre).toMatch(/^pos_f3_[a-f0-9]{20}_0$/);
    const url = new URL(mantenimiento);
    url.pathname = '/' + nombre;
    expect(url.href === process.env.CONTROL_DATABASE_URL).toBe(true);

    const base = process.env.POS_E2E_BASE_ALTA;
    expect(base).toMatch(/^pos_f3_[a-f0-9]{20}_[1-9]\d*$/);
    expect(base.startsWith(nombre.slice(0, -1))).toBe(true);
    const negocios = Object.values(JSON.parse(process.env.TENANT_DATABASE_URLS_JSON));
    expect(negocios.some(destino => new URL(destino).pathname === '/' + base)).toBe(false);

    const admin = new Pool({ connectionString: mantenimiento.href, max: 1 });
    try {
        // Sin esquema de destino, la primera migración falla después de
        // confirmar las marcas de base y de custodia en ensayo_alta.
        await admin.query('ALTER DATABASE ' + base + ' SET search_path = sin_destino');
        const procesar = async operacion => {
            const hijo = spawn(process.execPath, ['scripts/procesar-altas.js', nombre, operacion, base], {
                stdio: 'ignore', env: { NODE_ENV: 'test', POSTGRES_TEST_URL: mantenimiento.href }
            });
            const [codigo] = await once(hijo, 'close');
            return codigo;
        };
        await ejecutar(procesar, () => admin.query('ALTER DATABASE ' + base + ' RESET search_path'));
    } finally {
        await admin.end();
    }
}

async function limpiarEnsayo(control) {
    await enTransaccionPostgres(control, async client => {
        const { rows: [alta] } = await client.query('DELETE FROM plataforma_altas WHERE slug = $1 RETURNING tenant_id', [slug]);
        if (!alta) return;
        await client.query('ALTER TABLE plataforma_asignaciones DISABLE TRIGGER plataforma_asignaciones_inmutables');
        await client.query('DELETE FROM plataforma_asignaciones WHERE tenant_id = $1', [alta.tenant_id]);
        await client.query('ALTER TABLE plataforma_asignaciones ENABLE TRIGGER plataforma_asignaciones_inmutables');
        await client.query('DELETE FROM control_tenants WHERE tenant_id = $1 AND slug = $2', [alta.tenant_id, slug]);
    });
}

async function conAltas(browser, pruebas, ejecutar) {
    await conPanelSuscripciones(browser, { pruebas, negocios: [] }, async ({ control, central: page, inventario }) => {
        await ejecutarMigracionesPlataforma({ altas: true });
        expect(inventario.some(n => n.slug === slug)).toBe(false);
        await control.query(`UPDATE plataforma_identidad SET permisos = permisos ||
            ARRAY['negocios.crear','planes.asignar','planes.leer'] WHERE titular`);
        const filas = async () => (await control.query(`
            SELECT operacion_id, etapa, error, intentos, estado, inicio, schema_version
            FROM plataforma_altas a JOIN control_tenants t USING (tenant_id) WHERE a.slug = $1
        `, [slug])).rows;
        try {
            await ejecutar({ page, control, filas, anterior: inventario[0].tenant_id });
        } finally {
            await limpiarEnsayo(control);
        }
    });
}

test('17.02 · pago con corte antes del registro y confirmación de la misma intención', async ({ browser }) => {
    await conAltas(browser, false, async ({ page, filas }) => {
        await page.goto(panel + '/plataforma?vista=alta');
        await page.getByLabel('Nombre del negocio').fill('Pago de ensayo');
        await page.getByLabel('Subdominio').fill(slug);
        await page.getByLabel('Plan y versión').selectOption({ label: 'Básico · versión 1' });
        await boton(page, 'Revisar alta').press('Enter');
        await expect(page.locator('dl').getByText('Pago mensual')).toBeVisible();
        await expect(page.getByText('3 usuarios · 1 terminal')).toBeVisible();
        await page.route('**/plataforma?vista=alta', route => route.abort(), { times: 1 });
        await boton(page, 'Confirmar alta').press('Enter');
        await expect(boton(page, 'Reintentar consulta')).toBeVisible();
        const referencia = new URL(page.url()).hash.slice(1);
        expect(await filas()).toEqual([]);
        await boton(page, 'Reintentar consulta').press('Enter');
        await expect(page.getByText(/Puedes confirmar con la misma referencia/)).toBeVisible();
        await boton(page, 'Confirmar alta').press('Enter');
        await expect(page.getByRole('heading', { name: 'Solicitud aceptada' })).toBeVisible();
        expect(await filas()).toEqual([{ operacion_id: referencia, etapa: 'registrada', error: null,
            intentos: 0, estado: 'suspendido', inicio: null, schema_version: 0 }]);
    });
});

test('17.02 · alta única a 360 px, corte tras confirmar y recuperación de la migración', async ({ browser }) => {
    test.setTimeout(90000);
    await conAltas(browser, true, async ({ control, page, filas, anterior }) => {
        await page.goto(panel + '/plataforma?vista=alta&id=' + anterior);
        await expect(page.getByText('Este negocio no tiene una solicitud de alta.')).toBeVisible();
        await enlace(page, 'Volver a negocios').click();
        const ruta = '**/plataforma?vista=alta';
        await page.route(ruta, async route => {
            if (route.request().method() !== 'POST') return route.continue();
            await expect(page.getByText('Cargando planes…')).toBeVisible();
            await route.abort();
        });
        await enlace(page, 'Crear negocio').press('Enter');
        await expect(page.getByText('No se pudieron cargar los planes.')).toBeVisible();
        await page.unroute(ruta);
        await boton(page, 'Reintentar consulta').press('Enter');
        await page.getByLabel('Nombre del negocio').fill('  Cafetería Sur  ');
        await page.keyboard.press('Tab');
        const subdominio = page.getByLabel('Subdominio');
        await expect(subdominio).toBeFocused();
        await subdominio.fill(' PANEL ');
        await page.getByLabel('Plan y versión').selectOption({ label: 'Estándar · versión 1' });
        await boton(page, 'Revisar alta').press('Enter');
        await expect(page.getByRole('alert').filter({ hasText: 'El subdominio «panel» está reservado.' })).toBeVisible();
        expect((await control.query("SELECT FROM control_tenants WHERE slug = 'panel'")).rowCount).toBe(0);
        await subdominio.fill(' ALTA-SUR-E2E ');
        await page.getByLabel('Modalidad').selectOption('prueba');
        await page.getByLabel('Días de prueba').fill('7');
        await boton(page, 'Revisar alta').press('Enter');
        for (const valor of ['Cafetería Sur', panel.replace('panel.', slug + '.'), 'Estándar · versión 1',
            '10 usuarios · 3 terminales', 'Prueba gratuita de 7 días', 'Al completar la activación del negocio (La Paz)']) {
            await expect(page.locator('dl').getByText(valor, { exact: true })).toBeVisible();
        }
        expect(await filas()).toEqual([]);
        await sinDesborde(page);

        let envios = 0;
        await page.route(ruta, async route => {
            const request = route.request();
            if (request.method() !== 'POST') return route.continue();
            envios++;
            const url = new URL(request.url());
            const headers = await request.allHeaders();
            headers.host = url.host;
            url.hostname = '127.0.0.1';
            const respuesta = await route.fetch({ url: url.href, headers });
            expect(respuesta.ok()).toBe(true);
            expect(await filas()).toHaveLength(1);
            await route.abort();
        });
        await boton(page, 'Confirmar alta').dblclick();
        await expect(page.getByText('No se pudo verificar el estado del alta.')).toBeVisible();
        await page.unroute(ruta);
        expect(envios).toBe(1);
        const [{ operacion_id: operacion }] = await filas();
        expect(new URL(page.url()).hash).toBe('#' + operacion);
        await page.reload();
        await expect(page.getByRole('heading', { name: 'Solicitud aceptada' })).toBeVisible();
        await expect(page.getByText(operacion)).toBeVisible();
        await conBaseVacia(control, async (procesar, reparar) => {
            expect(await procesar(operacion)).toBe(1);
            expect(await filas()).toEqual([{ operacion_id: operacion, etapa: 'secreto', error: 'migracion',
                intentos: 1, estado: 'suspendido', inicio: null, schema_version: 0 }]);
            await page.reload();
            await expect(page.getByText(/No se pudieron completar las migraciones/)).toBeVisible();
            await expect(page.getByText('Listo para operar')).toHaveCount(0);
            // Durante la transición Next puede mantener la vista anterior oculta.
            await expect(page.getByRole('main')).toHaveCount(1);
            await expect.poll(async () => (await page.locator('main').allTextContents()).join(' '))
                .not.toMatch(/pos_f3_|sin_destino|password|developer|verificador|secreto_id/i);
            await sinDesborde(page);
            await reparar();
            await boton(page, 'Reanudar preparación').press('Enter');
            await expect(page.getByRole('heading', { name: 'Preparación técnica' })).toBeVisible();
            expect(await procesar(operacion)).toBe(0);
            await boton(page, 'Actualizar estado').press('Enter');
            await expect(page.getByText('Pendiente de primer propietario')).toBeVisible();
            await enlace(page, 'Ver ficha').click();
            await enlace(page, 'Consultar alta').click();
            await expect(page.getByText(operacion)).toBeVisible();
            await expect(page.getByText('Pendiente de primer propietario')).toBeVisible();
            expect(await filas()).toEqual([{ operacion_id: operacion, etapa: 'incorporacion', error: null,
                intentos: 2, estado: 'suspendido', inicio: null, schema_version: 30 }]);
            expect((await control.query('SELECT FROM plataforma_asignaciones WHERE operacion_id = $1', [operacion])).rowCount).toBe(1);
        });
    });
});
