const { test, expect } = require('@playwright/test');
const { test: comercial, iniciarAdmin, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');

test('compra, merma y conteo de botes de café conservan el stock en gramos', async ({ page }) => {
  await page.goto('/admin/insumos');
  await page.getByPlaceholder('Nombre de usuario').fill('propietario e2e');
  await page.getByPlaceholder('Ingresa tu PIN o contraseña').fill(process.env.POS_E2E_CLAVE);
  await page.getByRole('button', { name: 'Entrar al Panel Admin' }).click();

  const alta = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Registrar Nuevo Material / Insumo' }) });
  await expect(alta).toBeVisible();
  await alta.getByLabel('Nombre del Material, Pieza o Ingrediente:').fill('Café soluble E2E');
  await alta.getByLabel('Unidad de Medida (Sistema Métrico o Unidades):').selectOption('gramos');
  await alta.getByRole('button', { name: 'Crear Material / Insumo' }).click();
  await expect(page.getByText('Material / Insumo "Café soluble E2E" registrado exitosamente.')).toBeVisible();

  const compra = page.locator('section').filter({ has: page.getByRole('heading', { name: /Registrar Compra de Material/ }) });
  await expect(compra.getByLabel('Seleccionar Material / Insumo:')).toContainText('Café soluble E2E');
  await compra.getByLabel('Cómo registrar la cantidad:').selectOption('nueva');
  await compra.getByLabel('Nombre del envase:').fill('Bote Nescafé 170 g');
  await compra.getByLabel(/Contenido nominal/).fill('170');
  await compra.getByLabel('Número de envases cerrados:').fill('1');
  await compra.getByLabel(/Costo Total Pagado por la Compra/).fill('45');
  await expect(compra.getByText('Movimiento físico: 170 gramos')).toBeVisible();
  await compra.getByRole('button', { name: 'Registrar Compra y Actualizar Costos' }).click();

  const inventario = () => page.evaluate(async () => (await fetch('/api/caja')).json());
  await expect.poll(async () => {
    const datos = await inventario();
    return Number(datos.insumos.find((i) => i.nombre === 'Café soluble E2E')?.stock_actual);
  }).toBe(170);
  const datosCompra = await inventario();
  const insumo = datosCompra.insumos.find((i) => i.nombre === 'Café soluble E2E');
  expect(datosCompra.presentacionesStock).toEqual(expect.arrayContaining([
    expect.objectContaining({ insumo_id: insumo.id, nombre: 'Bote Nescafé 170 g', cantidad_base: 170 }),
  ]));
  expect(datosCompra.kardexDetallado.kardexInsumos).toEqual(expect.arrayContaining([
    expect.objectContaining({
      insumo_id: insumo.id,
      tipo: 'compra',
      cantidad: 170,
      cantidad_presentaciones: 1,
      factor_base_snapshot: 170,
      nombre_presentacion_snapshot: 'Bote Nescafé 170 g',
      monto_total: 45,
    }),
  ]));

  const merma = page.locator('section').filter({ has: page.getByRole('heading', { name: /Registrar Merma \/ Desperdicio/ }) });
  await merma.getByLabel('Cómo registrar la cantidad:').selectOption('existente');
  await merma.getByLabel('Presentación:').selectOption({ label: 'Bote Nescafé 170 g (170 gramos)' });
  await merma.getByLabel('Número de envases cerrados:').fill('1');
  await merma.getByLabel('Motivo de Merma (Obligatorio):').fill('Bote derramado');
  await expect(merma.getByText('Movimiento físico: 170 gramos')).toBeVisible();
  await merma.getByRole('button', { name: 'Dar de Baja' }).click();
  await merma.getByRole('button', { name: 'Confirmar (-170)' }).click();

  await expect.poll(async () => {
    const datos = await inventario();
    return Number(datos.insumos.find((i) => i.id === insumo.id)?.stock_actual);
  }).toBe(0);

  const conteo = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Conteo físico de insumos' }) });
  await expect(conteo).toBeVisible();
  await conteo.getByLabel('Presentación de envases cerrados:').selectOption({ label: 'Bote Nescafé 170 g (170 gramos)' });
  await conteo.getByLabel('Envases cerrados (enteros):').fill('2');
  await conteo.getByLabel('Cantidad suelta (gramos):').fill('35');
  await conteo.getByLabel('Motivo del conteo:').fill('Conteo físico de cierre');
  await expect(conteo.getByText(/Conteo: 375 gramos/)).toBeVisible();
  await conteo.getByRole('button', { name: 'Registrar conteo' }).click();

  await expect.poll(async () => {
    const datos = await inventario();
    return Number(datos.insumos.find((i) => i.id === insumo.id)?.stock_actual);
  }).toBe(375);
  const datosConteo = await inventario();
  expect(datosConteo.kardexDetallado.kardexInsumos).toEqual(expect.arrayContaining([
    expect.objectContaining({
      insumo_id: insumo.id,
      tipo: 'ajuste',
      cantidad: 375,
      conteo_envases_cerrados: 2,
      conteo_sueltos_base: 35,
      conteo_factor_base_snapshot: 170,
      stock_resultante: 375,
    }),
  ]));

  await page.getByRole('button', { name: /Desplegar Kardex/ }).click();
  const kardex = page.locator('section').filter({ has: page.getByRole('heading', { name: /Kardex Cronológico/ }) });
  const filas = kardex.locator('tbody tr');
  await kardex.getByLabel('Insumo del Kardex').selectOption(String(insumo.id));
  await kardex.getByLabel('Tipo de movimiento').selectOption('compra');
  await expect(filas).toHaveCount(1);
  await expect(filas).toContainText('COMPRA');
  await expect(filas).toContainText('Café soluble E2E');
  await kardex.getByLabel('Registro hasta').fill('2001-01-01');
  await expect(kardex.getByText('No hay movimientos para estos filtros.')).toBeVisible();
  await kardex.getByLabel('Registro desde').fill('2001-01-02');
  await expect(kardex.getByRole('alert')).toContainText('La fecha inicial');
  await kardex.getByRole('button', { name: 'Limpiar filtros' }).click();
  await expect(filas.filter({ hasText: 'Bote derramado' })).toHaveCount(1);
  await expect(filas.filter({ hasText: 'Conteo físico de cierre' })).toHaveCount(1);
});

comercial.describe('Kardex histórico', () => {
  comercial.use({ escenario: 'CH' });

  comercial('CH · localizar una compra de hace meses tras 151 mermas a 390 px', async ({ page, poolComercial }) => {
    const insumo = 'Pulpa congelada E2E';
    await prepararEnBaseComercial(poolComercial, async cliente => {
      const { rows: [{ id }] } = await cliente.query(
        "INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ($1, 'gramos', 49, 1) RETURNING id",
        [insumo]
      );
      await cliente.query(`INSERT INTO movimientos_insumos
        (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante,
         fecha_hora, con_factura, fecha_factura, motivo)
        VALUES ($1, 'compra', 200, 200, 1, 1, '2026-01-05 03:30:00+00', 1, '2026-01-02', 'Compra de verano')`, [id]);
      await cliente.query(`INSERT INTO movimientos_insumos
        (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante, fecha_hora, motivo)
        SELECT $1, 'merma', 1, 200 - n, 1, 1, TIMESTAMPTZ '2026-01-05 12:00:00+00' + n * INTERVAL '1 day', 'Merma ' || n
        FROM generate_series(1, 151) AS n ORDER BY n`, [id]);
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await iniciarAdmin(page, 'admin', '/admin/insumos');
    await page.getByRole('button', { name: /Desplegar Kardex/ }).click();
    const historial = page.getByRole('region', { name: 'Kardex Cronológico de Materiales e Insumos' });
    const filas = historial.locator('tbody tr');
    await historial.getByLabel('Insumo del Kardex').selectOption({ label: insumo });
    await expect(filas).toHaveCount(150);
    await expect(filas.last()).toContainText('Merma 2');
    await historial.getByRole('button', { name: 'Más antiguos' }).click();
    await expect(filas).toHaveCount(2);
    await expect(filas.first()).toContainText('Merma 1');
    await expect(filas.last()).toContainText('Compra de verano');
    await historial.getByRole('button', { name: 'Más recientes' }).click();
    await expect(filas).toHaveCount(150);
    await historial.getByLabel('Tipo de movimiento').selectOption('compra');
    await expect(filas).toHaveCount(1);
    await expect(filas).toContainText('2026-01-04 23:30:00');
    await expect(filas).toContainText('Factura del 2026-01-02');
    await expect(historial.getByRole('navigation')).toHaveCount(0);
    expect(await historial.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
});
