const { test, expect, iniciarAdmin, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'AO' });

test('AO · precios efectivos, comprobante, corrección y recuperación de consulta', async ({ page, poolComercial, consultar }) => {
  test.setTimeout(90_000);
  await prepararEnBaseComercial(poolComercial, async cliente => {
    await cliente.query("INSERT INTO insumos (nombre, unidad_medida) VALUES ('Harina historial E2E', 'kilos')");
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await iniciarAdmin(page, 'admin', '/admin/insumos');
  const historial = page.getByRole('region', { name: 'Historial de precios por proveedor' });
  const ordenes = page.getByRole('region', { name: 'Órdenes de compra a proveedores' });
  const filas = historial.getByRole('listitem');
  const buscar = historial.getByRole('button', { name: 'Consultar historial' });
  const desde = historial.getByLabel('Desde', { exact: true });
  const hasta = historial.getByLabel('Hasta', { exact: true });
  const error = historial.getByRole('alert');
  const seleccionarInsumo = historial.getByRole('combobox', { name: 'Insumo', exact: true });
  async function elegirInsumo() {
    await expect(seleccionarInsumo).toBeVisible();
    await seleccionarInsumo.selectOption({ label: 'Harina historial E2E' });
  }
  const comprasRegistradas = () => consultar(`
    SELECT m.id, m.movimiento_origen_id, m.cantidad::float8 AS cantidad, m.monto_total_compra::float8 AS total
    FROM movimientos_insumos m JOIN insumos i ON i.id = m.insumo_id
    WHERE i.nombre = 'Harina historial E2E' AND m.tipo = 'compra' ORDER BY m.id
  `);

  await ordenes.getByRole('button', { name: 'Consultar órdenes' }).click();
  await ordenes.getByRole('button', { name: 'Nueva orden' }).click();
  await ordenes.getByLabel('Proveedor', { exact: true }).fill('Distribuidora de harina E2E');
  await ordenes.getByLabel('NIT del proveedor (opcional)').fill('00123');
  await ordenes.getByLabel('Insumo', { exact: true }).selectOption({ label: 'Harina historial E2E' });
  await ordenes.getByLabel('Cantidad pedida').fill('3');
  await ordenes.getByLabel('Precio acordado por unidad pedida (Bs)').fill('8');
  await ordenes.getByRole('button', { name: 'Guardar borrador' }).click();
  await ordenes.getByRole('button', { name: 'Emitir orden internamente' }).click();
  await expect(ordenes.getByRole('heading', { name: /Orden #\d+ · Emitida/ })).toBeVisible();

  // Mantener en vuelo solo la primera consulta del historial y provocar un fallo de red.
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  const falloConsulta = async route => {
    const peticion = route.request();
    if (peticion.method() !== 'POST' || !peticion.headers()['next-action']) return route.continue();
    await espera;
    return route.abort('failed');
  };
  await elegirInsumo();
  await page.route('**/admin/insumos', falloConsulta);
  await buscar.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(hasta).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(buscar).toBeFocused();
  try {
    await page.keyboard.press('Enter');
    await expect(historial.getByRole('status')).toHaveText('Cargando historial de precios…');
  } finally {
    liberar();
  }
  await expect(error).toHaveText('No se pudo consultar el historial de precios.');
  await page.unroute('**/admin/insumos', falloConsulta);
  await historial.getByRole('button', { name: 'Reintentar historial' }).click();
  await expect(historial.getByRole('status')).toHaveText('No hay compras efectivas para los filtros seleccionados.');
  expect(await comprasRegistradas()).toEqual([]);

  async function recibir(cantidad, total, factura = false) {
    await ordenes.getByLabel('Cantidad recibida (kilos)').fill(cantidad);
    await ordenes.getByLabel('Costo total real de la entrega (Bs)').fill(total);
    if (factura) {
      await ordenes.getByRole('checkbox', { name: 'Compra con factura' }).check();
      await ordenes.getByLabel('Número de factura').fill('F-02');
      await ordenes.getByLabel('Fecha de factura').fill('2026-01-02');
      await ordenes.getByLabel('Autorización o CUF').fill('CUF-SINTETICO');
    }
    await ordenes.getByRole('button', { name: 'Registrar recepción' }).click();
  }

  await recibir('2', '20');
  await expect(ordenes.getByRole('heading', { name: /Orden #\d+ · Parcial/ })).toBeVisible();
  await recibir('1', '12', true);
  await expect(ordenes.getByRole('heading', { name: /Orden #\d+ · Recibida/ })).toBeVisible();
  const originales = await comprasRegistradas();
  expect(originales).toMatchObject([{ cantidad: 2, total: 20 }, { cantidad: 1, total: 12 }]);
  const [primera, segunda] = originales;
  const compra = id => filas.filter({ hasText: new RegExp(`Compra #${id} · Versión`) });

  await elegirInsumo();
  await buscar.click();
  await expect(filas).toHaveCount(2);
  await expect(compra(primera.id)).toContainText('Bs 10,00 / kg');
  await expect(compra(primera.id)).toContainText('Sin compra anterior comparable');
  await expect(compra(segunda.id)).toContainText('Bs 12,00 / kg');
  await expect(compra(segunda.id)).toContainText('+2 Bs / kg · +20 %');
  await expect(historial.getByText('Unidad inferida', { exact: false })).toHaveCount(0);
  const comprobante = compra(segunda.id).getByText(`Comprobante de compra #${segunda.id}`, { exact: true });
  await comprobante.focus();
  await page.keyboard.press('Enter');
  await expect(compra(segunda.id).getByText('Factura F-02 · 2026-01-02')).toBeVisible();
  await compra(segunda.id).getByRole('button', { name: /Ver orden #\d+/ }).click();
  await expect(compra(segunda.id).getByText('Precio acordado Bs 8,00 por kilos')).toBeVisible();

  await compra(segunda.id).getByRole('button', { name: /Filtrar proveedor.*NIT 00123/ }).click();
  await expect(historial.getByText(/Proveedor seleccionado.*NIT 00123/)).toBeVisible();
  await expect(filas).toHaveCount(2);
  await desde.fill('2001-01-02');
  await hasta.fill('2001-01-01');
  await buscar.click();
  await expect(error).toHaveText('El intervalo de fechas es inválido.');
  await desde.fill('');
  await buscar.click();
  await expect(historial.getByRole('status')).toHaveText('No hay compras efectivas para los filtros seleccionados.');
  await hasta.fill('');
  await buscar.click();
  await expect(filas).toHaveCount(2);

  await page.getByRole('button', { name: /Historial y Auditoría de Kardex/ }).click();
  async function corregir(id, total) {
    const fila = page.getByRole('row').filter({ has: page.getByRole('cell', { name: `#${id}`, exact: true }) });
    await fila.getByRole('button', { name: 'Corregir digitación' }).click();
    await page.getByLabel('Costo total pagado correcto (Bs):').fill(total);
    await page.getByLabel('Motivo obligatorio:').fill('Importe real comprobado');
    await page.getByRole('button', { name: 'Registrar corrección' }).click();
  }

  await corregir(primera.id, '22');
  await expect(page.getByText(/existe una compra o ajuste de costo posterior\. Corrige/)).toBeVisible();
  expect(await comprasRegistradas()).toEqual(originales);
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await corregir(segunda.id, '14');
  await expect(page.getByRole('heading', { name: `Corregir digitación de compra #${segunda.id}` })).toHaveCount(0);
  await elegirInsumo();
  await buscar.click();
  await expect(filas).toHaveCount(2);
  await expect(compra(segunda.id)).toContainText('Versión 2');
  await expect(compra(segunda.id)).toContainText('Bs 14,00 / kg');
  await expect(compra(segunda.id)).toContainText('+4 Bs / kg · +40 %');
  await comprobante.click();
  await expect(compra(segunda.id).getByText('Factura F-02 · 2026-01-02')).toBeVisible();
  expect(await comprasRegistradas()).toMatchObject([...originales, { movimiento_origen_id: segunda.id, cantidad: 1, total: 14 }]);
  const cabe = await historial.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().width <= innerWidth);
  expect(cabe).toBe(true);
});
