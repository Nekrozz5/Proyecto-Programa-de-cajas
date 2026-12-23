const { randomUUID } = require('node:crypto');
const { panel, conPanelSuscripciones } = require('./helpers/plataforma');
const { escenarios } = require('./helpers/datos-comerciales');
const { test, expect, iniciarAdmin } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'BW' });

const boton = (page, name) => page.getByRole('button', { name, exact: true });
const ruta = tenantId => `${panel}/plataforma?vista=prueba&id=${tenantId}`;
const suscripcion = tenantId => `${panel}/plataforma?vista=suscripciones&id=${tenantId}`;
const dia = fecha => fecha.split('-').reverse().join('/');
const avisoLocal = pagina => pagina.getByRole('region', { name: 'Vigencia de mi negocio' });
const mensajesIncompatibles = /condiciones anteriores|periodo de gracia|Sin fecha|se requiere reactivación/i;

async function sinDesborde(page) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function confirmarPorTeclado(page, revisar, confirmar) {
    await boton(page, revisar).press('Enter');
    await page.keyboard.press('Tab');
    await expect(boton(page, confirmar)).toBeFocused();
    await page.keyboard.press('Enter');
}

async function perderRespuesta(page, tipo) {
    await page.evaluate(tipo => {
        const enviar = window.fetch;
        window.fetch = async (url, opciones) => {
            const respuesta = await enviar(url, opciones);
            if (opciones?.method === 'POST' && String(opciones.body).includes('"' + tipo + '"')) {
                window.fetch = enviar;
                await respuesta.arrayBuffer();
                throw new TypeError('Respuesta interrumpida en el ensayo');
            }
            return respuesta;
        };
    }, tipo);
}

