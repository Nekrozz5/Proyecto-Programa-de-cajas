const {
  test, expect, productos, vender, elegirProducto, abrirCobro, cerrarTurno,
  consultarArqueo, consultarPagos, consultarStock, filaMovimiento,
} = require('./helpers/ciclo-comercial');

test.describe('Cobro por QR', () => {
  test.use({ escenario: 'B' });

  test('B · una venta QR se concilia sin aumentar el efectivo físico', async ({ page, turno, consultar }) => {
    const id = await vender(page, productos.qr, 'qr');
    expect(await consultarPagos(consultar, id)).toEqual([{ metodo_pago: 'qr', monto: '20.00' }]);
    await cerrarTurno(page, turno, 100, 20);
    expect(await consultarArqueo(consultar, turno)).toEqual({
      estado: 'cerrada', efectivo_esperado: '100.00', efectivo_real: '100.00',
      diferencia_efectivo: '0.00', qr_esperado: '20.00',
    });
  });
});

test.describe('Cobro mixto', () => {
  test.use({ escenario: 'C' });

  test('C · venta mixta de Bs 30 con vuelto de Bs 40 sobre Bs 10 en efectivo', async ({ page, turno, consultar }) => {
    const id = await vender(page, productos.mixto, 'mixto', { efectivo: 10, recibido: 50, cambio: 40 });
    await expect(page.getByText('Efectivo Bs 10.00', { exact: true })).toBeVisible();
    await expect(page.getByText('QR Bs 20.00', { exact: true })).toBeVisible();
    expect(await consultarPagos(consultar, id)).toEqual([
      { metodo_pago: 'efectivo', monto: '10.00' }, { metodo_pago: 'qr', monto: '20.00' },
    ]);
    await cerrarTurno(page, turno, 110, 20);
    expect(await consultarArqueo(consultar, turno)).toMatchObject({
      estado: 'cerrada', efectivo_esperado: '110.00', diferencia_efectivo: '0.00', qr_esperado: '20.00',
    });
  });
});

test.describe('Stock insuficiente', () => {
  test.use({ escenario: 'D' });

  test('D · el cobro con stock agotado en otra pestaña no deja venta ni consumo parcial', async ({ page, context, turno, consultar }) => {
    expect(await consultarStock(consultar, productos.qr)).toBe(1);
    await elegirProducto(page, productos.efectivo);
    await elegirProducto(page, productos.qr);
    const cobro = await abrirCobro(page, 45);

    const otraPestana = await context.newPage();
    await otraPestana.goto('/caja/pos');
    const ventaValida = await vender(otraPestana, productos.qr, 'efectivo');
    expect(await consultarStock(consultar, productos.qr)).toBe(0);

    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect(cobro.getByText(/Stock insuficiente de insumo "Insumo Jugo E2E"/)).toBeVisible();
    await cobro.getByRole('button', { name: 'Cancelar' }).click();
    await page.goto('/caja/movimientos');
    await expect(filaMovimiento(page, ventaValida)).toBeVisible();

    expect(await consultar('SELECT id, estado FROM movimientos WHERE caja_id = $1', [turno.id])).toEqual([
      { id: ventaValida, estado: 'completado' },
    ]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(productos.efectivo.stock);
    expect(await consultarStock(consultar, productos.qr)).toBe(0);
    expect(await consultar(`
      SELECT movimiento_id, tipo, cantidad FROM movimientos_insumos WHERE movimiento_id IS NOT NULL
    `)).toEqual([{ movimiento_id: ventaValida, tipo: 'consumo_venta', cantidad: 1 }]);
  });
});
