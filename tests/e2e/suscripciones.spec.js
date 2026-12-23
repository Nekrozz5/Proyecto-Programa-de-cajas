const { randomUUID } = require('node:crypto');
const { panel, conPanelSuscripciones } = require('./helpers/plataforma');
const { escenarios } = require('./helpers/datos-comerciales');
const {
    test, expect, iniciarAdmin, elegirProducto, abrirCobro, confirmarVenta, productos, cerrarTurno, consultarArqueo, consultarPagos
} = require('./helpers/ciclo-comercial');

test.use({ escenario: 'BU' });

const boton = (page, name) => page.getByRole('button', { name, exact: true });
async function cambio(page, tipo, fecha) {
    await page.getByLabel('Operación').selectOption(tipo);
    if (fecha) await page.getByLabel('Fecha efectiva').fill(fecha);
    await boton(page, 'Revisar cambio').press('Enter');
    await page.keyboard.press('Tab');
    await expect(boton(page, 'Confirmar cambio')).toBeFocused();
    await page.keyboard.press('Enter');
}

async function sinDesborde(page) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('16.04 · vigencia, rechazo, programación y un solo cobro en línea tras vencer con turno abierto',
    async ({ page, browser, turno, consultar, paginaAdmin }) => {
        test.setTimeout(150_000);
        const opciones = { negocios: [escenarios.BU, escenarios.BV] };
        await conPanelSuscripciones(browser, opciones, async ({ control, central, inventario, ids: [uno, otro] }) => {
            await central.goto(panel + '/plataforma?vista=ficha&id=' + otro);
            const entrada = central.getByRole('link', { name: 'Suscripciones y vencimientos' });
            await entrada.press('Enter');
            await expect(central.getByText('Sin cambios registrados.')).toBeVisible();

            // Retener la segunda acción (vigencia) tras obtener la ficha de negocio.
            let acciones = 0;
            let liberar;
            const espera = new Promise(resolve => { liberar = resolve; });
            await central.route('**/plataforma?*', async route => {
                if (route.request().headers()['next-action'] && ++acciones === 2) {
                    await espera;
                    return route.abort();
                }
                return route.continue();
            });
            await central.reload();
            try {
                await expect(central.getByText('Cargando suscripciones…')).toBeVisible();
            } finally {
                liberar();
            }
            await boton(central, 'Reintentar consulta de suscripciones').press('Enter');
            await expect(central.getByText('Sin cambios registrados.')).toBeVisible();
            await cambio(central, 'alta');
            await expect(central.getByText('#1 · Alta', { exact: false })).toBeVisible();
            // El servidor confirma la renovación, pero se pierde la primera respuesta.
            await central.evaluate(() => {
                const enviar = window.fetch;
                window.fetch = async (url, opciones) => {
                    const respuesta = await enviar(url, opciones);
                    if (opciones?.method === 'POST' && String(opciones.body).includes('"renovar"')) {
                        window.fetch = enviar;
                        await respuesta.arrayBuffer();
                        throw new TypeError('Respuesta interrumpida en el ensayo');
                    }
                    return respuesta;
                };
            });
            await cambio(central, 'renovar');
            await boton(central, 'Reintentar el mismo cambio').press('Enter');
            await expect(central.getByText('#2 · Renovación', { exact: false })).toBeVisible();
            const { rows: [reintento] } = await control.query(`
                SELECT count(*)::int AS intentos, count(DISTINCT correlacion)::int AS operaciones
                FROM plataforma_eventos WHERE destino = $1 AND operacion = 'suscripciones.gestionar'
                    AND resultado = 'aceptado'`, [otro]);
            expect(reintento).toEqual({ intentos: 3, operaciones: 2 });
            const { rows: [calendario] } = await control.query(`
                SELECT to_char((now() AT TIME ZONE 'America/La_Paz')::date + 1,'YYYY-MM-DD') AS manana`);
            await cambio(central, 'cancelar', calendario.manana);
            await expect(central.getByText(/Cambio programado · Cancelación/)).toBeVisible();
            await cambio(central, 'renovar', calendario.manana);
            await expect(central.locator('main').getByRole('alert')).toContainText('Cambio incompatible');
            await cambio(central, 'reactivar', calendario.manana);
            await expect(central.getByText(/Cambio programado · Reactivación/)).toBeVisible();
            await expect(central.getByText(/#4 · Reactivación/)).toBeVisible();
            await expect(central.getByText(/Sustituida para esa fecha/)).toBeVisible();
            await sinDesborde(central);

            await paginaAdmin.setViewportSize({ width: 360, height: 760 });
            await iniciarAdmin(paginaAdmin, 'admin', '/admin/resumen');
            const local = paginaAdmin.getByRole('region', { name: 'Vigencia de mi negocio' });
            await expect(local).toContainText('Sin registro');
            await elegirProducto(page, productos.efectivo);
            const cobro = await abrirCobro(page, 25);
            await page.context().setOffline(true);
            await expect(page.getByRole('dialog', { name: 'Sin conexión' })).toBeVisible();
            expect(await consultar('SELECT id FROM movimientos')).toEqual([]);

            // Incorporar el periodo ya agotado con el turno abierto.
            // Los minutos exactos de ambos cortes se recorren con reloj fijo en PostgreSQL.
            await control.query(`INSERT INTO plataforma_suscripciones
                (tenant_id, revision, tipo, operacion_id, efectiva_desde, vence_el, dia_ancla)
                VALUES ($1,1,'alta',$2,'2024-01-31','2024-02-29',31)`, [uno, randomUUID()]);
            await boton(local, 'Actualizar vigencia').press('Enter');
            await expect(local).toContainText('Mi suscripción · Vencida');
            await expect(local).toContainText('El periodo de gracia terminó el 03/03/2024.');
            await expect(local).toContainText('Nuevos turnos · Bloqueados');
            await expect(local).toContainText('Comparación · Sin acceso');
            await expect(local).toContainText('Con conexión, puedes cobrar y conciliar los turnos abiertos');
            await expect(local).not.toContainText(/sincronizar|prueba gratuita|sin gracia|sin fecha/i);
            await expect(local).not.toContainText(escenarios.BV);
            await sinDesborde(paginaAdmin);
            await central.goto(panel + '/plataforma?vista=resumen');
            const comercial = central.getByRole('region', { name: 'Vigencia comercial' });
            await expect(comercial.getByText('Activos comerciales').locator('..').locator('dd')).toHaveText('1');
            await expect(comercial.getByText('Vencidos').locator('..').locator('dd')).toHaveText('1');
            await expect(comercial).toContainText('Próximos vencimientos (1)');
            await comercial.locator('summary').press('Enter');
            const filas = comercial.getByRole('list', { name: 'Listado comercial' }).getByRole('listitem');
            await expect(filas).toHaveCount(inventario.length);
            expect((await filas.getByRole('link').allTextContents()).sort()).toEqual(inventario.map(n => n.slug).sort());
            await expect(filas.filter({ hasText: 'Sin registro' })).toHaveCount(inventario.length - 2);
            await expect(filas.filter({ hasText: 'Vencida' })).toContainText(escenarios.BU);
            await expect(filas.filter({ hasText: 'Vigente' })).toContainText(escenarios.BV);
            await sinDesborde(central);

            await page.context().setOffline(false);
            await expect(page.getByRole('dialog', { name: 'Sin conexión' })).toHaveCount(0);
            expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
            const movimientoId = await confirmarVenta(page, cobro, 'efectivo', 25);
            expect(await consultar('SELECT id, origen_offline FROM movimientos')).toEqual([{ id: movimientoId, origen_offline: false }]);
            expect(await consultarPagos(consultar, movimientoId)).toEqual([{ metodo_pago: 'efectivo', monto: '25.00' }]);
            await cerrarTurno(page, turno, 125, 0);
            expect(await consultarArqueo(consultar, turno)).toMatchObject({
                estado: 'cerrada', efectivo_esperado: '125.00', diferencia_efectivo: '0.00'
            });
        });
    });

test('PLAN-002 · la gracia de pago se distingue de una prueba vencida en ambas vistas',
    async ({ browser, paginaAdmin }) => {
        test.setTimeout(90_000);
        const opciones = { negocios: [escenarios.BU, escenarios.BV] };
        await conPanelSuscripciones(browser, opciones, async ({ control, central, ids: [tenantId] }) => {
            const { rows: [fechas] } = await control.query(`
                WITH corte AS (SELECT (now() AT TIME ZONE 'America/La_Paz')::date AS dia)
                INSERT INTO plataforma_suscripciones
                    (tenant_id, revision, tipo, operacion_id, efectiva_desde, vence_el, dia_ancla)
                SELECT $1, 1, 'alta', $2, dia - interval '1 month', dia, extract(day FROM dia) FROM corte
                RETURNING to_char(vence_el, 'DD/MM/YYYY') AS vence,
                    to_char(vence_el + 3, 'DD/MM/YYYY') AS fin_gracia`, [tenantId, randomUUID()]);
            const mensaje = 'El periodo venció el ' + fechas.vence + '. La gracia termina el ' + fechas.fin_gracia + '.';
            const contradicciones = /prueba gratuita|sin gracia|sin fecha|se requiere reactivación/i;

            await central.goto(panel + '/plataforma?vista=suscripciones&id=' + tenantId);
            const ficha = central.getByRole('main');
            await expect(ficha.getByRole('heading', { name: 'Vigencia comercial · En gracia' })).toBeVisible();
            await expect(ficha).toContainText(mensaje);
            await expect(ficha).not.toContainText(contradicciones);
            await sinDesborde(central);

            await paginaAdmin.setViewportSize({ width: 360, height: 760 });
            await iniciarAdmin(paginaAdmin, 'propietario', '/admin/resumen');
            const local = paginaAdmin.getByRole('region', { name: 'Vigencia de mi negocio' });
            await expect(local).toContainText('Mi suscripción · En gracia');
            await expect(local).toContainText(mensaje);
            await expect(local).toContainText('Nuevos turnos · Permitidos según tu rol');
            await expect(local).toContainText('Comparación · Con filtros');
            await expect(local).not.toContainText(contradicciones);
            await sinDesborde(paginaAdmin);
        });
    });
