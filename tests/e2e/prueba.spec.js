const { randomUUID } = require('node:crypto');
const { panel, conPanelSuscripciones } = require('./helpers/plataforma');
const { escenarios } = require('./helpers/datos-comerciales');
const { test, expect, iniciarAdmin } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'BW' });

const boton = (page, name) => page.getByRole('button', { name, exact: true });
const ruta = tenantId => `${panel}/plataforma?vista=prueba&id=${tenantId}`;
const dia = fecha => fecha.split('-').reverse().join('/');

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
        await conPanelSuscripciones(browser, opciones, async ({ control, central, ids: [tenantId, vencida] }) => {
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

            await paginaAdmin.setViewportSize({ width: 360, height: 760 });
            await iniciarAdmin(paginaAdmin, 'propietario', '/admin/resumen');
            const local = paginaAdmin.getByRole('region', { name: 'Prueba gratuita de mi negocio' });
            await expect(local).toContainText('Prueba gratuita · En prueba');
            await expect(local).toContainText(dia(prueba.fin) + ' a las 00:00 de La Paz');
            await expect(local).toContainText('Días restantes · 1');
            await expect(local).toContainText('Si vence sin contratar');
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
            const fila = comercial.getByRole('list', { name: 'Listado comercial' }).getByRole('listitem').filter({ hasText: escenarios.BW });
            await expect(fila).toContainText('En prueba');
            await fila.getByRole('link').press('Enter');
            await boton(central, 'Revisar conversión').press('Enter');
            await asignar(2);
            await boton(central, 'Confirmar conversión').press('Enter');
            await expect(central.locator('main').getByRole('alert')).toContainText('Cambio incompatible');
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
                (SELECT count(*)::int FROM plataforma_suscripciones WHERE tenant_id=$1) AS altas`, [tenantId]);
            expect(historial).toEqual({ pruebas: 1, conversiones: 1, altas: 1 });
            expect(await consultar('SELECT id, nombre, precio FROM productos ORDER BY id')).toEqual(productosAntes);
            await boton(local, 'Actualizar prueba gratuita').press('Enter');
            await expect(local).toContainText('Prueba gratuita · Convertida');
            await central.goto(panel + '/plataforma?vista=resumen');
            await expect(total('En prueba')).toHaveText('0');
            await expect(comercial.getByText('Sin negocios en prueba.')).toBeVisible();
            await expect(total('Activos comerciales')).toHaveText(String(vigentes + 1));

            // Un corte ya pasado en un segundo negocio: los instantes exactos
            // y la expiración tardía del convertido se prueban con reloj fijo en PostgreSQL.
            await control.query(`INSERT INTO plataforma_pruebas (tenant_id, operacion_id, inicio, fin, duracion_dias)
                VALUES ($1,$2,'2024-02-28','2024-03-01',2)`, [vencida, randomUUID()]);
            await central.goto(ruta(vencida));
            await expect(central.getByText('Prueba gratuita · Vencida')).toBeVisible();
            await expect(central.getByText('Días restantes · 0')).toBeVisible();
            await expect(boton(central, 'Revisar concesión')).toHaveCount(0);
            await expect(boton(central, 'Revisar conversión')).toHaveCount(0);
            await expect(central.getByText('La prueba terminó. Si procede, registra un alta ordinaria.')).toBeVisible();
            await sinDesborde(central);
        });
    });
