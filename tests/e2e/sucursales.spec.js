const { test, expect, elegirProducto, abrirCobro, productos } = require('./helpers/ciclo-comercial');

function leerCola(page) {
    return page.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open('pos-offline-v1');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        const tx = db.transaction('ventas_pendientes');
        const req = tx.objectStore('ventas_pendientes').getAll();
        return new Promise((resolve, reject) => {
            tx.oncomplete = () => { db.close(); resolve(req.result); };
            tx.onabort = () => reject(tx.error);
        });
    });
}

test.describe('18.07 · administración local', () => {
    test.use({ escenario: 'CF' });
    test('la ruta general no concede gestión y el panel con datos simulados admite teclado a 360 px', async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 780 });
        await page.goto('/admin/sucursales');
        await expect(page.getByRole('heading', { name: 'Acceso Administrativo' })).toBeVisible();
        await expect(page.getByText('Nueva sucursal')).toHaveCount(0);

        // Next del fixture trabaja en development. Sustituimos solo el resultado
        // denegado del transporte, nunca el control de acceso de la aplicación.
        const sedes = [{ id: '1', nombre: 'Centro', codigo: 'CENTRO', principal: true, consolidar: true },
            { id: '2', nombre: 'Sur', codigo: 'SUR', principal: false, consolidar: true }];
        const panel = { usuario: { id: '1', nombre: 'Titular', sedeId: '1', rol: 'propietario' },
            gestiona: true, operativa: true, consolidar: true, sedes,
            usuarios: [{ id: '2', nombre: 'Ana', rol: 'admin', sedes: ['1'] }],
            estaciones: [{ id: '1', nombre: 'Barra', turno_abierto_id: '1', operador_abierto: 'Ana' }] };
        const total = { tickets: 1, anulados: 0, ventas: 30, efectivo: 10, qr: 20, cmv: 4 };
        const resumen = { alcance: sedes, total, porSede: [{ ...total, sedeId: '1' },
            { sedeId: '2', tickets: 0, anulados: 0, ventas: 0, efectivo: 0, qr: 0, cmv: 0 }],
            existenciasActuales: [{ sedeId: null, insumoId: '1', unidades: 8, valor: 16 }] };
        await page.route('**/admin/sucursales', async route => {
            if (!route.request().headers()['next-action']) return route.continue();
            const [entrada] = route.request().postDataJSON();
            const data = entrada?.sedes ? resumen : panel;
            if (entrada?.sedes) expect(entrada.sedes).toEqual(['1', '2']);
            // Respuesta de acción sin navegación ni cambios en el árbol de rutas.
            const body = '0:{"a":"$@1","f":"","b":"development"}\n1:' + JSON.stringify({ ok: true, data }) + '\n';
            await route.fulfill({ contentType: 'text/x-component', body });
        });
        await page.reload();
        await expect(page.getByText('Sede activa · Centro (CENTRO)')).toBeVisible({ timeout: 15000 });
        await page.getByRole('checkbox', { name: /Centro/ }).focus();
        await page.keyboard.press('Space');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Space');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        await expect(page.getByRole('heading', { name: 'Consolidado' })).toBeVisible();
        await expect(page.getByText('Insumo #1 · 8 unidades · Bs 16.00')).toBeVisible();
        const destino = page.getByLabel('Sede que vas a administrar');
        await destino.focus();
        await page.keyboard.press('ArrowDown');
        await expect(page.getByRole('button', { name: 'Asignar acceso de Ana en Sur' })).toBeVisible();
        await expect(page.getByText('Sede activa · Centro (CENTRO)')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    });
});

