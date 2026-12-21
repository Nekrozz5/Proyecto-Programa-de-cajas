const { randomUUID } = require('node:crypto');
const { test, expect, productos, iniciarAdmin, iniciarCajero, vender, filaMovimiento, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');

async function abrirMetas(page, rol = 'admin') {
    await iniciarAdmin(page, rol, '/admin/resumen');
    const panel = page.getByRole('region', { name: 'Metas de venta', exact: true });
    await expect(panel.getByRole('region', { name: 'Meta diaria', exact: true })).toBeVisible();
    return panel;
}

function periodo(panel, tipo) {
    return panel.getByRole('region', { name: `Meta ${tipo}`, exact: true });
}

async function guardar(panel, tipo, objetivo, operacion = 'Crear') {
    const tarjeta = periodo(panel, tipo);
    await tarjeta.getByLabel(/Objetivo .* \(Bs\)/).fill(objetivo);
    await tarjeta.getByRole('button', { name: `${operacion} meta ${tipo}` }).click();
}

async function comprobar(panel, tipo, neto, avance, falta, excedente) {
    const tarjeta = periodo(panel, tipo);
    await expect(tarjeta.getByText(neto, { exact: true })).toBeVisible();
    await expect(tarjeta.getByText(avance, { exact: true })).toBeVisible();
    await expect(tarjeta.locator('dl > div').filter({ hasText: /^Faltan/ })).toContainText(falta);
    await expect(tarjeta.locator('dl > div').filter({ hasText: /^Excedente/ })).toContainText(excedente);
}

test.describe('BF · metas de venta', () => {
    test.use({ escenario: 'BF' });

    test('BF · crea, cobra, anula, recupera y versiona desde el resumen', async ({ page, paginaAdmin: admin, playwright, baseURL, fijarPrecio, consultar }) => {
        test.setTimeout(120_000);
        const cafe = { ...productos.efectivo, precio: 80 };
        const sandwich = { ...productos.mixto, precio: 40 };
        await fijarPrecio(cafe, cafe.precio);
        await fijarPrecio(sandwich, sandwich.precio);
        await iniciarCajero(page, playwright, baseURL);
        await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100');
        await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
        await expect(page.getByText('Catálogo de Productos', { exact: true })).toBeVisible();

        const panel = await abrirMetas(admin);
        await expect(panel.getByText('Sin meta definida', { exact: true })).toHaveCount(2);
        await expect(periodo(panel, 'mensual')).toContainText('En curso (periodo parcial)');
        await guardar(panel, 'diaria', '0');
        await expect(panel.getByRole('alert')).toContainText('La meta debe ser mayor que cero');
        expect(await consultar('SELECT version FROM metas_venta')).toEqual([]);
        await guardar(panel, 'diaria', '100');
        await expect(periodo(panel, 'diaria').getByText('0 %', { exact: true })).toBeVisible();
        await guardar(panel, 'mensual', '400');
        await expect(periodo(panel, 'mensual').getByText('0 %', { exact: true })).toBeVisible();

        await vender(page, cafe, 'efectivo');
        await panel.getByRole('button', { name: 'Consultar metas' }).click();
        await comprobar(panel, 'diaria', 'Bs 80.00', '80 %', 'Bs 20.00', 'Bs 0.00');
        await comprobar(panel, 'mensual', 'Bs 80.00', '20 %', 'Bs 320.00', 'Bs 0.00');
        const extra = await vender(page, sandwich, 'efectivo');
        await admin.getByRole('button', { name: 'Actualizar resumen' }).click();
        await comprobar(panel, 'diaria', 'Bs 120.00', '120 %', 'Bs 0.00', 'Bs 20.00');
        const fila = filaMovimiento(admin, extra);
        await fila.getByRole('button', { name: 'Anular', exact: true }).click();
        await fila.getByPlaceholder('Motivo de anulación...').fill('Prueba comercial de metas');
        await fila.getByRole('button', { name: 'Confirmar', exact: true }).click();
        await comprobar(panel, 'diaria', 'Bs 80.00', '80 %', 'Bs 20.00', 'Bs 0.00');
        await panel.getByRole('button', { name: 'Consultar metas' }).click();
        await comprobar(panel, 'diaria', 'Bs 80.00', '80 %', 'Bs 20.00', 'Bs 0.00');
        expect(await consultar('SELECT estado FROM movimientos WHERE id = $1', [extra])).toEqual([{ estado: 'anulado' }]);

        // Interrumpir la lectura y comprobar carga, error y recuperación.
        const ruta = '**/admin/resumen';
        let liberar;
        await admin.route(ruta, async route => {
            if (!route.request().headers()['next-action']) return route.continue();
            await new Promise(resolve => { liberar = resolve; });
            await route.abort();
        });
        try {
            await panel.getByRole('button', { name: 'Consultar metas' }).click();
            await expect.poll(() => !!liberar).toBe(true);
            await expect(panel.getByText('Cargando metas de venta…')).toBeVisible();
            await expect(periodo(panel, 'diaria')).toBeHidden();
            liberar();
            await expect(panel.getByRole('alert')).toContainText('Comprueba la conexión');
        } finally {
            liberar?.();
            await admin.unroute(ruta);
        }
        await panel.getByRole('button', { name: 'Reintentar consulta' }).click();
        await comprobar(panel, 'diaria', 'Bs 80.00', '80 %', 'Bs 20.00', 'Bs 0.00');

        // Perder la respuesta después de que el servidor haya confirmado una edición.
        await admin.route(ruta, async route => {
            if (!route.request().headers()['next-action']) return route.continue();
            const url = new URL(route.request().url());
            const host = url.host;
            url.hostname = '127.0.0.1';
            const respuesta = await route.fetch({ url: url.href, headers: { ...await route.request().allHeaders(), host } });
            expect(respuesta.ok()).toBe(true);
            await route.abort();
        });
        try {
            await guardar(panel, 'diaria', '200', 'Editar');
            await expect(panel.getByRole('alert')).toContainText('No se confirmó el cambio');
            expect(await consultar("SELECT version FROM metas_venta WHERE tipo = 'diaria' ORDER BY version")).toEqual([{ version: 1 }, { version: 2 }]);
        } finally {
            await admin.unroute(ruta);
        }
        await panel.getByRole('button', { name: 'Reintentar guardado' }).click();
        await comprobar(panel, 'diaria', 'Bs 80.00', '40 %', 'Bs 120.00', 'Bs 0.00');
        await periodo(panel, 'diaria').getByText('Historial de versiones (2)').click();
        await expect(periodo(panel, 'diaria').getByText('Versión 1 · Bs 100.00')).toBeVisible();
        await expect(periodo(panel, 'diaria').getByText(/Responsable: usuario #/)).toHaveCount(2);
        await expect(periodo(panel, 'diaria').getByText(/Vigente desde:/)).toHaveCount(2);
        expect(await consultar("SELECT version FROM metas_venta WHERE tipo = 'diaria' ORDER BY version")).toEqual([{ version: 1 }, { version: 2 }]);

        await admin.setViewportSize({ width: 360, height: 800 });
        await panel.getByLabel('Fecha de referencia').fill('2024-02-29');
        await expect(periodo(panel, 'diaria')).toBeHidden();
        await panel.getByLabel('Fecha de referencia').focus();
        const consultarFecha = panel.getByRole('button', { name: 'Consultar metas' });
        // El selector de fecha nativo puede recorrer sus segmentos por separado.
        for (let i = 0; i < 5 && !(await consultarFecha.evaluate(el => el === document.activeElement)); i++) {
            await admin.keyboard.press('Tab');
        }
        await expect(consultarFecha).toBeFocused();
        await admin.keyboard.press('Enter');
        await expect(panel.getByText('Periodo cerrado', { exact: true })).toHaveCount(2);
        await expect(panel.getByRole('button', { name: /Crear meta|Editar meta/ })).toHaveCount(0);
        await panel.getByRole('button', { name: 'Hoy' }).click();
        await comprobar(panel, 'diaria', 'Bs 80.00', '40 %', 'Bs 120.00', 'Bs 0.00');
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
});

test.describe('BG · segundo negocio', () => {
    test.use({ escenario: 'BG' });
    test('BG · propietario consulta y crea una meta independiente y revisa el resultado histórico', async ({ paginaAdmin: admin, consultar, poolComercial }) => {
        test.setTimeout(60_000);
        await prepararEnBaseComercial(poolComercial, async cliente => {
            const { rows: [usuario] } = await cliente.query("SELECT id, tenant_id FROM usuarios WHERE rol = 'propietario'");
            const { rows: [caja] } = await cliente.query(`
                INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial, estado, fecha_apertura, fecha_cierre)
                SELECT $1, id, 0, 'cerrada', '2024-02-29T04:00:00Z', '2024-03-01T04:00:00Z' FROM cajas_fisicas RETURNING id
            `, [usuario.id]);
            const { rows: [venta] } = await cliente.query(`
                INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, metodo_pago, monto, monto_efectivo,
                    fecha_hora, estado, fecha_anulacion, anulado_por, motivo_anulacion)
                VALUES ($1, $2, 'ingreso', 'venta', 'efectivo', 80, 80, '2024-03-01T03:59:59Z', 'anulado',
                    '2024-03-01T04:00:00Z', $2, 'Anulación posterior al cierre') RETURNING id
            `, [caja.id, usuario.id]);
            await cliente.query(`
                INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
                SELECT $1, min(id), 1, 80, 2.5, 80 FROM productos
            `, [venta.id]);
            await cliente.query(`
                INSERT INTO metas_venta (tenant_id, tipo, desde, version, objetivo_centavos, usuario_id, clave, registrada_en)
                VALUES ($1, 'diaria', '2024-02-29', 1, 10000, $2, $3, '2024-02-29T04:00:00Z'),
                       ($1, 'mensual', '2024-02-01', 1, 20000, $2, $4, '2024-02-01T04:00:00Z')
            `, [usuario.tenant_id, usuario.id, randomUUID(), randomUUID()]);
        });
        const panel = await abrirMetas(admin, 'propietario');
        await expect(panel.getByText('Sin meta definida', { exact: true })).toHaveCount(2);
        await guardar(panel, 'diaria', '250');
        await expect(periodo(panel, 'diaria').getByText('Bs 250.00', { exact: true }).first()).toBeVisible();
        expect(await consultar("SELECT objetivo_centavos::text FROM metas_venta WHERE desde > '2024-02-29'")).toEqual([{ objetivo_centavos: '25000' }]);
        await panel.getByLabel('Fecha de referencia').fill('2024-02-29');
        await panel.getByRole('button', { name: 'Consultar metas' }).click();
        await expect(panel.getByText('Periodo cerrado', { exact: true })).toHaveCount(2);
        await comprobar(panel, 'diaria', 'Bs 80.00', '80 %', 'Bs 20.00', 'Bs 0.00');
        await comprobar(panel, 'mensual', 'Bs 80.00', '40 %', 'Bs 120.00', 'Bs 0.00');
        for (const tipo of ['diaria', 'mensual']) {
            await expect(periodo(panel, tipo).locator('dl > div').filter({ hasText: /^Ventas netas actualizadas/ })).toContainText('Bs 0.00');
        }
        await expect(panel.getByRole('button', { name: /Crear meta|Editar meta/ })).toHaveCount(0);
    });
});
