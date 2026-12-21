const { randomUUID } = require('node:crypto');
const { panel, conPanelSuscripciones } = require('./helpers/plataforma');
const { escenarios } = require('./helpers/datos-comerciales');
const {
    test, expect, iniciarAdmin, elegirProducto, abrirCobro, productos, cerrarTurno, consultarArqueo, consultarPagos
} = require('./helpers/ciclo-comercial');

test.use({ escenario: 'BU' });

function cola(page) {
    return page.evaluate(() => new Promise((resolve, reject) => {
        const abrir = indexedDB.open('pos-offline-v1');
        abrir.onerror = () => reject(abrir.error);
        abrir.onsuccess = () => {
            const db = abrir.result;
            const filas = db.transaction('ventas_pendientes').objectStore('ventas_pendientes').getAll();
            filas.onsuccess = () => resolve(filas.result.map(({ claveVenta, estado, movimientoId }) =>
                ({ claveVenta, estado, movimientoId })));
            filas.onerror = () => reject(filas.error);
            db.close();
        };
    }));
}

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

test('16.04 · vigencia, rechazo, programación y una sola sincronización tras vencer con turno abierto',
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
            await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
            await boton(cobro, 'Confirmar Cobro (EFECTIVO)').click();
            await expect.poll(async () => (await cola(page)).map(v => v.estado)).toEqual(['pendiente']);
            const [{ claveVenta }] = await cola(page);
            expect(await consultar('SELECT id FROM movimientos')).toEqual([]);

            // Incorporar el periodo ya agotado al control sintético con el cobro en IndexedDB.
            // Los minutos exactos de ambos cortes se recorren con reloj fijo en PostgreSQL.
            await control.query(`INSERT INTO plataforma_suscripciones
                (tenant_id, revision, tipo, operacion_id, efectiva_desde, vence_el, dia_ancla)
                VALUES ($1,1,'alta',$2,'2024-01-31','2024-02-29',31)`, [uno, randomUUID()]);
            await boton(local, 'Actualizar vigencia').press('Enter');
            await expect(local).toContainText('Mi suscripción · Vencida');
            await expect(local).toContainText('Nuevos turnos · Bloqueados');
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

            let envios = 0;
            page.on('request', req => {
                if (req.method() === 'POST' && req.postData()?.includes(claveVenta)) envios++;
            });
            await page.context().setOffline(false);
            await expect.poll(async () => (await cola(page)).map(v => v.estado), { timeout: 30_000 }).toEqual(['sincronizada']);
            const [{ movimientoId }] = await cola(page);
            expect(await consultar('SELECT id, clave_venta FROM movimientos')).toEqual([{ id: movimientoId, clave_venta: claveVenta }]);
            expect(await consultarPagos(consultar, movimientoId)).toEqual([{ metodo_pago: 'efectivo', monto: '25.00' }]);
            await cerrarTurno(page, turno, 125, 0);
            expect(await consultarArqueo(consultar, turno)).toMatchObject({
                estado: 'cerrada', efectivo_esperado: '125.00', diferencia_efectivo: '0.00'
            });
            expect(envios).toBe(1);
        });
    });