for (const escenario of ['CF', 'CG']) {
    test.describe('18.07 · ' + escenario, () => {
        test.use({ escenario });
        test('sede única conserva el origen y registra el cobro una vez', async ({ page, turno, consultar }) => {
            await page.setViewportSize({ width: 360, height: 780 });
            await expect(page.getByText(/Sede única/).first()).toBeVisible();
            await page.setViewportSize({ width: 1280, height: 860 });
            const json = await page.evaluate(async () => (await fetch('/api/caja')).json());
            await elegirProducto(page, productos.qr);
            await page.getByRole('button', { name: /Poner en espera/ }).click();
            await page.getByRole('button', { name: /Guardar en espera/ }).click();
            const enEspera = page.getByRole('button', { name: /Ventas en espera \(1\)/ });
            await expect(enEspera).toBeVisible();
            const vinculo = () => page.evaluate(() => {
                const clave = Object.keys(localStorage).find(k => k.startsWith('pos-espera-origen:'));
                return [clave, JSON.parse(localStorage.getItem(clave))];
            });
            const borrador = await vinculo();
            expect(borrador[1]).toMatchObject({ sedeId: 'unica', deviceId: 1, cajaId: Number(turno.id) });
            await elegirProducto(page, productos.efectivo);
            const cobro = await abrirCobro(page, 25);
            await page.context().setOffline(true);
            await cobro.getByRole('button', { name: /Confirmar Cobro .*EFECTIVO/ }).click();
            await expect(cobro).toBeHidden();
            const [ticket] = await leerCola(page);
            const [actor] = await consultar('SELECT tenant_id, id FROM usuarios WHERE rol=\'user\'');
            expect(ticket).toMatchObject({ tenantId: actor.tenant_id, sedeId: 'unica', deviceId: 1,
                apertura: 0, estado: 'pendiente', payload: { claveVenta: ticket.claveVenta, origen_offline: true } });
            expect(String(ticket.usuarioId)).toBe(actor.id);
            expect(String(ticket.cajaId)).toBe(turno.id);
            expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
            const ruta = page.url();
            // Doble exclusivo de lectura. Las denegaciones reales de la sesión
            // multisede se ensayan contra las acciones en postgres-sucursales.
            const anterior = await page.evaluate(async ticket => {
                const db = await new Promise(resolve => {
                    const req = indexedDB.open('pos-offline-v1');
                    req.onsuccess = () => resolve(req.result);
                });
                const claveVenta = crypto.randomUUID();
                const viejo = { tenantId: ticket.tenantId, usuarioId: ticket.usuarioId, cajaId: ticket.cajaId,
                    timestamp: ticket.timestamp, estado: 'pendiente', claveVenta, payload: { ...ticket.payload, claveVenta } };
                const tx = db.transaction('ventas_pendientes', 'readwrite');
                tx.objectStore('ventas_pendientes').add(viejo);
                await new Promise((resolve, reject) => {
                    tx.oncomplete = () => { db.close(); resolve(); };
                    tx.onabort = () => reject(tx.error);
                });
                return viejo;
            }, ticket);
            await page.goto('about:blank');
            Object.assign(json.usuarioSesion, escenario === 'CF' ? { sedeId: '2' } : { deviceId: 2 });
            await page.route('**/api/caja', route => route.fulfill({ json }));
            await page.context().setOffline(false);
            await page.goto(ruta);
            await expect(page.getByText(escenario === 'CF' ? /Sede #2/ : /Terminal #2/).first()).toBeVisible();
            await expect(page.getByText(/Hay tickets sin origen verificado/)).toBeVisible();
            await expect(enEspera).toHaveCount(0);
            await expect(page.getByText(new RegExp(ticket.claveVenta.slice(0, 8)))).toHaveCount(0);
            expect(await leerCola(page)).toEqual(expect.arrayContaining([anterior, ticket]));
            expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
            await page.unroute('**/api/caja');
            await page.reload();
            const original = filas => filas.find(v => v.claveVenta === ticket.claveVenta);
            await expect.poll(async () => original(await leerCola(page)).estado).toBe('sincronizada');
            await page.reload();
            await expect(page.getByText('Catálogo de Productos', { exact: true })).toBeVisible();
            await expect(enEspera).toBeVisible();
            expect(await vinculo()).toEqual(borrador);
            const filas = await leerCola(page);
            const final = original(filas);
            expect(filas).toContainEqual(anterior);
            expect(final).toMatchObject({ ...ticket, estado: 'sincronizada' });
            expect(await consultar(`SELECT m.clave_venta, m.id, m.caja_id, m.usuario_id, p.monto::int AS pago
                FROM movimientos m JOIN movimientos_pagos p ON p.movimiento_id=m.id`)).toEqual([{
                clave_venta: ticket.claveVenta, id: String(final.movimientoId), caja_id: turno.id,
                usuario_id: actor.id, pago: 25
            }]);
            expect(await consultar('SELECT stock_actual FROM insumos WHERE nombre=$1', [productos.efectivo.insumo]))
                .toEqual([{ stock_actual: 9 }]);
        });
    });
}
