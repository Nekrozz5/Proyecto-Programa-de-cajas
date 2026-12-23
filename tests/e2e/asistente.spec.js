const { test, expect } = require('@playwright/test');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { instalarInvitacionesEnPool } = require('../../database/migraciones-tenant');
const { enTransaccionPostgres } = require('../../database/postgres');
const { gestionar } = require('../../server/repositories/invitaciones.repo');
const { crearCsrf, opcionesCookie } = require('../../server/lib/sesion-plataforma');
const { apiNavegador, abrirTurnoEnPos, conBaseComercial, estacion, iniciarAdmin, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { conPanelSuscripciones, esperarAccion, panel } = require('./helpers/plataforma');

const slug = escenarios.CA;
const correo = 'primer-propietario@example.test';
const origen = panel.replace('panel.', slug + '.');
const activar = origen + '/activar';
const recuperar = origen + '/admin/configuracion?incorporacion=1';
const boton = (page, name) => page.getByRole('button', { name, exact: true });
const titulo = (page, name) => page.getByRole('heading', { name, exact: true });
const alerta = (page, hasText) => page.getByRole('alert').filter({ hasText });

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

// Esta base ya está en el mapa del servidor E2E. Se prepara el estado de
// entrega de 17.02 y se emite la invitación por la entrada normal de 17.03.
async function prepararIncorporacion(local, control, tenantId, central, operacionId) {
    await ejecutarMigracionesPlataforma({ altas: true });
    await instalarInvitacionesEnPool(local);
    const { rows: [{ base }] } = await local.query('SELECT current_database() AS base');
    await prepararEnBaseComercial(local, async cliente => {
        await cliente.query("DELETE FROM usuarios WHERE tenant_id = $1 AND rol IN ('admin','user')", [tenantId]);
        expect((await cliente.query(`UPDATE usuarios SET rol = 'developer', pin_o_password = $2
            WHERE tenant_id = $1 AND rol = 'propietario'`, [tenantId, randomBytes(32).toString('hex')])).rowCount).toBe(1);
        await cliente.query('DELETE FROM cajas_fisicas WHERE nombre = $1', [estacion]);
        await cliente.query(`UPDATE configuracion_negocio SET configurado = 0, nombre_negocio = 'Mi Negocio',
            modalidad_nombre = 'Venta Directa No Perecedera', iva_porcentaje = 11, color_primario = '#112233'
            WHERE id = 1`);
    });
    await enTransaccionPostgres(control, async cliente => {
        const { rows: [{ id }] } = await cliente.query(`UPDATE plataforma_identidad SET permisos = ARRAY(
            SELECT DISTINCT unnest(permisos || ARRAY['negocios.crear','planes.asignar','planes.leer'])
        ) WHERE titular RETURNING id`);
        expect((await cliente.query(`UPDATE control_tenants SET estado = 'suspendido', plan = 'basico', schema_version = 28,
            database_name = 'negocio_' || replace(slug, '-', '_') WHERE tenant_id = $1 AND database_name = $2`,
        [tenantId, base])).rowCount).toBe(1);
        await cliente.query(`INSERT INTO plataforma_altas (operacion_id, tenant_id, actor, nombre, slug, codigo,
            version, usuarios, terminales, etapa, base_fisica, secreto_id)
            VALUES ($1,$2,$3,'Local de ensayo',$4,'basico',1,3,1,'incorporacion',$5,$6)`,
        [operacionId, tenantId, id, slug, base, randomUUID()]);
        await cliente.query(`INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
            VALUES ($1, 1, 'basico', 1, $2)`, [tenantId, operacionId]);
    });

    const nombre = opcionesCookie(panel, 'sesion').name;
    const { value: token } = (await central.context().cookies(panel)).find(c => c.name === nombre);
    const previo = process.env;
    let entrega;
    try {
        process.env = { ...previo, PANEL_ORIGEN: panel, PANEL_HABILITADO: 'true', PORT: new URL(panel).port, TRUST_PROXY: 'false' };
        const solicitud = { method: 'POST', headers: new Headers({ host: new URL(panel).host, origin: panel,
            cookie: `${nombre}=${token}` }) };
        const csrf = crearCsrf(panel, 'sesion', token);
        const resultado = await gestionar(solicitud, 'emitir', { operacionId, destinatario: correo, csrf },
            async (_base, mensaje) => { entrega = mensaje; });
        expect(resultado.status).toBe(200);
    } finally {
        process.env = previo;
    }
    expect(entrega.enlace).toBe(activar);
    return entrega.codigo;
}

async function perderRespuesta(page, url, verificar) {
    await page.route(url, async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        const headers = await route.request().allHeaders();
        const local = new URL(route.request().url());
        headers.host = local.host;
        local.hostname = '127.0.0.1';
        try {
            const respuesta = await route.fetch({ url: local.href, headers, maxRedirects: 0 });
            expect(respuesta.status()).toBe(200);
            await verificar();
        } finally {
            await route.abort();
        }
    }, { times: 1 });
}