test('16.06 · prueba, aviso local, respuesta perdida, revisión obsoleta y conversión',
    async ({ browser, paginaAdmin, consultar }) => {
        test.setTimeout(150_000);
        const opciones = { pruebas: true, negocios: [escenarios.BW, escenarios.BX] };
        await conPanelSuscripciones(browser, opciones, async ({ control, central, inventario, ids: [tenantId] }) => {
            const productosAntes = await consultar('SELECT id, nombre, precio FROM productos ORDER BY id');
            const asignar = revision => control.query(`INSERT INTO plataforma_asignaciones
                (tenant_id, revision, codigo, version, operacion_id) VALUES ($1,$2,'premium',1,$3)`,
            [tenantId, revision, randomUUID()]);
            await asignar(1);
            await central.goto(panel + '/plataforma?vista=ficha&id=' + tenantId);
            await central.getByRole('link', { name: 'Periodos de prueba gratuitos' }).press('Enter');
            await expect(central.getByText('Sin prueba concedida.')).toBeVisible();
            let acciones = 0;
            let liberar;
            const espera = new Promise(resolve => { liberar = resolve; });
            const interceptar = async route => {
                if (route.request().headers()['next-action'] && ++acciones === 2) {
                    await espera;
                    return route.abort();
                }
                return route.continue();
            };
            await central.route('**/plataforma?*', interceptar);
            await central.reload();
            try {
                await expect(central.getByText('Cargando suscripciones…')).toBeVisible();
            } finally {
                liberar();
            }
            await boton(central, 'Reintentar consulta de suscripciones').press('Enter');
            await expect(central.getByText('Sin prueba concedida.')).toBeVisible();
            await central.unroute('**/plataforma?*', interceptar);

            await central.getByLabel('Duración en días').fill('1');
            await perderRespuesta(central, 'conceder_prueba');
            await confirmarPorTeclado(central, 'Revisar concesión', 'Conceder prueba');
            await expect(boton(central, 'Reintentar la misma decisión')).toBeVisible();
            await central.reload();
            await expect(central.getByText('Decisión recuperada del historial del negocio.')).toBeVisible();
            const { rows: [prueba] } = await control.query(`SELECT operacion_id,
                to_char(inicio,'YYYY-MM-DD') AS inicio, to_char(fin,'YYYY-MM-DD') AS fin
                FROM plataforma_pruebas WHERE tenant_id=$1`, [tenantId]);
            await expect(central.getByText('Días restantes · 1')).toBeVisible();
            await expect(central.getByText('Fecha final · ' + dia(prueba.fin) + ' a las 00:00 de La Paz')).toBeVisible();
            await expect(boton(central, 'Revisar concesión')).toHaveCount(0);
            await sinDesborde(central);

            const ficha = central.getByRole('main');
            await central.goto(suscripcion(tenantId));
            await expect(ficha.getByRole('heading', { name: 'Vigencia comercial · En prueba' })).toBeVisible();
            await expect(ficha).toContainText('finaliza el ' + dia(prueba.fin) + ' a las 00:00 de La Paz, sin gracia');
            await expect(ficha).toContainText('Días restantes · 1');
            await expect(ficha).not.toContainText(mensajesIncompatibles);
            await expect(ficha.getByRole('heading', { name: 'Registrar cambio' })).toHaveCount(0);
            await sinDesborde(central);

            await paginaAdmin.setViewportSize({ width: 360, height: 760 });
            await iniciarAdmin(paginaAdmin, 'propietario', '/admin/resumen');
            const local = avisoLocal(paginaAdmin);
            await expect(local).toContainText('Mi suscripción · En prueba');
            await expect(local).toContainText(dia(prueba.fin) + ' a las 00:00 de La Paz, sin gracia');
            await expect(local).toContainText('Días restantes · 1');
            await expect(local).toContainText('Nuevos turnos · Permitidos según tu rol');
            await expect(local).toContainText('Comparación · Con filtros');
            await expect(local).not.toContainText(mensajesIncompatibles);
            await expect(paginaAdmin.getByRole('button', { name: /conceder prueba|convertir a plan/i })).toHaveCount(0);
            await paginaAdmin.reload();
            await expect(local).toContainText('Días restantes · 1');
            await sinDesborde(paginaAdmin);

            await central.goto(panel + '/plataforma?vista=resumen');
            const comercial = central.getByRole('region', { name: 'Vigencia comercial' });
            const total = titulo => comercial.getByText(titulo, { exact: true }).locator('..').locator('dd');
            await expect(total('En prueba')).toHaveText('1');
            await expect(comercial.getByRole('list', { name: 'Negocios en prueba' })).toContainText(escenarios.BW);
            const vigentes = Number(await total('Activos comerciales').textContent());
            await expect(comercial.getByText(dia(prueba.fin) + ' · ' + escenarios.BW)).toBeVisible();
            await comercial.locator('summary').press('Enter');
            const filas = comercial.getByRole('list', { name: 'Listado comercial' }).getByRole('listitem');
            await expect(filas).toHaveCount(inventario.length);
            expect((await filas.getByRole('link').allTextContents()).sort()).toEqual(inventario.map(n => n.slug).sort());
            const fila = filas.filter({ hasText: escenarios.BW });
            await expect(fila).toContainText('En prueba');
            await fila.getByRole('link').press('Enter');
            await boton(central, 'Revisar conversión').press('Enter');
            await asignar(2);
            await boton(central, 'Confirmar conversión').press('Enter');
            await expect(ficha.getByRole('alert')).toContainText('Cambio incompatible');
            await expect(central.getByText(/Asignación actual · Revisión 2/)).toBeVisible();
            await perderRespuesta(central, 'convertir_prueba');
            await confirmarPorTeclado(central, 'Revisar conversión', 'Confirmar conversión');
            await boton(central, 'Reintentar la misma decisión').press('Enter');
            await expect(central.getByText('Prueba gratuita · Convertida')).toBeVisible();
            await expect(central.getByText(/Conversión registrada/)).toContainText('Revisión de asignación 2');
            await expect(central.getByText('#1 · Alta', { exact: false })).toBeVisible();
            const { rows: [historial] } = await control.query(`SELECT
                (SELECT count(*)::int FROM plataforma_pruebas WHERE tenant_id=$1) AS pruebas,
                (SELECT count(*)::int FROM plataforma_conversiones WHERE tenant_id=$1) AS conversiones,
                count(*)::int AS altas, to_char(max(vence_el), 'YYYY-MM-DD') AS vence
                FROM plataforma_suscripciones WHERE tenant_id=$1`, [tenantId]);
            expect(historial).toMatchObject({ pruebas: 1, conversiones: 1, altas: 1 });
            expect(await consultar('SELECT id, nombre, precio FROM productos ORDER BY id')).toEqual(productosAntes);
            await expect(ficha.getByRole('heading', { name: 'Vigencia comercial · Vigente' })).toBeVisible();
            await expect(ficha).toContainText('Historial de la prueba gratuita');
            await central.getByRole('link', { name: 'Suscripciones y vencimientos', exact: true }).press('Enter');
            await expect(ficha.getByRole('heading', { name: 'Vigencia comercial · Vigente' })).toBeVisible();
            await expect(ficha).toContainText('Vencimiento el ' + dia(historial.vence));
            await expect(ficha).not.toContainText(/días restantes|sin gracia|prueba terminó/i);
            await boton(local, 'Actualizar vigencia').press('Enter');
            await expect(local).toContainText('Mi suscripción · Vigente');
            await expect(local).toContainText('Vencimiento el ' + dia(historial.vence));
            await expect(local).not.toContainText(/días restantes|sin gracia|bloqueados/i);
            await central.goto(panel + '/plataforma?vista=resumen');
            await expect(total('En prueba')).toHaveText('0');
            await expect(comercial.getByText('Sin negocios en prueba.')).toBeVisible();
            await expect(total('Activos comerciales')).toHaveText(String(vigentes + 1));
        });
    });

