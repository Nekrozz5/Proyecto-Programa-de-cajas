const { test, expect } = require('@playwright/test');
const { randomBytes } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chmod } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Pool } = require('pg');
const { enTransaccionPostgres } = require('../../database/postgres');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { instalarInvitacionesEnPool } = require('../../database/migraciones-tenant');
const { urlPruebas } = require('../postgres-fixture');
const { panel, conPanelSuscripciones } = require('./helpers/plataforma');

const ejecutar = promisify(execFile);
const slug = 'invitacion-local-e2e';
const correo = 'propiedad@example.test';
const clave = 'Ensayo8-' + randomBytes(16).toString('hex');
const boton = (page, name) => page.getByRole('button', { name, exact: true });

function porLoopback(direccion) {
    const url = new URL(direccion);
    const host = url.host;
    url.hostname = '127.0.0.1';
    return { url: url.href, host };
}

function consultar(page, method, direccion) {
    const { url, host } = porLoopback(direccion);
    return page.request.fetch(url, { method, headers: { host }, maxRedirects: 0 });
}

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

async function conBuzon(base, fn) {
    const entregas = [];
    const socket = join(tmpdir(), 'admicash-invitacion-' + base + '.sock');
    const servidor = createServer(async (req, res) => {
        try {
            let texto = '';
            for await (const bloque of req) {
                texto += bloque;
                if (texto.length > 2048) throw new Error('Tamaño inválido.');
            }
            entregas.push(JSON.parse(texto));
            res.writeHead(204).end();
        } catch {
            res.writeHead(400).end();
        }
    });
    servidor.listen(socket);
    await once(servidor, 'listening');
    try {
        await chmod(socket, 0o600);
        await fn(entregas);
    } finally {
        await new Promise((resolve, reject) => servidor.close(error => error ? reject(error) : resolve()));
    }
}

async function conBaseDelLote(control, intento, fn) {
    const { rows: [{ nombre }] } = await control.query('SELECT current_database() AS nombre');
    expect(nombre).toMatch(/^pos_f3_[a-f0-9]{20}_0$/);
    const mantenimiento = urlPruebas();
    const url = new URL(mantenimiento);
    url.pathname = '/' + nombre;
    expect(url.href === process.env.CONTROL_DATABASE_URL).toBe(true);

    const base = JSON.parse(process.env.POS_E2E_BASES_INVITACION)[intento];
    expect(base).toMatch(/^pos_f3_[a-f0-9]{20}_[1-9]\d*$/);
    expect(base.startsWith(nombre.slice(0, -1))).toBe(true);
    expect(base).not.toBe(process.env.POS_E2E_BASE_ALTA);
    const negocios = Object.values(JSON.parse(process.env.TENANT_DATABASE_URLS_JSON));
    expect(negocios.some(destino => new URL(destino).pathname === '/' + base)).toBe(false);

    url.pathname = '/' + base;
    const local = new Pool({ connectionString: url.href, max: 1 });
    try {
        await fn(local, nombre, base);
    } finally {
        await local.end();
    }
}

async function limpiar(control) {
    await enTransaccionPostgres(control, async client => {
        const { rows: [alta] } = await client.query('DELETE FROM plataforma_altas WHERE slug = $1 RETURNING tenant_id', [slug]);
        if (!alta) return;
        await client.query('ALTER TABLE plataforma_asignaciones DISABLE TRIGGER plataforma_asignaciones_inmutables');
        await client.query('DELETE FROM plataforma_asignaciones WHERE tenant_id = $1', [alta.tenant_id]);
        await client.query('ALTER TABLE plataforma_asignaciones ENABLE TRIGGER plataforma_asignaciones_inmutables');
        await client.query('DELETE FROM control_tenants WHERE tenant_id = $1 AND slug = $2', [alta.tenant_id, slug]);
    });
}

