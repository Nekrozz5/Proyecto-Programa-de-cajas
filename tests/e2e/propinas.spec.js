const {
  test, expect, iniciarAdmin, productos, elegirProducto, abrirCobro, confirmarVenta,
  vender, consultarPagos, cerrarTurno, consultarArqueo,
} = require('./helpers/ciclo-comercial');

test.use({ escenario: 'AL' });

test('AL · Solo se cobra la venta y el propietario no tiene una vista de propinas', async ({
  page, turno, paginaAdmin: admin, consultar,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 360, height: 760 });
  await elegirProducto(page, productos.efectivo);
  await elegirProducto(page, productos.qr);
  const cobro = await abrirCobro(page, 45);
  await expect(cobro.getByText(/propina/i)).toHaveCount(0);
  await expect(cobro.getByLabel(/propina/i)).toHaveCount(0);
  await cobro.getByLabel(/Descuento Ticket/).fill('5');
  await cobro.getByLabel('Motivo del descuento').fill('Descuento ordinario');
  await cobro.getByRole('button', { name: 'Exacto' }).click();
  await expect(cobro.getByLabel(/Billete Recibido/)).toHaveValue('40');
  await cobro.getByLabel(/Billete Recibido/).fill('50');
  await expect(cobro.getByLabel(/Cambio que Sale/)).toHaveValue('10');
  const id = await confirmarVenta(page, cobro, 'efectivo', 40);
  await expect(page.getByText('Cambio entregado: Bs 10.00', { exact: true })).toBeVisible();
  await expect(page.getByText(/propina/i)).toHaveCount(0);
  expect(await consultarPagos(consultar, id)).toEqual([{ metodo_pago: 'efectivo', monto: '40.00' }]);

  await vender(page, productos.mixto, 'mixto', { efectivo: 15 });
  await cerrarTurno(page, turno, 155, 15);
  expect(await consultarArqueo(consultar, turno)).toMatchObject({
    estado: 'cerrada', efectivo_esperado: '155.00', diferencia_efectivo: '0.00', qr_esperado: '15.00',
  });
  await iniciarAdmin(admin, 'propietario');
  await expect(admin.getByRole('button', { name: 'Historial unificado de acciones de usuarios' })).toBeVisible();
  await expect(admin.getByText(/propina/i)).toHaveCount(0);
  await expect(admin.getByRole('region', { name: 'Propinas del turno' })).toHaveCount(0);
  expect(await consultar('SELECT 1 FROM propinas UNION ALL SELECT 1 FROM operaciones_propina')).toEqual([]);
});