test.describe('PLAN-003 · tras el corte', () => {
    test.use({ escenario: 'BX' });

    test('la prueba vencida da paso al alta ordinaria y conserva el turno',
        async ({ browser, paginaAdmin, turno, consultar }) => {
            test.setTimeout(150_000);
            const opciones = { pruebas: true, negocios: [escenarios.BW, escenarios.BX] };
            await conPanelSuscripciones(browser, opciones, async ({ control, central, ids: [otro, vencida] }) => {
                // El turno ya está abierto. El corte exacto se comprueba con reloj fijo en las pruebas de Node.
                await control.query(`INSERT INTO plataforma_pruebas (tenant_id, operacion_id, inicio, fin, duracion_dias)
                    VALUES ($1,$2,'2026-12-01','2026-12-02',1)`, [vencida, randomUUID()]);
                await central.goto(suscripcion(otro));
                await expect(central.getByRole('heading', { name: 'Vigencia comercial · Sin registro' })).toBeVisible();
                const destino = suscripcion(vencida);
                let acciones = 0;
                const interrumpirConsulta = route => route.request().headers()['next-action'] && ++acciones === 2
                    ? route.abort() : route.continue();
                await central.route(destino, interrumpirConsulta);
                await central.goto(destino);
                const ficha = central.getByRole('main');
                await expect(boton(ficha, 'Reintentar consulta de suscripciones')).toBeVisible();
                await expect(ficha).not.toContainText(/Vigencia comercial · Sin registro|e2e-prueba/);
                await central.unroute(destino, interrumpirConsulta);
                await boton(ficha, 'Reintentar consulta de suscripciones').press('Enter');
                await expect(ficha.getByRole('heading', { name: 'Vigencia comercial · Vencida' })).toBeVisible();
                await expect(ficha).toContainText('terminó el 02/12/2026 a las 00:00 de La Paz, sin gracia');
                await expect(ficha).toContainText('Días restantes · 0');
                await expect(ficha).toContainText('Si procede, registra un alta ordinaria.');
                await expect(ficha).not.toContainText(mensajesIncompatibles);
                await expect(ficha).not.toContainText(escenarios.BW);

                await paginaAdmin.setViewportSize({ width: 360, height: 760 });
                await iniciarAdmin(paginaAdmin, 'admin', '/admin/resumen');
                const local = avisoLocal(paginaAdmin);
                await expect(local).toContainText('Mi suscripción · Vencida');
                await expect(local).toContainText('terminó el 02/12/2026 a las 00:00 de La Paz, sin gracia');
                await expect(local).toContainText('Días restantes · 0');
                await expect(local).toContainText('El propietario del negocio puede solicitar el alta de un plan a AdmiCash.');
                await expect(local).toContainText('Nuevos turnos · Bloqueados');
                await expect(local).toContainText('Comparación · Sin acceso');
                await expect(local).toContainText('puedes cobrar y conciliar los turnos abiertos');
                await expect(local).not.toContainText(mensajesIncompatibles);
                await sinDesborde(paginaAdmin);
                const interceptar = route => route.request().headers()['next-action'] ? route.abort() : route.continue();
                await paginaAdmin.route('**/admin/resumen', interceptar);
                await boton(local, 'Actualizar vigencia').press('Enter');
                await expect(local.getByRole('alert')).toHaveText('No se pudo consultar la vigencia.');
                await expect(local).not.toContainText('02/12/2026');
                await paginaAdmin.unroute('**/admin/resumen', interceptar);
                await boton(local, 'Reintentar consulta de vigencia').press('Enter');
                await expect(local).toContainText('Días restantes · 0');
                expect(await consultar('SELECT id, estado FROM cajas')).toEqual([{ id: turno.id, estado: 'abierta' }]);

                await central.goto(ruta(vencida));
                await expect(central.getByText('Prueba gratuita · Vencida')).toBeVisible();
                await expect(central.getByText('Días restantes · 0')).toBeVisible();
                await expect(boton(central, 'Revisar concesión')).toHaveCount(0);
                await expect(boton(central, 'Revisar conversión')).toHaveCount(0);
                await expect(central.getByText('La prueba terminó sin gracia. Si procede, registra un alta ordinaria.')).toBeVisible();
                await central.getByRole('link', { name: 'Suscripciones y vencimientos', exact: true }).press('Enter');
                await central.getByLabel('Operación').selectOption('alta');
                await confirmarPorTeclado(central, 'Revisar cambio', 'Confirmar cambio');
                await expect(ficha.getByRole('heading', { name: 'Vigencia comercial · Vigente' })).toBeVisible();
                const { rows: [alta] } = await control.query(`SELECT to_char(vence_el, 'YYYY-MM-DD') AS vence
                    FROM plataforma_suscripciones WHERE tenant_id=$1`, [vencida]);
                await expect(ficha).toContainText('Vencimiento el ' + dia(alta.vence));
                await expect(ficha).not.toContainText(/prueba terminó|alta ordinaria|días restantes/i);
                await paginaAdmin.reload();
                await expect(local).toContainText('Mi suscripción · Vigente');
                await expect(local).toContainText('Vencimiento el ' + dia(alta.vence));
                await expect(local).toContainText('Nuevos turnos · Permitidos según tu rol');
                await expect(local).not.toContainText(/prueba terminó|solicitar el alta|días restantes|sin acceso/i);
                await central.goto(ruta(vencida));
                await expect(ficha.getByRole('heading', { name: 'Vigencia comercial · Vigente' })).toBeVisible();
                await expect(ficha).toContainText('Historial de la prueba gratuita');
                await expect(ficha).not.toContainText(/prueba terminó|alta ordinaria/i);
                await sinDesborde(central);
            });
        });
});
