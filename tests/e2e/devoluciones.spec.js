const {
  test, expect, iniciarAdmin, elegirProducto, abrirCobro, confirmarVenta, productos,
  consultarPagos, consultarStock, filaMovimiento, cerrarTurno, consultarArqueo, vender, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');

test.use({ escenario: 'AD' });

test('AD · devolución mixta por unidad, rechazo y recuperación sin doble egreso', async ({
  page, consultar, fijarPrecio,
}) => {
  test.setTimeout(120_000);
  await fijarPrecio(productos.mixto, 4);
  await iniciarAdmin(page);
  await page.goto('/caja/pos');
  await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100');
  await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
  for (let i = 0; i < 3; i++) await elegirProducto(page, productos.mixto);
  const cobro = await abrirCobro(page, 12);
  await cobro.getByLabel(/Descuento/).first().fill('2');
  await cobro.getByLabel(/Motivo/).first().fill('Promoción');
  await cobro.getByRole('button', { name: 'Mixto', exact: true }).click();
  await cobro.getByLabel('Parte en Efectivo (Bs):').fill('4');
  const ventaId = await confirmarVenta(page, cobro, 'mixto', 10);
  await page.goto('/caja/movimientos');
  const abrir = filaMovimiento(page, ventaId).getByRole('button', { name: 'Devolver' });
  await expect(abrir).toBeVisible();
  await page.setViewportSize({ width: 360, height: 720 });
  const panel = page.getByRole('dialog', { name: `Devolución · Venta #${ventaId}` });
  const cantidad = panel.getByLabel(/Cantidad de Sandwich/);
  const motivo = panel.getByLabel(/Motivo de devolución/);
  const previsualizar = panel.getByRole('button', { name: 'Previsualizar reembolso' });
  const autorizar = panel.getByRole('button', { name: 'Autorizar devolución' });
  const sinDesborde = async () => expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

  // Detener solo la primera consulta y comprobar carga y recuperación.
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  await page.route('**/caja/movimientos', async ruta => {
    await espera;
    await ruta.abort();
  }, { times: 1 });
  await abrir.press('Enter');
  await expect(panel.getByText('Consultando saldo…')).toBeVisible();
  liberar();
  await expect(panel.getByRole('alert')).toContainText('No se pudo consultar');
  await panel.getByRole('button', { name: 'Reintentar consulta' }).click();
  await expect(cantidad).toBeVisible();
  await sinDesborde();
  await page.keyboard.press('Escape');
  await expect(abrir).toBeFocused();
  await abrir.press('Enter');
  await cantidad.fill('4');
  await motivo.fill('  ab ');
  await expect(previsualizar).toBeDisabled();
  await motivo.fill('Cambio solicitado');
  await previsualizar.press('Enter');
  await expect(panel.getByRole('alert')).toContainText('supera el saldo');
  await expect(autorizar).toHaveCount(0);
  expect(await consultar('SELECT movimiento_id FROM devoluciones')).toHaveLength(0);

  for (const [i, [total, efectivo, saldo, stock]] of [
    ['3.33', '1.33', '6.67', 8], ['3.34', '1.34', '3.33', 8], ['3.33', '1.33', '0.00', 9],
  ].entries()) {
    if (i > 0) await abrir.press('Enter');
    await expect(panel.getByText(new RegExp(`Disponible ${3 - i} de 3`))).toBeVisible();
    await cantidad.fill('1');
    if (i !== 1) {
      await cantidad.press('Tab');
      await expect(panel.getByRole('checkbox')).toBeFocused();
      await page.keyboard.press('Space');
    }
    await motivo.fill('Cambio solicitado');
    await previsualizar.press('Enter');
    await expect(panel).toContainText(`Reembolso de Bs ${total}`);
    await expect(panel).toContainText(`Efectivo · Bs ${efectivo}`);
    await expect(panel).toContainText('QR · Bs 2.00');
    await expect(panel).toContainText(i === 1 ? 'Sin reposición' : 'Con reposición');
    await sinDesborde();
    if (i === 0) {
      // Consumir la respuesta real y perderla antes de que la reciba React.
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (...args) => {
          const respuesta = await original(...args);
          if (new URL(respuesta.url).pathname === '/caja/movimientos' &&
              respuesta.headers.get('content-type')?.includes('text/x-component') &&
              (await respuesta.clone().text()).includes('registrada_internamente')) {
            window.fetch = original;
            throw new TypeError('Respuesta perdida en prueba');
          }
          return respuesta;
        };
      });
    }
    await autorizar.press('Enter');
    if (i === 0) {
      await expect(panel.getByRole('alert')).toContainText('Resultado incierto');
      await expect(autorizar).toHaveCount(0);
      expect(await consultar('SELECT movimiento_id FROM devoluciones')).toHaveLength(1);
      await panel.getByRole('button', { name: 'Recuperar resultado' }).press('Enter');
      await expect(panel).toContainText('Resultado recuperado. No vuelvas a entregar dinero.');
    }
    await expect(panel).toContainText('QR sin confirmación externa');
    await expect(panel).toContainText(`Saldo restante de Bs ${saldo}`);
    await sinDesborde();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    const salidas = await consultar(`
      SELECT d.movimiento_id, d.rol_autorizante, l.reponer, l.neto::text
      FROM devoluciones d JOIN devoluciones_detalle l USING (movimiento_id)
      WHERE d.venta_id = $1 ORDER BY d.movimiento_id
    `, [ventaId]);
    expect(salidas).toHaveLength(i + 1);
    const salida = salidas.at(-1);
    expect(salida).toMatchObject({ rol_autorizante: 'admin', reponer: i !== 1, neto: total });
    expect(await consultarPagos(consultar, salida.movimiento_id)).toEqual([
      { metodo_pago: 'efectivo', monto: efectivo }, { metodo_pago: 'qr', monto: '2.00' },
    ]);
    expect(await consultarStock(consultar, productos.mixto)).toBe(stock);
    const egreso = filaMovimiento(page, salida.movimiento_id);
    await expect(egreso).toContainText(`Devolución de venta #${ventaId} · Cambio solicitado`);
    await expect(egreso.getByRole('button', { name: 'Anular' })).toHaveCount(0);
    await expect(filaMovimiento(page, ventaId).getByRole('button', { name: 'Anular' })).toHaveCount(0);
  }
  await abrir.click();
  await expect(panel).toContainText('Sin saldo devolvible');
  await expect(cantidad).toHaveCount(0);
  await panel.getByRole('button', { name: 'Cerrar' }).click();
  expect(await consultarPagos(consultar, ventaId)).toEqual([
    { metodo_pago: 'efectivo', monto: '4.00' }, { metodo_pago: 'qr', monto: '6.00' },
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
  const [turno] = await consultar('SELECT id FROM cajas');
  await cerrarTurno(page, turno, 100, 0);
  expect(await consultarArqueo(consultar, turno)).toMatchObject({
    estado: 'cerrada', efectivo_esperado: '100.00', qr_esperado: '0.00', diferencia_efectivo: '0.00',
  });
});

test.describe('Revalidación al autorizar', () => {
  test.use({ escenario: 'AE' });

  test('AE · una solicitud fiscal posterior a la vista previa bloquea la salida', async ({
    page, poolComercial, consultar,
  }) => {
    await iniciarAdmin(page, 'propietario');
    await page.goto('/caja/pos');
    await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100');
    await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
    const ventaId = await vender(page, productos.qr, 'qr');
    await page.goto('/caja/movimientos');
    await filaMovimiento(page, ventaId).getByRole('button', { name: 'Devolver' }).click();
    const panel = page.getByRole('dialog', { name: `Devolución · Venta #${ventaId}` });
    await panel.getByLabel(/Cantidad de Jugo/).fill('0,5');
    await panel.getByLabel(/Motivo de devolución/).fill('Retorno parcial');
    await panel.getByRole('button', { name: 'Previsualizar reembolso' }).click();
    await expect(panel).toContainText('QR · Bs 10.00');
    await panel.getByRole('button', { name: 'Editar selección' }).click();
    await panel.getByRole('checkbox').check();
    await expect(panel.getByRole('button', { name: 'Autorizar devolución' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Previsualizar reembolso' }).click();
    await expect(panel).toContainText('Con reposición');
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO solicitudes_fiscales (movimiento_id, proveedor, idempotencia)
      VALUES ($1, 'pendiente_configuracion', gen_random_uuid())
    `, [ventaId]));
    await panel.getByRole('button', { name: 'Autorizar devolución' }).click();
    await expect(panel.getByRole('alert')).toContainText('bloqueada por actividad fiscal');
    await panel.getByRole('button', { name: 'Reintentar consulta' }).click();
    await expect(panel.getByRole('alert')).toContainText('bloqueada por actividad fiscal');
    await expect(panel.getByRole('button', { name: 'Autorizar devolución' })).toHaveCount(0);
    expect(await consultar("SELECT id FROM movimientos WHERE tipo = 'egreso'")).toHaveLength(0);
    expect(await consultar('SELECT id FROM movimientos_pagos WHERE pago_origen_id IS NOT NULL')).toHaveLength(0);
    expect(await consultar('SELECT id FROM ajustes_fiscales')).toHaveLength(0);
    expect(await consultarStock(consultar, productos.qr)).toBe(0);
  });
});