test('17.03 · entrega privada, visita previa, corte tras canje y vuelta al acceso restringido', async ({ browser }, info) => {
    test.setTimeout(90000);
    await conPanelSuscripciones(browser, { negocios: [] }, async ({ control, central }) => {
        await ejecutarMigracionesPlataforma({ altas: true });
        await control.query(`UPDATE plataforma_identidad SET permisos = ARRAY(
            SELECT DISTINCT unnest(permisos || ARRAY['negocios.crear','planes.asignar','planes.leer'])
        ) WHERE titular`);
        try {
            await conBaseDelLote(control, info.retry, (local, baseControl, base) => conBuzon(baseControl, async entregas => {
                await central.goto(panel + '/plataforma?vista=alta');
                await central.getByLabel('Nombre del negocio').fill('Negocio invitado');
                await central.getByLabel('Subdominio').fill(slug);
                await central.getByLabel('Plan y versión').selectOption({ label: 'Básico · versión 1' });
                await boton(central, 'Revisar alta').click();
                await boton(central, 'Confirmar alta').click();
                await expect(central.getByRole('heading', { name: 'Solicitud aceptada' })).toBeVisible();
                const { rows: [alta] } = await control.query('SELECT operacion_id, tenant_id FROM plataforma_altas WHERE slug = $1', [slug]);
                await ejecutar(process.execPath, ['scripts/procesar-altas.js', baseControl, alta.operacion_id, base], {
                    env: { NODE_ENV: 'test', POSTGRES_TEST_URL: urlPruebas().href }
                });
                await instalarInvitacionesEnPool(local);
                await boton(central, 'Actualizar estado').click();
                await boton(central, 'Consultar invitación').click();
                await central.getByLabel('Correo del destinatario').fill(correo);
                const entrega = central.getByText('Entrega simulada en el buzón privado de pruebas.', { exact: true });
                await boton(central, 'Emitir invitación').click();
                await expect(entrega).toBeVisible();
                await expect(central.getByText('Invitación vigente')).toBeVisible();
                expect(entregas.length).toBe(1);
                await boton(central, 'Revocar invitación').click();
                await expect(central.getByText('Invitación revocada')).toBeVisible();
                await boton(central, 'Reenviar invitación').click();
                await expect(central.getByText('Invitación vigente')).toBeVisible();
                await expect(entrega).toBeVisible();
                expect(entregas.length).toBe(2);
                const { enlace, codigo, destinatario } = entregas.at(-1);
                const hostNegocio = panel.replace('panel.', slug + '.');
                expect(enlace === hostNegocio + '/activar' && destinatario === correo).toBe(true);
                expect((await central.content()).includes(codigo)).toBe(false);
                expect(new URL(central.url()).href.includes(codigo)).toBe(false);

                const propietario = await browser.newPage({ viewport: { width: 360, height: 760 } });
                try {
                    expect((await consultar(propietario, 'HEAD', enlace)).status()).toBe(200);
                    await propietario.goto(enlace);
                    // Durante la navegación puede coexistir una copia oculta del formulario.
                    const formulario = propietario.getByRole('main').locator('form:visible');
                    const invitado = propietario.getByLabel('Correo invitado', { exact: true }).filter({ visible: true });
                    await expect(formulario.getByRole('heading', { name: 'Canjear invitación' })).toBeVisible();
                    expect((await local.query('SELECT FROM cupos_operaciones')).rowCount).toBe(0);
                    expect((await consultar(propietario, 'GET', panel.replace('panel.', 'cafeteria.') + '/activar')).status()).toBe(404);
                    expect((await consultar(propietario, 'GET', panel + '/activar')).status()).toBe(404);
                    await expect(invitado).toHaveCount(1);
                    await invitado.fill(correo);
                    await formulario.getByLabel('Código privado').fill(codigo);
                    await formulario.getByLabel('Nueva contraseña').fill(clave);
                    await formulario.getByLabel('Repite la contraseña').fill(clave);
                    await formulario.getByLabel('Confirmo que quiero crear la cuenta de propietario').check();
                    let confirmarCorte;
                    const cortada = new Promise(resolve => { confirmarCorte = resolve; });
                    await propietario.route(enlace, async route => {
                        if (route.request().method() !== 'POST') return route.continue();
                        const { url, host } = porLoopback(enlace);
                        const headers = await route.request().allHeaders();
                        let estado;
                        try {
                            const respuesta = await route.fetch({ url, headers: { ...headers, host }, maxRedirects: 0 });
                            estado = respuesta.status();
                        } finally {
                            await route.abort();
                            confirmarCorte(estado);
                        }
                    });
                    await boton(formulario, 'Confirmar canje').click();
                    expect([200, 303]).toContain(await cortada);
                    await propietario.unroute(enlace);
                    expect((await local.query('SELECT FROM cupos_operaciones')).rowCount).toBe(1);
                    await propietario.goto(enlace);
                    await expect(formulario.getByRole('heading', { name: 'Volver a la configuración' })).toBeVisible();
                    await expect(invitado).toHaveCount(0);
                    await formulario.getByLabel('Correo de la cuenta').fill(correo);
                    await formulario.getByLabel('Contraseña', { exact: true }).fill(clave);
                    await boton(formulario, 'Entrar a la configuración').click();
                    await expect(propietario.getByRole('main').getByText('Acceso de configuración confirmado', { exact: true })).toBeVisible();
                    const cookies = await propietario.context().cookies(enlace);
                    expect(cookies.map(({ name, path, httpOnly }) => ({ name, path, httpOnly }))).toEqual([
                        { name: 'admicash_incorporacion', path: '/activar', httpOnly: true }
                    ]);
                    expect((await consultar(propietario, 'GET', hostNegocio + '/api/auth')).status()).toBe(404);
                    await propietario.goto(panel + '/plataforma');
                    expect((await propietario.context().cookies(panel)).length).toBe(0);
                    await boton(central, 'Consultar invitación').click();
                    await expect(central.getByText('Primer propietario confirmado')).toBeVisible();
                    expect((await local.query("SELECT FROM usuarios WHERE rol = 'propietario'")).rowCount).toBe(1);
                    expect((await local.query('SELECT FROM cupos_operaciones')).rowCount).toBe(1);
                    expect((await local.query('SELECT FROM cajas')).rowCount).toBe(0);
                    expect((await control.query('SELECT estado FROM control_tenants WHERE tenant_id = $1', [alta.tenant_id])).rows)
                        .toEqual([{ estado: 'suspendido' }]);
                } finally {
                    await propietario.close();
                }
            }));
        } finally {
            await limpiar(control);
        }
    });
});
