const {
  test, expect, productos, vender, iniciarAdmin, filaMovimiento, consultarStock, cerrarTurno, consultarArqueo,
} = require('./helpers/ciclo-comercial');

test.use({ escenario: 'E' });

async function prepararAnulacion(page, ventaId) {
  await page.goto('/caja/movimientos');
  const fila = filaMovimiento(page, ventaId);
  await fila.getByRole('button', { name: 'Anular', exact: true }).click();
  await fila.getByLabel('Motivo de anulación').fill('Pedido duplicado E2E');
  return fila;
}

test('E · un administrador restituye el stock y una segunda anulación es rechazada', async ({ page, paginaAdmin, turno, consultar }) => {
  const id = await vender(page, productos.efectivo, 'efectivo');
  expect(await consultarStock(consultar, productos.efectivo)).toBe(9);

  await iniciarAdmin(paginaAdmin);
  const otraPestana = await paginaAdmin.context().newPage();
  const filaRepetida = await prepararAnulacion(otraPestana, id);
  const fila = await prepararAnulacion(paginaAdmin, id);

  await fila.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(fila.getByText('ANULADO', { exact: true })).toBeVisible();
  await expect(fila.getByRole('button', { name: 'Anular', exact: true })).toHaveCount(0);
  expect(await consultarStock(consultar, productos.efectivo)).toBe(productos.efectivo.stock);

  await filaRepetida.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(otraPestana.getByText('Este movimiento ya fue anulado.', { exact: true })).toBeVisible();
  expect(await consultarStock(consultar, productos.efectivo)).toBe(productos.efectivo.stock);
  expect(await consultar(`
    SELECT m.estado, m.motivo_anulacion, u.rol FROM movimientos m
    JOIN usuarios u ON u.id = m.anulado_por WHERE m.id = $1
  `, [id])).toEqual([{ estado: 'anulado', motivo_anulacion: 'Pedido duplicado E2E', rol: 'admin' }]);
  expect(await consultar(`
    SELECT cantidad FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'reingreso_anulacion'
  `, [id])).toEqual([{ cantidad: 1 }]);

  await cerrarTurno(page, turno, 100);
  expect(await consultarArqueo(consultar, turno)).toMatchObject({ estado: 'cerrada', efectivo_esperado: '100.00' });
});
