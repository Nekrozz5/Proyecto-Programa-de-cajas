const {
  test, expect, iniciarAdmin, iniciarCajero, vender, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');

function consultarRecetas(consultar) {
  return consultar(`
    SELECT
      (SELECT json_agg(p ORDER BY id)::text FROM productos p) AS productos,
      (SELECT json_agg(r ORDER BY id)::text FROM recetas r) AS recetas,
      (SELECT json_agg(i ORDER BY id)::text FROM insumos i) AS insumos,
      (SELECT json_agg(k ORDER BY id)::text FROM movimientos_insumos k) AS kardex
  `);
}

test.describe('AV · Simulador de recetas', () => {
  test.use({ escenario: 'AV' });

  test('compara, rechaza, recupera y descarta sin escrituras; la venta usa el costo base', async ({
    paginaAdmin, poolComercial, consultar, page, playwright, baseURL,
  }) => {
    await prepararEnBaseComercial(poolComercial, async cliente => {
      await cliente.query(`
        INSERT INTO costos_servicios (tenant_id, usuario_id, nombre, mes, tipo, centavos)
        SELECT tenant_id, id, 'Alquiler', date_trunc('month', now() AT TIME ZONE 'America/La_Paz'), 'fijo', 200000
        FROM usuarios WHERE rol = 'admin' LIMIT 1
      `);
      await cliente.query(`
        UPDATE insumos SET unidad_medida = 'gramos', costo_por_unidad = 0.048000, stock_actual = 1000
        WHERE nombre = 'Insumo Cafe E2E'
      `);
      await cliente.query(`
        UPDATE productos SET precio = 10, costo = 6 WHERE nombre = 'Cafe E2E'
      `);
      await cliente.query(`
        UPDATE recetas SET cantidad_requerida = 125
        WHERE producto_id = (SELECT id FROM productos WHERE nombre = 'Cafe E2E')
      `);
      await cliente.query(`
        UPDATE movimientos_insumos SET cantidad = 1000, stock_resultante = 1000,
          costo_unitario = 0.048, costo_promedio_resultante = 0.048
        WHERE insumo_id = (SELECT id FROM insumos WHERE nombre = 'Insumo Cafe E2E')
      `);
      await cliente.query(`
        INSERT INTO insumos (nombre, unidad_medida, costo_por_unidad)
        VALUES ('Sustituto E2E', 'gramos', 0.06), ('Sin CPP E2E', 'gramos', NULL)
      `);
    });
    const original = await consultarRecetas(consultar);
    await paginaAdmin.setViewportSize({ width: 360, height: 800 });
    await iniciarAdmin(paginaAdmin, 'admin', '/admin/catalogo');
    const abrir = paginaAdmin.getByRole('button', { name: 'Simulador de rentabilidad' });
    await abrir.focus();
    await abrir.press('Enter');
    const simulador = paginaAdmin.getByRole('region', { name: 'Simulador de rentabilidad' });
    const seleccionar = simulador.getByLabel('Producto con receta');
    await expect(seleccionar).toBeVisible();
    await seleccionar.selectOption({ label: 'Cafe E2E' });
    const base = simulador.getByRole('region', { name: 'Escenario base' });
    const alternativo = simulador.getByRole('region', { name: 'Escenario alternativo' });
    await expect(base.getByText('Bs 6.0000', { exact: true })).toBeVisible();
    await simulador.getByLabel('Unidades del negocio').fill('1000');
    await simulador.getByLabel('Margen objetivo (%)').fill('20');
    await expect(base).toContainText('Costo total unitarioBs 8.0000');
    await expect(base).toContainText('Margen con servicios20.00 %');
    await expect(base).toContainText('Precio sugerido al 20 %Bs 10.00');
    await expect(base).toContainText('Punto de equilibrio500 unidades');
    await simulador.getByLabel('Margen objetivo (%)').fill('100');
    await expect(simulador.getByText(/Usa de 0 a 99/)).toBeVisible();
    await simulador.getByLabel('Margen objetivo (%)').fill('30');
    await expect(base).toContainText('Precio sugerido al 30 %Bs 11.43');
    await simulador.getByRole('button', { name: 'Usar ventas del mes' }).click();
    await expect(base.getByText('Costo total unitario')).toBeHidden();
    await expect(base.getByText('40.00 %', { exact: true })).toBeVisible();
    const ingrediente = simulador.getByRole('group', { name: 'Ingrediente 1' });
    const costo = ingrediente.getByLabel('Costo por gramos (Bs)');
    await costo.fill('0.060000');
    await expect(alternativo.getByText('Bs 7.5000', { exact: true })).toBeVisible();
    await expect(alternativo.getByText('25.00 %', { exact: true })).toBeVisible();
    const rendimiento = simulador.getByLabel('Rendimiento (unidades por tanda)');
    await rendimiento.fill('0');
    await expect(alternativo.getByRole('alert')).toContainText('rendimiento');
    await rendimiento.fill('2.5000');
    await expect(alternativo.getByText('Bs 3.0000', { exact: true })).toBeVisible();
    await rendimiento.fill('1');
    const insumo = ingrediente.getByRole('combobox', { name: 'Insumo', exact: true });
    await insumo.selectOption({ label: 'Sin CPP E2E (gramos)' });
    await expect(alternativo.getByRole('alert')).toContainText('Falta costo');
    await insumo.selectOption({ label: 'Sustituto E2E (gramos)' });
    await expect(alternativo.getByText('25.00 %', { exact: true })).toBeVisible();
    await ingrediente.getByLabel('Cantidad (gramos)').fill('100.1250');
    await expect(alternativo.getByText('Bs 6.0075', { exact: true })).toBeVisible();
    await ingrediente.getByLabel('Cantidad (gramos)').fill('125');
    await simulador.getByLabel('Precio alternativo (Bs)').fill('0');
    await expect(alternativo.getByText('No definido', { exact: true })).toBeVisible();
    await expect(alternativo.getByText(/Precio cero:/)).toBeVisible();
    await expect(base.getByText('40.00 %', { exact: true })).toBeVisible();
    const restablecer = simulador.getByRole('button', { name: 'Restablecer escenario' });
    await restablecer.focus();
    await restablecer.press('Enter');
    await expect(alternativo.getByText('40.00 %', { exact: true })).toBeVisible();
    await expect(costo).toHaveValue(/^0\.0480*$/);
    await expect.poll(() => simulador.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const salir = simulador.getByRole('button', { name: 'Salir de la simulación' });
    await salir.focus();
    await salir.press('Enter');
    await expect(seleccionar).toBeFocused();
    await expect(seleccionar).toHaveValue('');
    await seleccionar.selectOption({ label: 'Cafe E2E' });
    await costo.fill('0.09');
    await paginaAdmin.getByRole('button', { name: /Artículos y Catálogo/ }).click();
    await abrir.click();
    await expect(seleccionar).toHaveValue('');
    await paginaAdmin.reload();
    await abrir.click();
    await seleccionar.selectOption({ label: 'Cafe E2E' });
    await expect(alternativo.getByText('40.00 %', { exact: true })).toBeVisible();
    expect(await consultarRecetas(consultar)).toEqual(original);

    await iniciarCajero(page, playwright, baseURL);
    await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100');
    await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
    const id = await vender(page, { nombre: 'Cafe E2E', precio: 10 }, 'efectivo');
    const [detalle] = await consultar('SELECT precio_unitario, costo_unitario FROM detalle_movimientos WHERE movimiento_id = $1', [id]);
    expect(Number(detalle.precio_unitario)).toBe(10);
    expect(Number(detalle.costo_unitario)).toBe(6);
  });
});

test.describe('AW · Catálogo sin recetas', () => {
  test.use({ escenario: 'AW' });

  test('muestra el estado vacío y permite volver a cargar el catálogo', async ({ paginaAdmin, poolComercial }) => {
    await prepararEnBaseComercial(poolComercial, cliente =>
      cliente.query("UPDATE productos SET activo = 0 WHERE tipo_inventario = 'receta'"));
    await iniciarAdmin(paginaAdmin, 'admin', '/admin/catalogo');
    const abrir = paginaAdmin.getByRole('button', { name: 'Simulador de rentabilidad' });
    await abrir.click();
    const simulador = paginaAdmin.getByRole('region', { name: 'Simulador de rentabilidad' });
    await expect(simulador.getByRole('status')).toContainText('No hay productos con receta');
    await prepararEnBaseComercial(poolComercial, cliente =>
      cliente.query("UPDATE productos SET activo = 1 WHERE nombre = 'Cafe E2E'"));
    await simulador.getByRole('button', { name: 'Actualizar catálogo' }).click();
    await expect(simulador.getByLabel('Producto con receta')).toBeVisible();
    await simulador.getByLabel('Producto con receta').selectOption({ label: 'Cafe E2E' });
    await expect(simulador.getByRole('region', { name: 'Escenario base' })).toContainText('Bs 2.5000');
    await expect(simulador.getByRole('region', { name: 'Escenario base' })).toContainText('Precio sugerido sin servicios al 30 % · Bs 3.58');
  });
});