test('17.05 · reanuda desde otro navegador y recupera la activación sin duplicar recursos', async ({ browser }) => {
    test.setTimeout(150_000);
    const clave = 'Ensayo8-' + randomBytes(16).toString('hex');
    const pin = String(randomInt(100000, 1000000));
    const operacionId = randomUUID();
    await conPanelSuscripciones(browser, { negocios: [] }, async ({ control, inventario, central }) => {
        const { tenant_id: tenantId } = inventario.find(n => n.slug === slug);
        await conBaseComercial('CA', async local => {
            const campoFinal = async () => (await local.query(`SELECT despues->>'operacionId' AS id
                FROM eventos_auditoria WHERE entidad = 'configuracion_inicial' AND evento = 'finalizar'`)).rows;
            const vista = { viewport: { width: 360, height: 760 } };
            const paginas = [];
            async function navegador() {
                const page = await browser.newPage(vista);
                paginas.push(page);
                return page;
            }
            try {
                const codigo = await prepararIncorporacion(local, control, tenantId, central, operacionId);
                const primero = await navegador();
                await primero.goto(activar);
                const canje = primero.getByRole('main').locator('form:visible');
                const invitado = canje.getByLabel('Correo invitado', { exact: true });
                await expect(invitado).toHaveCount(1);
                await invitado.fill(correo);
                await canje.getByLabel('Código privado').fill(codigo);
                await canje.getByLabel('Nueva contraseña').fill(clave);
                await canje.getByLabel('Repite la contraseña').fill(clave);
                await canje.getByLabel('Confirmo que quiero crear la cuenta de propietario').check();
                await boton(canje, 'Confirmar canje').press('Enter');
                await expect(titulo(primero, 'Identidad del negocio')).toBeVisible();
                expect((await primero.context().cookies(activar)).map(({ name, path, httpOnly }) => ({ name, path, httpOnly })))
                    .toEqual([{ name: 'admicash_incorporacion', path: '/activar', httpOnly: true }]);
                expect((await apiNavegador(primero, '/api/caja')).status).toBe(404);
                await primero.getByLabel('Nombre del negocio').fill('Tienda del ensayo');
                await primero.keyboard.press('Tab');
                await expect(boton(primero, 'Guardar nombre')).toBeFocused();
                await primero.keyboard.press('Enter');
                await expect(titulo(primero, 'Configuración operativa')).toBeVisible();
                await primero.close();

                const terminal = await navegador();
                await terminal.goto(activar);
                const acceso = terminal.getByRole('main').locator('form:visible');
                await acceso.getByLabel('Correo de la cuenta').fill(correo);
                await acceso.getByLabel('Contraseña', { exact: true }).fill(clave);
                await boton(acceso, 'Entrar a la configuración').click();
                await expect(titulo(terminal, 'Configuración operativa')).toBeVisible();
                await terminal.route(activar, async route => {
                    await expect(terminal.getByText('Consultando progreso…', { exact: true })).toBeVisible();
                    await route.abort();
                }, { times: 1 });
                await boton(terminal, 'Actualizar progreso').press('Enter');
                await expect(alerta(terminal, 'No se pudo consultar el progreso')).toBeVisible();
                await boton(terminal, 'Reintentar consulta').press('Enter');
                await expect(alerta(terminal, 'No se pudo consultar el progreso')).toHaveCount(0);
                await terminal.getByLabel('Modalidad de trabajo').selectOption('perecedero');
                await terminal.getByLabel('Habilitar envíos').check();
                await boton(terminal, 'Guardar modalidad').click();
                await expect(terminal.getByText('Todavía no hay una estación de caja activa.')).toBeVisible();
                await terminal.getByLabel('Nombre de la estación').fill('Caja inicial');
                await boton(terminal, 'Crear estación').click();
                await terminal.getByLabel('Nombre de usuario').fill('Cajero inicial');
                await terminal.getByLabel('PIN de cajero').fill('abcd');
                await boton(terminal, 'Crear usuario').click();
                await expect(alerta(terminal, 'La credencial no cumple la política del rol')).toBeVisible();
                await terminal.getByLabel('PIN de cajero').fill(pin);
                await boton(terminal, 'Crear usuario').click();
                await expect(titulo(terminal, 'Terminal POS')).toBeVisible();
                await expect(boton(terminal, 'Continuar sin terminal')).toHaveCount(0);
                await terminal.getByLabel('Nombre de la terminal').fill('Terminal inicial');
                await perderRespuesta(terminal, activar, async () => {
                    expect((await local.query("SELECT FROM dispositivos_pos WHERE estado = 'activo'")).rowCount).toBe(1);
                });
                await boton(terminal, 'Vincular este navegador').click();
                await expect(titulo(terminal, 'Catálogo de muestra')).toBeVisible();
                await expect(boton(terminal, 'Cargar artículo de ejemplo')).toHaveCount(0);
                await boton(terminal, 'Continuar sin muestra').click();
                await expect(titulo(terminal, 'Activación')).toBeVisible();
                await expect(terminal.getByRole('link', { name: 'Ir al punto de venta' })).toHaveCount(0);
                expect(await terminal.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

                await control.query("ALTER TABLE plataforma_eventos ADD CONSTRAINT ensayo_1705 CHECK (operacion <> 'altas.vigencia')");
                try {
                    await boton(terminal, 'Completar configuración').click();
                    await expect(titulo(terminal, 'Confirmación pendiente')).toBeVisible();
                    await expect(terminal.getByRole('progressbar')).toHaveAttribute('value', '6');
                    expect(await campoFinal()).toHaveLength(1);
                    expect((await apiNavegador(terminal, '/api/caja')).status).toBe(404);
                } finally {
                    await control.query('ALTER TABLE plataforma_eventos DROP CONSTRAINT ensayo_1705');
                }
                const reciboOriginal = await campoFinal();
                await local.query('ALTER TABLE configuracion_negocio ADD CONSTRAINT ensayo_1705 CHECK (configurado = 0)');
                const propietario = await navegador();
                try {
                    await boton(terminal, 'Reintentar activación').press('Enter');
                    await expect.poll(async () => (await control.query('SELECT estado FROM control_tenants WHERE tenant_id = $1',
                        [tenantId])).rows[0].estado).toBe('activo');
                    await expect(alerta(terminal, 'La activación está pendiente')).toBeVisible();
                    expect((await propietario.goto(activar)).status()).toBe(404);
                    await propietario.goto(recuperar);
                    await propietario.getByPlaceholder('Nombre de usuario').fill(correo);
                    await propietario.getByPlaceholder('Ingresa tu PIN o contraseña').fill(clave);
                    await esperarAccion(propietario, () => boton(propietario, 'Entrar al Panel Admin').click());
                    await expect(titulo(propietario, 'Confirmación pendiente')).toBeVisible();
                    await expect(propietario.getByRole('link', { name: 'Ir al punto de venta' })).toHaveCount(0);
                } finally {
                    await local.query('ALTER TABLE configuracion_negocio DROP CONSTRAINT ensayo_1705');
                }
                await perderRespuesta(propietario, recuperar, async () => {
                    expect((await local.query('SELECT configurado FROM configuracion_negocio WHERE id = 1')).rows)
                        .toEqual([{ configurado: 1 }]);
                });
                await boton(propietario, 'Reintentar activación').click();
                await expect(titulo(propietario, 'Configuración completada')).toBeVisible();
                await expect(propietario.getByRole('progressbar')).toHaveAttribute('value', '7');
                await expect(propietario.getByRole('link', { name: 'Ir al punto de venta' })).toHaveAttribute('href', '/caja/pos');
                expect(await campoFinal()).toEqual(reciboOriginal);
                expect((await local.query(`SELECT configurado, iva_porcentaje::int, color_primario,
                    (SELECT count(*)::int FROM cajas_fisicas) AS estaciones,
                    (SELECT count(*)::int FROM usuarios WHERE rol <> 'developer') AS usuarios,
                    (SELECT count(*)::int FROM dispositivos_pos) AS terminales,
                    (SELECT count(*)::int FROM productos) AS productos FROM configuracion_negocio`)).rows)
                    .toEqual([{ configurado: 1, iva_porcentaje: 11, color_primario: '#112233', estaciones: 1, usuarios: 2, terminales: 1, productos: 3 }]);
                expect((await control.query('SELECT operacion_id FROM plataforma_suscripciones WHERE tenant_id = $1', [tenantId])).rows)
                    .toEqual([{ operacion_id: operacionId }]);

                await terminal.goto(origen + '/caja/pos');
                await terminal.getByLabel('Selecciona tu Usuario').selectOption({ label: 'Cajero inicial' });
                await terminal.getByLabel('PIN / Contraseña').fill(pin);
                await boton(terminal, 'Ingresar a Caja').click();
                await expect(terminal.getByText('Estado: Sin Turno Abierto', { exact: true })).toBeVisible();
                await abrirTurnoEnPos(terminal, '20');

                const operativo = await navegador();
                const cafeteria = panel.replace('panel.', 'cafeteria.');
                await iniciarAdmin(operativo, 'propietario', cafeteria + '/admin/configuracion');
                await operativo.goto(cafeteria + '/admin/configuracion?incorporacion=1');
                await expect(operativo.getByRole('status').filter({ hasText: 'no tiene una configuración inicial' })).toBeVisible();
                // El enlace recarga el panel. La sesión y el resumen se consultan antes de mostrar las pestañas.
                const [caja, reportes] = await Promise.all([
                    operativo.waitForResponse(cafeteria + '/api/caja'),
                    operativo.waitForResponse(cafeteria + '/api/reportes'),
                    operativo.getByRole('link', { name: 'Volver a configuración del negocio' }).click(),
                ]);
                expect(caja.status()).toBe(200);
                expect(reportes.status()).toBe(200);
                await expect(operativo.getByRole('tab', { name: 'Modalidad y Régimen Fiscal' })).toBeVisible();
            } finally {
                await Promise.all(paginas.map(p => p.close()));
                await control.query('DELETE FROM plataforma_altas WHERE tenant_id = $1 AND operacion_id = $2', [tenantId, operacionId]);
            }
        }, { soloLectura: false });
    });
});
