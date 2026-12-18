const sharp = require('sharp');
const { test, expect, iniciarAdmin, apiNavegador } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');

test.use({ escenario: 'AP' });

async function registrarCompra(page) {
  await iniciarAdmin(page, 'admin', '/admin/insumos');
  const formulario = page.locator('form').filter({ has: page.getByLabel('Seleccionar Material / Insumo:') });
  await formulario.getByLabel('Seleccionar Material / Insumo:').selectOption({ label: 'Insumo Jugo E2E (Stock: 1 unidades)' });
  await formulario.getByLabel('NIT Proveedor (Opcional):').fill('123456');
  await formulario.getByLabel('N° Factura (Opcional):').fill('FOTO-E2E-7');
  await formulario.getByLabel('Cantidad en unidades:', { exact: true }).fill('2');
  await formulario.getByLabel('Costo Total Pagado por la Compra (Bs):').fill('20');
  await formulario.getByRole('button', { name: 'Registrar Compra y Actualizar Costos' }).click();
  const confirmacion = page.getByText(/Para adjuntar fotos, abre la compra #\d+ en Kardex\./);
  await expect(confirmacion).toBeVisible();
  const id = Number((await confirmacion.textContent()).match(/compra #(\d+) en Kardex/)[1]);
  await page.getByRole('button', { name: /Desplegar Kardex/ }).press('Enter');
  const fotos = page.getByRole('button', { name: `Fotos de la compra #${id}`, exact: true });
  await expect(fotos).toBeVisible();
  return { fotos, id };
}

test('AP · Fotos privadas desde la compra, pérdida de respuesta y reintento sin duplicados', async ({
  page, browser, baseURL, consultar,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { fotos, id } = await registrarCompra(page);
  const ruta = `/api/adjuntos?compraId=${id}`;
  const coincideLista = url => url.pathname + url.search === ruta;
  const dialogo = page.getByRole('dialog', { name: `Fotos de la compra #${id}` });
  const png = await sharp({ create: { width: 24, height: 12, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const compras = () => consultar(`
    SELECT m.id::int, cantidad::int, monto_total_compra::int, con_factura, nro_factura_compra,
           datos_fiscales_pendientes, fecha_factura, stock_actual::int,
           costo_por_unidad::numeric(12, 6)::text AS cpp
    FROM movimientos_insumos m JOIN insumos i ON i.id = m.insumo_id WHERE m.tipo = 'compra'
  `);
  const adjuntos = () => consultar('SELECT id FROM adjuntos_compra WHERE compra_id = $1', [id]);
  const compraOriginal = await compras();
  expect(compraOriginal).toEqual([{
    id, cantidad: 2, monto_total_compra: 20, con_factura: 1, nro_factura_compra: 'FOTO-E2E-7',
    datos_fiscales_pendientes: true, fecha_factura: null, stock_actual: 3, cpp: '7.500000',
  }]);

  const consultaPendiente = Promise.withResolvers();
  const interrumpirConsulta = Promise.withResolvers();
  await page.route(coincideLista, async route => {
    consultaPendiente.resolve();
    await interrumpirConsulta.promise;
    await route.abort('connectionreset');
  });
  await fotos.press('Enter');
  await consultaPendiente.promise;
  try {
    await expect(dialogo.getByRole('status')).toHaveText('Cargando fotos…');
  } finally {
    interrumpirConsulta.resolve();
  }
  await expect(dialogo.getByRole('alert')).toContainText('No se pudieron consultar las fotos.');
  await page.unroute(coincideLista);
  await dialogo.getByRole('button', { name: 'Reintentar consulta' }).press('Enter');
  await expect(dialogo.getByText('Esta compra todavía no tiene fotos.')).toBeVisible();

  const selector = dialogo.getByLabel('Seleccionar foto', { exact: true });
  const camara = dialogo.getByLabel('Tomar foto', { exact: true });
  await expect(camara).toHaveAttribute('capture', 'environment');
  await selector.press('Tab');
  await expect(camara).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(selector).toBeFocused();
  await selector.setInputFiles({ name: 'grande.png', mimeType: 'image/png', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) });
  await expect(dialogo.getByRole('alert')).toHaveText('Selecciona una foto JPEG o PNG de hasta 5 MiB.');
  const foto = { name: 'sintetica.png', mimeType: 'image/png', buffer: png };
  await selector.setInputFiles(foto);
  await expect(dialogo.getByRole('img', { name: 'Vista previa de la foto' })).toBeVisible();
  await expect(await adjuntos()).toEqual([]);

  const primeraRespuesta = Promise.withResolvers();
  const perderRespuesta = Promise.withResolvers();
  await page.route(coincideLista, async route => {
    const destino = new URL(route.request().url());
    const host = destino.host;
    destino.hostname = '127.0.0.1';
    try {
      const headers = await route.request().allHeaders();
      const respuesta = await route.fetch({ url: destino.href, headers: { ...headers, host } });
      primeraRespuesta.resolve({ status: respuesta.status(), datos: await respuesta.json() });
      await perderRespuesta.promise;
    } catch (error) {
      primeraRespuesta.reject(error);
    } finally {
      await route.abort('connectionreset');
    }
  }, { times: 1 });
  await dialogo.getByRole('button', { name: 'Guardar foto' }).press('Enter');
  let fotoId;
  try {
    const { status, datos } = await primeraRespuesta.promise;
    expect(status).toBe(201);
    fotoId = datos.data.adjunto.id;
    await expect(dialogo.getByText('Guardando foto…')).toBeVisible();
    expect(await adjuntos()).toEqual([{ id: fotoId }]);
  } finally {
    perderRespuesta.resolve();
  }
  await expect(dialogo.getByRole('alert')).toContainText('La compra sigue guardada. Puedes reintentar la foto.');
  await expect(dialogo.getByRole('img', { name: 'Vista previa de la foto' })).toBeVisible();
  const [reintento] = await Promise.all([
    page.waitForResponse(respuesta => coincideLista(new URL(respuesta.url())) && respuesta.request().method() === 'POST'),
    dialogo.getByRole('button', { name: 'Reintentar foto' }).press('Enter'),
  ]);
  expect(reintento.status()).toBe(200);
  expect((await reintento.json()).data).toMatchObject({ adjunto: { id: fotoId }, repetido: true });
  await expect(dialogo.getByText('La foto ya estaba guardada.')).toBeVisible();
  const guardada = dialogo.getByRole('img', { name: 'Foto guardada 1' });
  await expect(guardada).toBeVisible();
  await expect(guardada).toHaveJSProperty('naturalWidth', 24);
  expect(await dialogo.evaluate(elemento => elemento.scrollWidth <= elemento.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialogo).toBeHidden();
  await expect(fotos).toBeFocused();

  const rechazos = await page.evaluate(async url => {
    const resultados = [];
    for (const body of ['Esto no es una imagen', new Uint8Array(5 * 1024 * 1024 + 1)]) {
      const respuesta = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', 'X-Adjunto-Compra': '1' },
        body,
      });
      resultados.push([respuesta.status, (await respuesta.json()).codigo]);
    }
    return resultados;
  }, ruta);
  expect(rechazos).toEqual([[415, 'FORMATO_INVALIDO'], [413, 'TAMANO_EXCEDIDO']]);
  expect(await adjuntos()).toEqual([{ id: fotoId }]);
  expect(await compras()).toEqual(compraOriginal);

  await page.reload();
  await page.getByRole('button', { name: /Desplegar Kardex/ }).press('Enter');
  const desdeKardex = page.getByRole('button', { name: `Fotos de la compra #${id}`, exact: true });
  await desdeKardex.press('Enter');
  await expect(guardada).toHaveJSProperty('naturalWidth', 24);
  await expect(dialogo.getByRole('link', { name: /Abrir foto 1/ })).toHaveAttribute('href', ruta + '&id=' + fotoId);

  const segundoHost = new URL(baseURL);
  segundoHost.hostname = `${escenarios.AQ}.localhost`;
  const otroContexto = await browser.newContext({ baseURL: segundoHost.href });
  try {
    const otraPagina = await otroContexto.newPage();
    const otraCompra = await registrarCompra(otraPagina);
    expect(otraCompra.id).toBe(id);
    await otraCompra.fotos.click();
    await expect(otraPagina.getByText('Esta compra todavía no tiene fotos.')).toBeVisible();
    const ajeno = await apiNavegador(otraPagina, ruta + '&id=' + fotoId);
    expect(ajeno).toMatchObject({ status: 404, datos: { codigo: 'ADJUNTO_NO_ENCONTRADO' } });
  } finally {
    await otroContexto.close();
  }
});
