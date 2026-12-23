const { expect } = require('@playwright/test');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: esperar } = require('node:timers/promises');
const { generateSync } = require('otplib');
const { Pool } = require('pg');
const { enTransaccionPostgres } = require('../../../database/postgres');
const { ejecutarMigracionesPlataforma } = require('../../../database/migraciones-control');
const { aleatorio, resumen, opcionesCookie } = require('../../../server/lib/sesion-plataforma');
const { prepararAltaPrivada } = require('../../../server/repositories/identidad-plataforma.repo');

const panel = 'http://panel.localhost:' + process.env.POS_E2E_BOUND_PORT;
const boton = (page, name) => page.getByRole('button', { name, exact: true });

// Una invitación por control desechable, justo antes del ensayo (dura cinco minutos).
async function prepararTitular() {
    const base = new URL(process.env.CONTROL_DATABASE_URL).pathname.slice(1);
    if (!/^pos_f3_[a-f0-9]{20}_0$/.test(base) || !/^\d+$/.test(process.env.POS_E2E_BOUND_PORT)) {
        throw new Error('Se necesita el control temporal de Playwright.');
    }
    const datos = {
        usuario: 'titular-e2e', password: randomBytes(20).toString('hex'),
        invitacion: randomBytes(32).toString('hex')
    };
    // El verificador de la invitación incluye el entorno del servidor Next.
    const previo = process.env;
    process.env = { ...previo, NODE_ENV: 'development', PANEL_ORIGEN: panel };
    try {
        expect(await prepararAltaPrivada({ ...datos, origen: panel, base })).toBe(true);
    } finally {
        process.env = previo;
    }
    return datos;
}

async function credenciales(page, titular, alta = false) {
    // Al volver del panel puede seguir montado un formulario oculto.
    const vista = page.getByRole('main');
    await expect(vista.getByRole('heading', { name: 'Ingreso privado' })).toBeVisible();
    if (alta) await boton(page, 'Tengo una invitación').click();
    await vista.getByLabel('Usuario', { exact: true }).fill(titular.usuario);
    await page.keyboard.press('Tab');
    await expect(vista.getByLabel('Contraseña', { exact: true })).toBeFocused();
    await page.keyboard.insertText(titular.password);
    if (alta) await vista.getByLabel('Invitación privada').fill(titular.invitacion);
    await page.keyboard.press('Enter');
    await expect(vista.getByLabel('Código del autenticador')).toBeVisible();
}

// La acción puede seguir en curso cuando el navegador termina el clic o la pulsación.
// Esperar su respuesta antes de comprobar el estado que debe mostrar la vista.
async function esperarAccion(page, enviar) {
    const destino = page.url().split('#')[0];
    const [respuesta] = await Promise.all([
        page.waitForResponse(res => res.url() === destino && res.request().method() === 'POST'
            && Boolean(res.request().headers()['next-action'])),
        enviar()
    ]);
    expect(respuesta.ok()).toBe(true);
}

async function factor(page, titular) {
    // Usar intervalos reales distintos también después de inscribir o recuperar.
    const ahora = Date.now();
    if (titular.paso === Math.floor(ahora / 30000) || ahora % 30000 > 26000) {
        await esperar(30100 - ahora % 30000);
    }
    titular.paso = Math.floor(Date.now() / 30000);
    await page.getByLabel('Código del autenticador').fill(generateSync({ secret: titular.semilla }));
    await esperarAccion(page, () => page.keyboard.press('Enter'));
}

async function confirmarInscripcion(page, titular) {
    titular.semilla = await page.locator('main code').innerText();
    await factor(page, titular);
    const reservas = page.getByRole('list', { name: 'Reservas' }).getByRole('listitem');
    await expect(reservas).toHaveCount(8);
    titular.reserva = await reservas.first().innerText();
    await boton(page, 'Ya los guardé, volver al ingreso').click();
}

async function inscribirTitular(page) {
    const titular = await prepararTitular();
    await page.goto(panel);
    await credenciales(page, titular, true);
    await confirmarInscripcion(page, titular);
    return titular;
}

async function ingresarPlataforma(page, titular) {
    await credenciales(page, titular);
    await factor(page, titular);
    await expect(page.getByRole('navigation', { name: 'Panel central' })).toBeVisible();
}

