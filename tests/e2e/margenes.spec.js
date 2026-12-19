const { randomUUID } = require('node:crypto');
const { test, expect, estacion, iniciarAdmin, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');
const { contextoOperativo } = require('../postgres-fixture');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { obtenerEstadisticasCaja } = require('../../server/repositories/reportes.repo');

// Históricos reproducibles en el esquema real, con los importes de aceptación.
async function preparar(pool, escala) {
    let datos;
    await prepararEnBaseComercial(pool, async cliente => {
        async function insertar(sql, parametros = []) {
            return (await cliente.query(`${sql} RETURNING id`, parametros)).rows[0].id;
        }
        const { rows: [usuario] } = await cliente.query("SELECT id, tenant_id FROM usuarios WHERE rol = 'user'");
        const { rows: [fisica] } = await cliente.query('SELECT id FROM cajas_fisicas WHERE nombre = $1', [estacion]);
        async function turno(desde, hasta) {
            return insertar(`INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial, estado, fecha_apertura, fecha_cierre)
                VALUES ($1, $2, 0, 'cerrada', $3, $4)`, [usuario.id, fisica.id, desde, hasta]);
        }
        const caja = await turno('2025-01-01T04:00:00Z', '2025-01-02T04:00:00Z');
        const siguiente = await turno('2025-01-02T04:00:00Z', '2025-01-04T04:00:00Z');
        const a = await insertar("INSERT INTO productos (nombre, precio, costo, categoria) VALUES ('Producto A', 10, 5, 'Bebidas')");
        const b = await insertar("INSERT INTO productos (nombre, precio, costo, categoria, activo) VALUES ('Producto B', 90, 81, NULL, 0)");
        async function venta(cajaId, producto, bruto, costo, fecha, { neto = bruto, estado = 'completado' } = {}) {
            const id = await insertar(`INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable,
                monto, subtotal_bruto, metodo_pago, monto_efectivo, estado, fecha_hora, canal_venta)
                VALUES ($1, $2, 'ingreso', 'venta', $3, $4, 'efectivo', $3, $5, $6, 'local')`,
                [cajaId, usuario.id, neto, bruto, estado, fecha]);
            const detalle = await insertar(`INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad,
                precio_unitario, costo_unitario, subtotal) VALUES ($1, $2, 1, $3, $4, $3)`, [id, producto, bruto, costo]);
            const pago = await insertar("INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES ($1, 'efectivo', $2)", [id, neto]);
            return { id, detalle, pago };
        }
        const origenA = await venta(caja, a, 10 * escala, 5, '2025-01-01T04:00:00Z');
        const origenB = await venta(caja, b, 90 * escala, 81, '2025-01-02T03:59:59Z');
        await cliente.query(`INSERT INTO detalle_movimientos_modificadores (detalle_movimiento_id, nombre, precio_adicional, costo_adicional)
            VALUES ($1, 'Uno', 1, 1), ($1, 'Dos', 2, 2)`, [origenB.detalle]);
        await venta(caja, a, 999, 5, '2025-01-01T10:00:00Z', { estado: 'anulado' });
        async function devolver(origen, cantidad, neto, costo, reponer, fecha) {
            const id = await insertar(`INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable,
                monto, subtotal_bruto, metodo_pago, monto_efectivo, fecha_hora, canal_venta)
                VALUES ($1, $2, 'egreso', 'devolucion', $3, $3, 'efectivo', $3, $4, 'mototaxi')`,
                [siguiente, usuario.id, neto, fecha]);
            await cliente.query(`INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, pago_origen_id)
                VALUES ($1, 'efectivo', $2, $3)`, [id, neto, origen.pago]);
            await cliente.query(`INSERT INTO devoluciones (movimiento_id, venta_id, clave, huella, rol_autorizante, motivo, resultado)
                VALUES ($1, $2, $3, 'fixture', 'admin', 'Devolución de prueba', '{}')`, [id, origen.id, randomUUID()]);
            await cliente.query(`INSERT INTO devoluciones_detalle (movimiento_id, detalle_id, cantidad, reponer, neto, descuento, costo)
                VALUES ($1, $2, $3, $4, $5, 0, $6)`, [id, origen.detalle, cantidad, reponer, neto, costo]);
        }
        await devolver(origenA, 1, 10 * escala, 5, true, '2025-01-02T05:00:00Z');
        await devolver(origenB, 0.5, 45 * escala, 40.5, false, '2025-01-02T06:00:00Z');
        await venta(siguiente, a, 10, 5, '2025-01-03T04:00:00Z', { neto: 9 });
        datos = { caja, tenantId: usuario.tenant_id, productos: [a, b] };
    });
    return datos;
}

async function abrirMargenes(page, rol = 'admin') {
    await iniciarAdmin(page, rol, '/admin/inteligencia');
    const acceso = page.getByRole('button', { name: 'Rentabilidad por dimensión' });
    await acceso.focus();
    await acceso.press('Enter');
    const panel = page.getByRole('region', { name: 'Rentabilidad por hora, producto y categoría' });
    await expect(panel).toBeVisible();
    await panel.getByLabel('Caja física').selectOption({ label: estacion });
    await panel.getByLabel('Canal de venta').selectOption('local');
    return panel;
}

async function fechas(panel, desde, hasta = desde) {
    await panel.getByLabel('Desde', { exact: true }).fill(desde);
    await panel.getByLabel('Hasta', { exact: true }).fill(hasta);
}

const boton = panel => panel.getByRole('button', { name: 'Consultar rentabilidad', exact: true });
const resultados = panel => panel.getByRole('region', { name: 'Resultados de rentabilidad' });
const totales = (panel, valores) => expect(resultados(panel).locator('dd')).toHaveText(valores);
const fila = (panel, nombre) => panel.getByRole('rowheader', { name: nombre }).locator('..');
const valoresAZ = ['2', 'Bs 100.00', 'Bs 86.00', 'Bs 14.00', '14 %'];

async function comprobarTres(panel) {
    await fechas(panel, '2025-01-01');
    await panel.getByLabel('Ordenar por').selectOption('clave');
    await panel.getByLabel('Dirección').selectOption('asc');
    for (const [dimension, nombres] of [['producto', [/Producto A/, /Producto B/]], ['hora', ['00:00', '23:00']], ['categoria', ['Bebidas', 'Sin categoría']]]) {
        await panel.getByLabel('Agrupar por').selectOption(dimension);
        await boton(panel).click();
        await totales(panel, valoresAZ);
        await expect(panel.getByRole('rowheader')).toHaveCount(2);
        await expect(fila(panel, nombres[0]).getByRole('cell')).toHaveText(['1', 'Bs 10.00', 'Bs 5.00', 'Bs 5.00', '50 %']);
        await expect(fila(panel, nombres[1]).getByRole('cell')).toHaveText(['1', 'Bs 90.00', 'Bs 81.00', 'Bs 9.00', '10 %']);
        if (dimension === 'producto') await expect(fila(panel, /Producto B/)).toContainText('Sin categoría');
        if (dimension === 'producto') await expect(fila(panel, /Producto B/)).toContainText('Inactivo');
    }
}

test.describe('AZ · rentabilidad en inteligencia', () => {
    test.use({ escenario: 'AZ' });

    test('AZ · concilia las tres vistas, conserva históricos, rechaza y recupera a 360 px', async ({ paginaAdmin: page, poolComercial }) => {
        test.setTimeout(120_000);
        const datos = await preparar(poolComercial, 1);
        const contexto = contextoOperativo(poolComercial, 'e2e-margenes', datos.tenantId);
        const verificarTurno = async () => {
            const turno = await ejecutarConContextoTenant(contexto, () => obtenerEstadisticasCaja(datos.caja));
            expect([turno.ventasNetas, turno.costoTotalVentas, turno.gananciaBruta]).toEqual([100, 86, 14]);
        };
        await verificarTurno();
        const panel = await abrirMargenes(page);
        await comprobarTres(panel);
        await prepararEnBaseComercial(poolComercial, cliente => cliente.query('UPDATE productos SET costo = 999 WHERE id = ANY($1)', [datos.productos]));
        await verificarTurno();
        await comprobarTres(panel);

        await panel.getByLabel('Agrupar por').selectOption('producto');
        await panel.getByLabel('Ordenar por').selectOption('ganancia');
        await panel.getByLabel('Dirección').selectOption('desc');
        await boton(panel).click();
        await expect(panel.getByRole('rowheader').first()).toContainText('Producto B');
        await panel.getByLabel('Ordenar por').selectOption('margen');
        await boton(panel).click();
        await expect(panel.getByRole('rowheader').first()).toContainText('Producto A');

        await fechas(panel, '2025-01-02');
        await panel.getByLabel('Agrupar por').selectOption('hora');
        await boton(panel).click();
        await totales(panel, ['-1.5', 'Bs -55.00', 'Bs -5.00', 'Bs -50.00', '90.91 %']);
        await expect(fila(panel, '02:00').getByRole('cell')).toHaveText(['-0.5', 'Bs -45.00', 'Bs 0.00', 'Bs -45.00', '100 %']);
        await fechas(panel, '2025-01-03');
        await boton(panel).click();
        await totales(panel, ['0', 'Bs 9.00', 'Bs 5.00', 'Bs 4.00', '44.44 %']);
        await expect(panel.getByText('1 tickets sin desglose por detalle inconsistente.')).toBeVisible();
        await expect(panel.getByText('Sin filas conciliables para el desglose.')).toBeVisible();

        await fechas(panel, '2099-01-01');
        await boton(panel).click();
        await totales(panel, ['0', 'Bs 0.00', 'Bs 0.00', 'Bs 0.00', 'Sin porcentaje']);
        await expect(panel.getByText('Periodo incompleto al corte.')).toBeVisible();
        await expect(panel.getByText('Sin ventas ni devoluciones en el periodo.')).toBeVisible();
        await fechas(panel, '2025-01-02', '2024-12-31');
        await boton(panel).click();
        await expect(panel.getByRole('alert')).toContainText('El fin exclusivo debe ser posterior');
        await expect(resultados(panel)).toBeHidden();
        await fechas(panel, '2025-01-01');
        await boton(panel).click();
        await totales(panel, valoresAZ);

        const ruta = '**/admin/inteligencia';
        await page.route(ruta, async route => {
            if (route.request().headers()['next-action']) await route.abort();
            else await route.continue();
        });
        await boton(panel).click();
        await expect(panel.getByRole('alert')).toContainText('Comprueba la conexión y reintenta.');
        await expect(resultados(panel)).toBeHidden();
        await page.unroute(ruta);
        await panel.getByRole('button', { name: 'Reintentar' }).click();
        await totales(panel, valoresAZ);

        const pendientes = [];
        await page.route(ruta, async route => {
            if (!route.request().headers()['next-action']) return route.continue();
            await new Promise(resolve => pendientes.push(resolve));
            await route.continue();
        });
        try {
            await boton(panel).click();
            await expect.poll(() => pendientes.length).toBe(1);
            await expect(panel.getByText('Cargando rentabilidad…')).toBeVisible();
            await panel.getByLabel('Agrupar por').selectOption('categoria');
            await expect(resultados(panel)).toBeHidden();
            await boton(panel).click();
            pendientes[0]();
            await expect.poll(() => pendientes.length).toBe(2);
            await expect(resultados(panel)).toBeHidden();
            await expect(panel.getByText('Cargando rentabilidad…')).toBeVisible();
            pendientes[1]();
            await totales(panel, valoresAZ);
            await expect(fila(panel, 'Sin categoría')).toBeVisible();
        } finally {
            pendientes.forEach(resolve => resolve());
            await page.unroute(ruta);
        }

        await page.setViewportSize({ width: 360, height: 800 });
        await panel.getByLabel('Dirección').focus();
        await page.keyboard.press('Tab');
        await expect(boton(panel)).toBeFocused();
        await page.keyboard.press('Enter');
        await totales(panel, valoresAZ);
        await page.keyboard.press('Tab');
        const tabla = panel.getByRole('region', { name: 'Tabla de rentabilidad desplazable' });
        await expect(tabla).toBeFocused();
        expect(await tabla.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
});

test.describe('BA · otro negocio', () => {
    test.use({ escenario: 'BA' });

    test('BA · propietario consulta las mismas claves locales con importes propios', async ({ paginaAdmin: page, poolComercial }) => {
        test.setTimeout(60_000);
        await preparar(poolComercial, 2);
        const panel = await abrirMargenes(page, 'propietario');
        await fechas(panel, '2025-01-01');
        for (const dimension of ['producto', 'hora', 'categoria']) {
            await panel.getByLabel('Agrupar por').selectOption(dimension);
            await boton(panel).click();
            await totales(panel, ['2', 'Bs 200.00', 'Bs 86.00', 'Bs 114.00', '57 %']);
        }
    });
});
