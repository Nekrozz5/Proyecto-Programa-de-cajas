const { test, expect, productos, confirmarVenta } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'AA', viewport: { width: 360, height: 800 } });

test('los atajos del POS respetan la edición, el cobro y la navegación', async ({ page, turno, consultar }) => {
  const teclas = page.keyboard;
  const ayuda = page.getByRole('checkbox', { name: 'Atajos de venta' });
  const buscar = page.getByRole('textbox', { name: 'Buscar producto' });
  const carrito = page.getByRole('heading', { name: 'Detalle del Pedido' });
  const cantidad = page.getByRole('spinbutton', { name: /cantidad/i });
  const cobro = page.getByRole('dialog', { name: 'Cobro y Salida de Cambio' });
  const menu = page.getByRole('button', { name: 'Abrir menú de navegación', exact: true });
  const ventas = () => consultar("SELECT id FROM movimientos WHERE caja_id = $1 AND categoria_contable = 'venta'", [turno.id]);

  const carga = Promise.withResolvers();
  await page.route('**/api/caja', async (ruta) => {
    await carga.promise;
    await ruta.continue();
  });
  try {
    await Promise.all([page.waitForRequest('**/api/caja'), page.reload()]);
    await expect(page.getByText('Cargando módulo de caja...')).toBeVisible();
    await teclas.press('Control+Shift+Digit3');
    await expect(cobro).toHaveCount(0);
  } finally {
    carga.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }

  await expect(ayuda).toBeVisible();
  await expect(page.getByText('El carrito está vacío')).toBeVisible();
  await teclas.press('Control+Shift+Digit3');
  await expect(cobro).toHaveCount(0);

  await teclas.press('Control+Shift+Digit1');
  await expect(buscar).toBeFocused();
  await buscar.fill(productos.efectivo.nombre);
  await teclas.press('Control+Shift+Digit2');
  await expect(buscar).toBeFocused();
  const producto = page.getByRole('button', { name: productos.efectivo.nombre, exact: true });
  await producto.focus();
  await teclas.down('Enter');
  await teclas.down('Enter');
  await teclas.up('Enter');
  await expect(cantidad).toHaveValue('1');

  await cantidad.fill('0');
  await teclas.press('Control+Shift+Digit3');
  await expect(cantidad).toBeFocused();
  await teclas.press('Enter');
  await expect(page.getByText(/Ingresa una cantidad entera mayor a 0/)).toBeVisible();
  await teclas.press('Control+Shift+Digit3');
  await expect(cobro).toHaveCount(0);
  expect(await ventas()).toEqual([]);
  await cantidad.fill('1');
  await teclas.press('Enter');

  await ayuda.focus();
  await teclas.press('Space');
  await expect(ayuda).not.toBeChecked();
  await teclas.press('Control+Shift+Digit3');
  await expect(cobro).toHaveCount(0);
  await teclas.press('Space');
  await expect(ayuda).toBeChecked();
  await ayuda.dispatchEvent('keydown', {
    key: '#', code: 'Digit3', ctrlKey: true, shiftKey: true, isComposing: true
  });
  await expect(cobro).toHaveCount(0);
  await teclas.press('Control+Shift+Digit2');
  await expect(carrito).toBeFocused();

  await teclas.down('Control');
  await teclas.down('Shift');
  await teclas.down('Digit3');
  await expect(cobro).toBeVisible();
  await teclas.down('Digit3');
  await teclas.up('Digit3');
  await teclas.up('Shift');
  await teclas.up('Control');
  await expect(cobro).toHaveCount(1);
  await expect(cobro.getByRole('heading', { name: 'Cobro y Salida de Cambio' })).toBeFocused();
  await teclas.down('Enter');
  await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).focus();
  await teclas.down('Enter');
  await teclas.up('Enter');
  await expect(cobro).toBeVisible();
  await cobro.getByRole('heading', { name: 'Cobro y Salida de Cambio' }).focus();
  await teclas.press('Tab');
  await expect(cobro.getByRole('button', { name: 'Cerrar modal' })).toBeFocused();
  await teclas.down('Escape');
  await expect(cobro).toHaveCount(0);
  await teclas.down('Escape');
  await teclas.up('Escape');
  await expect(carrito).toBeFocused();
  await expect(cantidad).toHaveValue('1');
  expect(await ventas()).toEqual([]);

  await menu.click();
  await page.getByRole('link', { name: /Historial del Turno/ }).click();
  await expect(page).toHaveURL(/\/caja\/movimientos$/);
  await teclas.press('Control+Shift+Digit3');
  await expect(cobro).toHaveCount(0);
  await menu.click();
  await page.getByRole('link', { name: /Punto de Venta/ }).click();
  await expect(page).toHaveURL(/\/caja\/pos$/);
  await page.evaluate(() => {
    window.aperturasPorAtajo = 0;
    document.addEventListener('click', (evento) => {
      if (evento.target.closest('[data-pos-abrir-cobro]')) window.aperturasPorAtajo++;
    });
  });
  await teclas.press('Control+Shift+Digit3');
  await expect(cobro).toHaveCount(1);
  expect(await page.evaluate(() => window.aperturasPorAtajo)).toBe(1);
  const id = await confirmarVenta(page, cobro, 'efectivo', productos.efectivo.precio);
  expect((await ventas()).map((venta) => String(venta.id))).toEqual([id]);
});