async function prepararSesionSuscripciones(control, pruebas) {
    const { rows: [anterior] } = await control.query('SELECT id, permisos FROM plataforma_identidad WHERE titular');
    const actor = anterior?.id ?? randomUUID();
    const permisos = ['sesion', 'negocios.leer', 'suscripciones.leer', 'suscripciones.gestionar'];
    if (pruebas) permisos.push('planes.leer');
    const token = aleatorio();
    const previo = process.env;
    let huella;
    try {
        process.env = { ...previo, NODE_ENV: 'development', PANEL_ORIGEN: panel };
        huella = resumen(panel, 'sesion', token);
    } finally {
        process.env = previo;
    }
    await enTransaccionPostgres(control, async cliente => {
        if (anterior) {
            await cliente.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2',
                [[...new Set([...anterior.permisos, ...permisos])], actor]);
        } else {
            await cliente.query(`INSERT INTO plataforma_identidad
                (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
                VALUES ($1, $2, $3, 'activa', $4, $5, 1)`,
            [actor, pruebas ? 'pruebas' : 'suscripciones', aleatorio(), permisos, aleatorio()]);
        }
        await cliente.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
            VALUES ($1,$2,now() - interval '1 second',now() - interval '1 second')`, [huella, actor]);
    });
    return { anterior, actor, token, huella };
}

// El servidor Next y Playwright comparten el control. Cada recorrido usa dos
// negocios reservados y devuelve el titular y sus permisos al estado inicial.
async function conPanelSuscripciones(browser, { pruebas = false, negocios }, ejecutar) {
    const connectionString = process.env.CONTROL_DATABASE_URL;
    const base = new URL(connectionString).pathname.slice(1);
    expect(base).toMatch(/^pos_f3_[a-f0-9]{20}_0$/);
    expect(panel).toMatch(/^http:\/\/panel\.localhost:\d+$/);
    const control = new Pool({ connectionString, max: 1 });
    try {
        const { rows: [destino] } = await control.query('SELECT current_database() AS base');
        expect(destino.base).toBe(base);
        await ejecutarMigracionesPlataforma({ suscripciones: true, pruebas });
        const { rows: inventario } = await control.query('SELECT tenant_id, slug FROM control_tenants');
        const ids = negocios.map(slug => inventario.find(n => n.slug === slug).tenant_id);
        // Solo nombres internos, en orden de borrado por las claves foráneas.
        const tablas = pruebas
            ? ['plataforma_conversiones', 'plataforma_pruebas', 'plataforma_suscripciones', 'plataforma_asignaciones']
            : ['plataforma_suscripciones'];
        for (const tabla of tablas) {
            const previas = await control.query(`SELECT 1 FROM ${tabla} WHERE tenant_id = ANY($1::uuid[])`, [ids]);
            expect(previas.rowCount, tabla).toBe(0);
        }
        const { anterior, actor, token, huella } = await prepararSesionSuscripciones(control, pruebas);
        try {
            const central = await browser.newPage({ viewport: { width: 360, height: 760 } });
            try {
                await central.context().addCookies([{
                    name: opcionesCookie(panel, 'sesion').name, value: token, url: panel, httpOnly: true, sameSite: 'Strict'
                }]);
                await ejecutar({ control, central, inventario, ids });
            } finally {
                await central.close();
            }
        } finally {
            await enTransaccionPostgres(control, async cliente => {
                await cliente.query('DELETE FROM plataforma_sesiones WHERE actor = $1 AND resumen = $2', [actor, huella]);
                if (anterior) {
                    await cliente.query('UPDATE plataforma_identidad SET permisos = $1 WHERE id = $2', [anterior.permisos, actor]);
                } else {
                    await cliente.query('DELETE FROM plataforma_identidad WHERE id = $1', [actor]);
                }
                for (const tabla of tablas) {
                    await cliente.query(`ALTER TABLE ${tabla} DISABLE TRIGGER ${tabla}_inmutables`);
                    await cliente.query(`DELETE FROM ${tabla} WHERE tenant_id = ANY($1::uuid[])`, [ids]);
                    await cliente.query(`ALTER TABLE ${tabla} ENABLE TRIGGER ${tabla}_inmutables`);
                }
            });
        }
    } finally {
        await control.end();
    }
}

module.exports = { panel, conPanelSuscripciones, inscribirTitular, ingresarPlataforma, credenciales, confirmarInscripcion, esperarAccion };
