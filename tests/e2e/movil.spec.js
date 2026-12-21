const { test, expect, iniciarAdmin, vender, productos } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'BB' });

async function comprobarAncho(page, ancho) {
  await page.setViewportSize({ width: ancho, height: 780 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(ancho);
}

test('propietario consulta los mismos importes en escritorio y celular y recupera una lectura fallida', async ({ page, turno, paginaAdmin: admin }) => {
  await iniciarAdmin(admin, 'propietario', '/admin/resumen');
  const resumen = admin.getByRole('region', { name: 'Periodo del resumen' });
  await expect(resumen.getByText('Sin ventas cobradas en el turno.')).toBeVisible();
  await vender(page, productos.efectivo, 'efectivo', { recibido: 30, cambio: 5 });
  await page.goto('/admin/resumen');
  await expect(page.getByRole('heading', { name: 'Acceso Administrativo' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Resumen del turno' })).toBeHidden();
  await resumen.getByRole('button', { name: 'Actualizar resumen' }).click();
  await expect(admin.getByText('Bs 25.00', { exact: true }).first()).toBeVisible();
  for (const ancho of [320, 360, 390]) {
    await comprobarAncho(admin, ancho);
    await expect(resumen).toContainText(`Turno #${turno.id}`);
    await expect(admin.getByText('Bs 25.00', { exact: true }).first()).toBeVisible();
  }
  await admin.getByText('Ver datos del gráfico', { exact: true }).first().click();
  await expect(admin.locator('details[open]')).toBeVisible();
  const menu = admin.getByRole('button', { name: 'Abrir menú de navegación', exact: true });
  await menu.press('Enter');
  await expect(admin.getByRole('button', { name: 'Cerrar menú (Esc)' })).toBeFocused();
  await admin.keyboard.press('Escape');
  await expect(menu).toBeFocused();

  await admin.route('**/api/caja', route => route.abort());
  await resumen.getByRole('button', { name: 'Actualizar resumen' }).click();
  await expect(admin.getByRole('button', { name: 'Reintentar', exact: true })).toBeVisible();
  await expect(resumen).toBeHidden();
  await admin.unrouteAll({ behavior: 'wait' });
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  await admin.route('**/api/caja', async route => {
    await espera;
    await route.continue();
  });
  try {
    await Promise.all([
      admin.waitForRequest('**/api/caja'),
      admin.getByRole('button', { name: 'Reintentar', exact: true }).click(),
    ]);
    await expect(admin.getByText('Cargando Panel de Administración...')).toBeVisible();
  } finally {
    liberar();
    await admin.unrouteAll({ behavior: 'wait' });
  }
  await expect(resumen).toBeVisible();
  await expect(admin.getByText('Bs 25.00', { exact: true }).first()).toBeVisible();

  await admin.setViewportSize({ width: 1280, height: 900 });
  await resumen.getByRole('link', { name: 'Comparar canales y márgenes' }).click();
  await admin.getByRole('button', { name: /Comparación de ventas/ }).press('Enter');
  const comparacion = admin.getByRole('region', { name: 'Resultados de comparación' });
  await admin.getByLabel('Canal de venta').selectOption('local');
  await admin.getByRole('button', { name: 'Comparar', exact: true }).click();
  await expect(comparacion.getByRole('region', { name: 'Ventas netas', exact: true })).toContainText('Bs 25.00');
  const netas = comparacion.getByRole('region', { name: 'Ventas netas', exact: true });
  const escritorio = await netas.innerText();
  for (const ancho of [320, 360, 390]) {
    await comprobarAncho(admin, ancho);
    await admin.getByRole('button', { name: 'Comparar', exact: true }).press('Enter');
    await expect.poll(() => netas.innerText()).toBe(escritorio);
    await comprobarAncho(admin, ancho);
  }
  let liberarComparacion;
  const esperaComparacion = new Promise(resolve => { liberarComparacion = resolve; });
  const retener = async route => {
    if (route.request().method() === 'POST' && route.request().headers()['next-action']) {
      await esperaComparacion;
    }
    await route.continue();
  };
  await admin.route('**/admin/inteligencia', retener);
  try {
    await admin.getByRole('button', { name: 'Comparar', exact: true }).press('Enter');
    await expect(admin.getByText('Cargando comparación de ventas…')).toBeVisible();
    await admin.getByLabel('Canal de venta').selectOption('mototaxi');
    await expect(comparacion).toBeHidden();
    await admin.getByRole('button', { name: 'Comparar', exact: true }).press('Enter');
  } finally {
    liberarComparacion();
    await admin.unrouteAll({ behavior: 'wait' });
  }
  await expect(comparacion.getByRole('region', { name: 'Ventas netas', exact: true })).toContainText('Bs 0.00');
  await expect(comparacion.getByText('Sin ventas ni devoluciones en ambos periodos.')).toBeVisible();

  await admin.setViewportSize({ width: 1280, height: 900 });
  await admin.getByRole('button', { name: 'Rentabilidad por dimensión' }).press('Enter');
  await admin.getByLabel('Canal de venta').selectOption('local');
  await admin.getByRole('button', { name: 'Consultar rentabilidad' }).click();
  const rentabilidad = admin.getByRole('region', { name: 'Resultados de rentabilidad' });
  await expect(rentabilidad.getByLabel('Totales del periodo')).toContainText('Bs 25.00');
  const totales = await rentabilidad.getByLabel('Totales del periodo').innerText();
  for (const ancho of [320, 360, 390]) {
    await comprobarAncho(admin, ancho);
    await admin.getByRole('button', { name: 'Consultar rentabilidad' }).press('Enter');
    await expect.poll(() => rentabilidad.getByLabel('Totales del periodo').innerText()).toBe(totales);
    await comprobarAncho(admin, ancho);
  }
});
