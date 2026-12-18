const { test, expect, iniciarAdmin, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'AN' });

test('AN · órdenes, recepción parcial, rechazo, recuperación y cancelación', async ({ page, poolComercial, consultar }) => {
  test.setTimeout(90_000);
  await prepararEnBaseComercial(poolComercial, async cliente => {
    const { rows: [insumo] } = await cliente.query(
      "INSERT INTO insumos (nombre, unidad_medida) VALUES ('Té proveedor E2E', 'gramos') RETURNING id");
    await cliente.query("INSERT INTO presentaciones_stock (insumo_id, nombre, cantidad_base) VALUES ($1, 'Caja', 12)", [insumo.id]);
  });
  const fisico = async () => (await consultar(`
    SELECT stock_actual::float8 AS stock, costo_por_unidad::float8 AS cpp,
      (SELECT count(*)::int FROM movimientos_insumos WHERE tipo = 'compra') AS compras,
      (SELECT count(*)::int FROM movimientos) AS caja
    FROM insumos WHERE nombre = 'Té proveedor E2E'
  `))[0];
  await page.setViewportSize({ width: 390, height: 844 });
  await iniciarAdmin(page, 'admin', '/admin/insumos');
  const panel = page.getByRole('region', { name: 'Órdenes de compra a proveedores' });
  const esAccion = request => request.method() === 'POST' && Boolean(request.headers()['next-action']);
  // Mantener la primera consulta en vuelo para acreditar el estado de carga.
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  const falloListado = async route => {
    if (!esAccion(route.request())) return route.continue();
    await espera;
    await route.abort('failed');
  };
  await page.route('**/admin/insumos', falloListado);
  const consultarOrdenes = panel.getByRole('button', { name: 'Consultar órdenes' });
  await consultarOrdenes.focus();
  await expect(consultarOrdenes).toBeFocused();
  await page.keyboard.press('Enter');
  try {
    await expect(panel.getByRole('status')).toHaveText('Procesando órdenes…');
  } finally {
    liberar();
  }
  await expect(panel.getByRole('alert')).toContainText('respuesta');
  await page.unroute('**/admin/insumos', falloListado);
  await panel.getByRole('button', { name: 'Reintentar listado' }).click();
  await expect(panel.getByText('No hay órdenes de compra.')).toBeVisible();
  await panel.getByRole('button', { name: 'Ocultar órdenes' }).focus();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: 'Actualizar listado' })).toBeFocused();

  async function crear() {
    await panel.getByRole('button', { name: 'Nueva orden' }).click();
    await panel.getByLabel('Proveedor', { exact: true }).fill('Distribuidora E2E');
    await panel.getByLabel('NIT del proveedor (opcional)').fill('00123');
    await panel.getByLabel('Insumo', { exact: true }).selectOption({ label: 'Té proveedor E2E' });
    await panel.getByLabel('Unidad pedida', { exact: true }).selectOption({ label: 'Caja (12 gramos)' });
    await panel.getByLabel('Cantidad pedida').fill('10');
    await panel.getByLabel('Precio acordado por unidad pedida (Bs)').fill('24');
    await panel.getByRole('button', { name: 'Guardar borrador' }).click();
    await expect(panel.getByRole('heading', { name: /Orden #\d+ · Borrador/ })).toBeVisible();
    await panel.getByRole('button', { name: 'Emitir orden internamente' }).click();
    await expect(panel.getByRole('heading', { name: /Orden #\d+ · Emitida/ })).toBeVisible();
  }

  async function recibir(cantidad, costo, contenido) {
    await panel.getByLabel('Cantidad recibida (Caja)').fill(String(cantidad));
    await panel.getByLabel('Costo total real de la entrega (Bs)').fill(String(costo));
    if (contenido) await panel.getByLabel('Contenido real total (gramos, opcional)').fill(contenido);
    await panel.getByRole('button', { name: 'Registrar recepción' }).click();
  }

  await crear();
  expect(await fisico()).toEqual({ stock: 0, cpp: 0, compras: 0, caja: 0 });
  await recibir(4, 96);
  await expect(panel.getByText('Pedido 10 · Recibido 4 · Por recibir 6 · Cancelado 0')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Té proveedor E2E' }).getByText('48 gramos', { exact: true })).toBeVisible();
  expect(await fisico()).toEqual({ stock: 48, cpp: 2, compras: 1, caja: 0 });
  await recibir(7, 168);
  await expect(panel.getByRole('alert')).toContainText('supera el saldo pendiente');
  expect(await fisico()).toEqual({ stock: 48, cpp: 2, compras: 1, caja: 0 });

  // Permitir que la segunda compra se confirme en PostgreSQL y perder solo su respuesta.
  const perderRespuesta = async route => {
    if (!esAccion(route.request())) return route.continue();
    // Chromium resuelve *.localhost, pero el cliente HTTP de Playwright puede
    // necesitar loopback explícito. Conservar Host y sesión del negocio sintético.
    const url = new URL(route.request().url());
    const host = url.host;
    url.hostname = '127.0.0.1';
    try {
      const respuesta = await route.fetch({ url: url.href, headers: { ...await route.request().allHeaders(), host } });
      expect(respuesta.status()).toBe(200);
    } finally {
      await route.abort('connectionreset');
    }
  };
  await page.route('**/admin/insumos', perderRespuesta);
  await recibir(6, 216);
  await expect(panel.getByRole('button', { name: 'Reintentar operación' })).toBeEnabled();
  expect(await fisico()).toEqual({ stock: 120, cpp: 2.6, compras: 2, caja: 0 });
  await page.unroute('**/admin/insumos', perderRespuesta);
  await page.reload();
  await panel.getByRole('button', { name: 'Consultar órdenes' }).click();
  await panel.getByRole('button', { name: 'Reintentar operación' }).click();
  await expect(panel.getByRole('heading', { name: /Orden #\d+ · Recibida/ })).toBeVisible();
  await expect(panel.getByText('Pedido 10 · Recibido 10 · Por recibir 0 · Cancelado 0')).toBeVisible();
  await expect(panel.getByText('Cambio de costo · Acordado Bs 144.00 · Real Bs 216.00')).toBeVisible();
  await expect(panel.getByText('Recepción recuperada. La compra ya estaba registrada.')).toBeVisible();
  expect(await fisico()).toEqual({ stock: 120, cpp: 2.6, compras: 2, caja: 0 });
  expect(await consultar(`SELECT cantidad::float8 AS cantidad FROM movimientos_insumos
    WHERE tipo = 'compra' ORDER BY id`)).toEqual([{ cantidad: 48 }, { cantidad: 72 }]);
  await crear();
  await recibir(4, 91, '45.5');
  await expect(panel.getByText('Cambio de contenido respecto al pedido')).toBeVisible();
  await panel.getByLabel('Motivo de cancelación del saldo').fill('Proveedor sin existencias');
  await panel.getByRole('button', { name: 'Cancelar saldo pendiente' }).click();
  await expect(panel.getByRole('heading', { name: /Orden #\d+ · Cancelada/ })).toBeVisible();
  await expect(panel.getByText('Pedido 10 · Recibido 4 · Por recibir 0 · Cancelado 6')).toBeVisible();
  expect(await fisico()).toEqual({ stock: 165.5, cpp: 2.435045, compras: 3, caja: 0 });
  const cabe = await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().width <= innerWidth);
  expect(cabe).toBe(true);
});
