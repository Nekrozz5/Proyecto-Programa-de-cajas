const { test, expect, productos, vender, cerrarTurno, consultarArqueo, consultarPagos, consultarStock } =
  require('./helpers/ciclo-comercial');

test.use({ escenario: 'A' });

test('A · apertura de Bs 100, venta en efectivo de Bs 25 y cambio de Bs 25', async ({ page, turno, consultar }) => {
  const ventaId = await vender(page, productos.efectivo, 'efectivo', { recibido: 50, cambio: 25 });
  expect(await consultarPagos(consultar, ventaId)).toEqual([{ metodo_pago: 'efectivo', monto: '25.00' }]);
  expect(await consultarStock(consultar, productos.efectivo)).toBe(9);

  const [venta] = await consultar(`
    SELECT caja_id, estado, monto::numeric(12, 2)::text, monto_recibido::numeric(12, 2)::text,
      cambio::numeric(12, 2)::text FROM movimientos WHERE id = $1
  `, [ventaId]);
  expect(venta).toEqual({
    caja_id: turno.id, estado: 'completado', monto: '25.00', monto_recibido: '50.00', cambio: '25.00',
  });

  await cerrarTurno(page, turno, 125);
  expect(await consultarArqueo(consultar, turno)).toEqual({
    estado: 'cerrada', efectivo_esperado: '125.00', efectivo_real: '125.00',
    diferencia_efectivo: '0.00', qr_esperado: '0.00',
  });
});
