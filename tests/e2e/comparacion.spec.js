const { randomUUID } = require('node:crypto');
const { test, expect, estacion, iniciarAdmin, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');

// Cabeceras, pagos y líneas históricos con valores independientes de la comparación.
async function preparar(pool, escala) {
    return prepararEnBaseComercial(pool, async cliente => {
        const { rows: [usuario] } = await cliente.query("SELECT id FROM usuarios WHERE rol = 'user'");
        const { rows: [cajaFisica] } = await cliente.query('SELECT id FROM cajas_fisicas WHERE nombre = $1', [estacion]);
        const { rows: [historica] } = await cliente.query("INSERT INTO cajas_fisicas (nombre, activa) VALUES ('Histórica E2E', 0) RETURNING id");
        const { rows: [producto] } = await cliente.query('SELECT id FROM productos ORDER BY id LIMIT 1');
        async function turno(estacionId) {
            const { rows: [caja] } = await cliente.query(`
                INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial, estado, fecha_apertura, fecha_cierre)
                VALUES ($1, $2, 0, 'cerrada', '2024-02-28T04:00:00Z', '2025-01-03T04:00:00Z') RETURNING id
            `, [usuario.id, estacionId]);
            return caja.id;
        }
        const caja = await turno(cajaFisica.id);
        const otraCaja = await turno(historica.id);
        async function movimiento(monto, fecha, { canal = 'local', tipo = 'ingreso', categoria = 'venta',
            estado = 'completado', turnoId = caja, detalle = true, pagoOrigen = null } = {}) {
            const { rows: [m] } = await cliente.query(`
                INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, monto, subtotal_bruto,
                    metodo_pago, monto_efectivo, estado, fecha_hora, canal_venta)
                VALUES ($1, $2, $3, $4, $5, $5, 'efectivo', $5, $6, $7, $8) RETURNING id
            `, [turnoId, usuario.id, tipo, categoria, monto, estado, fecha, canal]);
            const { rows: [pago] } = await cliente.query(`
                INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, pago_origen_id)
                VALUES ($1, 'efectivo', $2, $3) RETURNING id
            `, [m.id, monto, pagoOrigen]);
            let detalleId = null;
            if (detalle) {
                const { rows: [linea] } = await cliente.query(`
                    INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
                    VALUES ($1, $2, 1, $3, 0, $3) RETURNING id
                `, [m.id, producto.id, monto]);
                detalleId = linea.id;
            }
            return { id: m.id, pagoId: pago.id, detalleId };
        }
        await movimiento(100 * escala, '2025-01-01T03:59:59.999Z');
        await movimiento(50 * escala, '2025-01-01T04:00:00Z');
        await movimiento(75 * escala, '2025-01-02T03:59:59.999Z');
        await movimiento(200 * escala, '2025-01-02T04:00:00Z');
        await movimiento(10 * escala, '2024-02-29T04:00:00Z');
        await movimiento(20 * escala, '2024-03-01T04:00:00Z');
        await movimiento(5 * escala, '2025-01-01T03:00:00Z', { turnoId: otraCaja });
        await movimiento(15 * escala, '2025-01-01T06:00:00Z', { turnoId: otraCaja });
        const origen = await movimiento(40 * escala, '2025-01-01T03:00:00Z', { canal: 'mototaxi' });
        await movimiento(30 * escala, '2025-01-01T05:00:00Z', { canal: 'mototaxi' });
        const egreso = await movimiento(10 * escala, '2025-01-01T12:00:00Z', {
            tipo: 'egreso', categoria: 'devolucion', detalle: false, pagoOrigen: origen.pagoId
        });
        await cliente.query(`
            INSERT INTO devoluciones (movimiento_id, venta_id, clave, huella, rol_autorizante, motivo, resultado)
            VALUES ($1, $2, $3, 'fixture', 'admin', 'Devolución de prueba', '{}'::jsonb)
        `, [egreso.id, origen.id, randomUUID()]);
        await cliente.query(`
            INSERT INTO devoluciones_detalle (movimiento_id, detalle_id, cantidad, reponer, neto, descuento, costo)
            VALUES ($1, $2, 0.25, false, $3, 0, 0)
        `, [egreso.id, origen.detalleId, 10 * escala]);
        await movimiento(999, '2025-01-01T09:00:00Z', { estado: 'anulado' });
        await movimiento(999, '2025-01-01T09:00:00Z', { categoria: 'aporte_cambio', detalle: false });
        await movimiento(999, '2025-01-01T09:00:00Z', { tipo: 'egreso', categoria: 'gasto_operativo', detalle: false });
    });
}

async function abrirComparacion(page, rol = 'admin') {
    await iniciarAdmin(page, rol, '/admin/inteligencia');
    const acceso = page.getByRole('button', { name: 'Comparación de ventas', exact: true });
    await acceso.focus();
    await acceso.press('Enter');
    const panel = page.getByRole('region', { name: 'Comparación de ventas entre periodos' });
    await expect(panel).toBeVisible();
    await panel.getByLabel('Caja física').selectOption({ label: estacion });
    await panel.getByLabel('Canal de venta').selectOption('local');
    return panel;
}

async function fechas(panel, desde, hasta = desde) {
    await panel.getByLabel('Actual desde').fill(desde);
    await panel.getByLabel('Actual hasta').fill(hasta);
}

function metrica(panel, nombre) {
    return panel.getByRole('region', { name: nombre, exact: true });
}

async function comprobarNeto(panel, base, actual, absoluta, porcentaje) {
    const neto = metrica(panel, 'Ventas netas');
    await expect(neto).toBeVisible();
    await expect(neto.getByText(base, { exact: true })).toBeVisible();
    await expect(neto.getByText(actual, { exact: true })).toBeVisible();
    await expect(neto.getByText(absoluta, { exact: true })).toBeVisible();
    await expect(neto.getByText(porcentaje, { exact: true })).toBeVisible();
}

test.describe('AX · comparación en inteligencia', () => {
    test.use({ escenario: 'AX' });

    test('AX · compara, rechaza, recupera y descarta respuestas antiguas a 360 px', async ({ paginaAdmin: page, poolComercial }) => {
        test.setTimeout(120_000);
        await preparar(poolComercial, 1);
        const panel = await abrirComparacion(page);
        await fechas(panel, '2025-01-01');
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await comprobarNeto(panel, 'Bs 100.00', 'Bs 125.00', '+Bs 25.00', '+25 %');
        await expect(metrica(panel, 'Cantidad de tickets')).toContainText('+100 %');
        await expect(metrica(panel, 'Ticket promedio')).toContainText('Bs 62.50');
        await expect(panel.getByText('2024-12-31 al 2024-12-31 (1 día)')).toBeVisible();

        await fechas(panel, '2025-01-02');
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await comprobarNeto(panel, 'Bs 125.00', 'Bs 200.00', '+Bs 75.00', '+60 %');
        await fechas(panel, '2024-03-01');
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await comprobarNeto(panel, 'Bs 10.00', 'Bs 20.00', '+Bs 10.00', '+100 %');

        await fechas(panel, '2025-01-02', '2024-12-31');
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await expect(panel.getByRole('alert')).toContainText('El fin exclusivo debe ser posterior');
        await expect(panel.getByRole('region', { name: 'Resultados de comparación' })).toBeHidden();
        await fechas(panel, '2025-01-01');
        await panel.getByLabel('Comparar con').selectOption('elegido');
        await panel.getByLabel('Base desde').fill('2024-02-26');
        await panel.getByLabel('Base hasta').fill('2024-02-27');
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await comprobarNeto(panel, 'Bs 0.00', 'Bs 125.00', '+Bs 125.00', 'Sin porcentaje (base cero)');
        await expect(panel.getByText(/Los periodos tienen distinta duración/)).toBeVisible();
        await panel.getByLabel('Comparar con').selectOption('anterior');
        await fechas(panel, '2099-01-01');
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await expect(panel.getByText('Periodo incompleto al corte.')).toHaveCount(2);
        await expect(panel.getByText('Sin ventas ni devoluciones en ambos periodos.')).toBeVisible();

        await fechas(panel, '2025-01-01');
        await panel.getByLabel('Caja física').selectOption({ label: 'Histórica E2E (histórica)' });
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await comprobarNeto(panel, 'Bs 5.00', 'Bs 15.00', '+Bs 10.00', '+200 %');
        await panel.getByLabel('Caja física').selectOption({ label: estacion });

        // Se interrumpe solo la Server Action de comparación, después de cargar la pantalla.
        const ruta = '**/admin/inteligencia';
        await page.route(ruta, async route => {
            if (route.request().headers()['next-action']) await route.abort();
            else await route.continue();
        });
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await expect(panel.getByRole('alert')).toContainText('Comprueba la conexión y reintenta.');
        await page.unroute(ruta);
        await panel.getByRole('button', { name: 'Reintentar', exact: true }).click();
        await comprobarNeto(panel, 'Bs 100.00', 'Bs 125.00', '+Bs 25.00', '+25 %');

        // Controlar dos respuestas reales para probar el cambio de filtro durante la carga.
        const pendientes = [];
        await page.route(ruta, async route => {
            if (!route.request().headers()['next-action']) return route.continue();
            await new Promise(resolve => pendientes.push(resolve));
            await route.continue();
        });
        try {
            await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
            await expect.poll(() => pendientes.length).toBe(1);
            await expect(panel.getByText('Cargando comparación de ventas…')).toBeVisible();
            await panel.getByLabel('Canal de venta').selectOption('mototaxi');
            await expect(panel.getByRole('region', { name: 'Resultados de comparación' })).toBeHidden();
            await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
            pendientes[0]();
            await expect.poll(() => pendientes.length).toBe(2);
            await expect(panel.getByText('Cargando comparación de ventas…')).toBeVisible();
            await expect(panel.getByRole('region', { name: 'Resultados de comparación' })).toBeHidden();
            pendientes[1]();
            await comprobarNeto(panel, 'Bs 40.00', 'Bs 20.00', 'Bs -20.00', '-50 %');
            await expect(metrica(panel, 'Devoluciones')).toContainText('Bs 10.00');
        } finally {
            pendientes.forEach(resolve => resolve());
            await page.unroute(ruta);
        }

        await page.setViewportSize({ width: 360, height: 800 });
        await panel.getByLabel('Canal de venta').focus();
        await page.keyboard.press('Tab');
        await expect(panel.getByRole('button', { name: 'Comparar', exact: true })).toBeFocused();
        await page.keyboard.press('Enter');
        await comprobarNeto(panel, 'Bs 40.00', 'Bs 20.00', 'Bs -20.00', '-50 %');
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
});

test.describe('AY · otro negocio', () => {
    test.use({ escenario: 'AY' });
    test('AY · propietario consulta IDs locales coincidentes y datos distintos', async ({ paginaAdmin: page, poolComercial }) => {
        test.setTimeout(60_000);
        await preparar(poolComercial, 2);
        const panel = await abrirComparacion(page, 'propietario');
        await fechas(panel, '2025-01-01');
        await panel.getByRole('button', { name: 'Comparar', exact: true }).click();
        await comprobarNeto(panel, 'Bs 200.00', 'Bs 250.00', '+Bs 50.00', '+25 %');
    });
});
