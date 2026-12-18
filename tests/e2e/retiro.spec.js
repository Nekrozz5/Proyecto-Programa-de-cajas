const { test, expect, productos, consultarStock, consultarPagos, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');
const { consultarEstadoComercial } = require('./helpers/datos-comerciales');

test.use({ escenario: 'AM' });

const boton = (vista, name) => vista.getByRole('button', { name, exact: true });
const pedidos = consultar => consultar(`SELECT referencia, estado, version, venta_id, total_estimado::numeric(12,2)::text AS total_estimado,
  to_char(inicio AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD HH24:MI') AS inicio FROM pedidos_retiro ORDER BY inicio`);

async function reservar(agenda, producto, cantidad, dia, desde, hasta, opcion) {
  await boton(agenda, 'Nuevo pedido').click();
  await agenda.getByLabel('Producto', { exact: true }).selectOption({ label: `${producto.nombre} · Bs ${producto.precio.toFixed(2)}` });
  await agenda.getByLabel('Cantidad', { exact: true }).fill(cantidad);
  if (opcion) await agenda.getByLabel(opcion).check();
  await boton(agenda, 'Añadir artículo').click();
  await agenda.getByLabel('Fecha de retiro').fill(dia);
  await agenda.getByLabel('Desde', { exact: true }).fill(desde);
  await agenda.getByLabel('Hasta', { exact: true }).fill(hasta);
  await boton(agenda, 'Confirmar reserva').click();
  await expect(agenda.getByRole('heading', { name: /· Reservado$/ })).toBeVisible();
}

test('AM · Agenda local, reserva, cancelación, cotización, faltante y recuperación única', async ({
  page, turno, consultar, poolComercial, fijarPrecio,
}) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
    INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño', 1);
    INSERT INTO producto_grupos_modificadores (producto_id, grupo_id)
      SELECT p.id, g.id FROM productos p, grupos_modificadores g WHERE p.nombre = 'Cafe E2E';
    INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional)
      SELECT id, 'Grande', 1.50 FROM grupos_modificadores;
  `));
  await page.reload();
  await page.setViewportSize({ width: 360, height: 720 });
  const abrir = boton(page, 'Pedidos para recoger');
  const agenda = page.getByRole('dialog', { name: 'Pedidos para recoger' });
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  const cortar = async ruta => {
    if (!ruta.request().headers()['next-action']) return ruta.continue();
    await espera;
    await ruta.abort();
  };
  await page.route('**/caja/pos', cortar);
  await abrir.press('Enter');
  try {
    await expect(agenda.getByRole('status')).toContainText('Cargando pedido');
    await expect(agenda.getByRole('heading')).toBeFocused();
  } finally { liberar(); }
  await expect(agenda.getByRole('alert')).toContainText('No se pudo consultar');
  await page.unroute('**/caja/pos', cortar);
  await boton(agenda, 'Consultar agenda').press('Enter');
  await expect(agenda.getByRole('status')).toContainText('No hay pedidos para este día');
  expect(await agenda.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(abrir).toBeFocused();
  await abrir.press('Enter');
  await expect(agenda.getByRole('status')).toContainText('No hay pedidos');

  const inicial = await consultarEstadoComercial(consultar);
  await reservar(agenda, productos.efectivo, '2', '2096-02-29', '23:20', '23:50', /Grande/);
  const [original] = await pedidos(consultar);
  expect(original).toMatchObject({ estado: 'reservado', version: 1, venta_id: null, total_estimado: '53.00', inicio: '2096-02-29 23:20' });
  expect(await consultarEstadoComercial(consultar)).toEqual(inicial);
  await agenda.getByLabel('Fecha de retiro').fill('2096-03-01');
  await agenda.getByLabel('Desde', { exact: true }).fill('00:05');
  await agenda.getByLabel('Hasta', { exact: true }).fill('00:30');
  await boton(agenda, 'Reprogramar retiro').click();
  await expect(agenda.getByText('2096-03-01 · 00:05–00:30 · Pendiente')).toBeVisible();
  expect((await pedidos(consultar))[0]).toMatchObject({ version: 2, inicio: '2096-03-01 00:05' });
  await boton(agenda, 'Volver a la agenda').click();
  await expect(boton(agenda, `Recuperar ${original.referencia}`)).toBeVisible();
  await agenda.getByLabel('Día de agenda').fill('2096-02-29');
  await boton(agenda, 'Consultar agenda').click();
  await expect(agenda.getByRole('status').filter({ hasText: 'No hay pedidos' })).toBeVisible();
  await agenda.getByLabel('Referencia', { exact: true }).fill(original.referencia.toLowerCase());
  await boton(agenda, 'Buscar por referencia').click();
  await expect(agenda.getByText('Reserva · Bs 53.00')).toBeVisible();
  await boton(agenda, 'Marcar listo para retirar').click();
  await expect(agenda.getByRole('heading', { name: /Listo para retirar$/ })).toBeVisible();

  await fijarPrecio(productos.efectivo, 26);
  // El servidor rechaza el cobro de la cotización anterior aunque la UI todavía la muestre.
  await boton(agenda, 'Confirmar cobro de retiro').click();
  await expect(agenda.getByRole('alert')).toContainText('La cotización cambió');
  expect((await pedidos(consultar))[0]).toMatchObject({ estado: 'listo', venta_id: null });
  expect(await consultarStock(consultar, productos.efectivo)).toBe(10);
  await prepararEnBaseComercial(poolComercial, cliente => cliente.query('UPDATE insumos SET stock_actual = 0 WHERE nombre = $1', [productos.efectivo.insumo]));
  await boton(agenda, 'Actualizar pedido').click();
  await expect(agenda.getByRole('alert')).toContainText('Stock insuficiente');
  await expect(boton(agenda, 'Confirmar cobro de retiro')).toHaveCount(0);
  await prepararEnBaseComercial(poolComercial, cliente => cliente.query('UPDATE insumos SET stock_actual = 10 WHERE nombre = $1', [productos.efectivo.insumo]));
  await boton(agenda, 'Actualizar pedido').click();
  await expect(agenda.getByText('Catálogo vigente · Bs 55.00')).toBeVisible();
  expect(await agenda.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(boton(agenda, 'Confirmar cobro de retiro')).toBeDisabled();
  await agenda.getByLabel('Acepto los cambios del catálogo y el total vigente.').check();
  await agenda.getByLabel('Medio de pago').selectOption('mixto');
  await agenda.getByLabel('Parte en efectivo (Bs)').fill('35');
  await agenda.getByLabel('Efectivo recibido (opcional)').fill('40');
  await expect(agenda.getByText('Efectivo Bs 35.00 · QR Bs 20.00 · Cambio Bs 5.00')).toBeVisible();
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (url, opciones) => {
      if (!new Headers(opciones?.headers).has('next-action')) return original(url, opciones);
      window.fetch = original;
      const respuesta = await original(url, opciones);
      await respuesta.arrayBuffer();
      throw new TypeError('Respuesta perdida en la prueba');
    };
  });
  await boton(agenda, 'Confirmar cobro de retiro').click();
  await expect(agenda.getByRole('alert')).toContainText('Resultado sin confirmar');
  const [retirado] = await pedidos(consultar);
  expect(retirado).toMatchObject({ estado: 'retirado', version: 4 });
  await page.reload();
  await boton(page, 'Recuperar operación de retiro').click();
  await boton(agenda, 'Recuperar resultado').click();
  await expect(agenda.getByRole('status').filter({ hasText: 'Registro recuperado' })).toContainText('Cambio Bs 5.00');
  await expect(agenda.getByRole('heading', { name: /· Retirado$/ })).toBeVisible();
  expect(await pedidos(consultar)).toEqual([retirado]);
  expect(await consultarPagos(consultar, retirado.venta_id)).toEqual([
    { metodo_pago: 'efectivo', monto: '35.00' }, { metodo_pago: 'qr', monto: '20.00' },
  ]);
  expect(await consultarStock(consultar, productos.efectivo)).toBe(8);
  expect(await consultar("SELECT id FROM movimientos WHERE categoria_contable = 'venta'")).toHaveLength(1);
  expect(await consultar("SELECT id FROM movimientos_insumos WHERE tipo = 'consumo_venta'")).toHaveLength(1);

  await boton(agenda, 'Volver a la agenda').click();
  await reservar(agenda, productos.qr, '2', '2096-03-01', '10:00', '10:30');
  await agenda.getByLabel('Motivo de cancelación').fill('Cambio de planes');
  await boton(agenda, 'Cancelar pedido').click();
  await expect(agenda.getByRole('heading', { name: /· Cancelado$/ })).toBeVisible();
  await expect(boton(agenda, 'Confirmar cobro de retiro')).toHaveCount(0);
  expect(await consultar("SELECT motivo FROM operaciones_retiro WHERE tipo = 'cancelar'")).toEqual([{ motivo: 'Cambio de planes' }]);
  expect(await consultarStock(consultar, productos.qr)).toBe(1);
  expect(await consultar("SELECT id FROM movimientos WHERE categoria_contable = 'venta'")).toHaveLength(1);
  await boton(agenda, 'Cerrar agenda').click();
  await expect(abrir).toBeFocused();
});
