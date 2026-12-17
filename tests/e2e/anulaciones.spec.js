const {
  test, expect, productos, vender, iniciarAdmin, filaMovimiento, consultarStock, cerrarTurno, consultarArqueo,
} = require('./helpers/ciclo-comercial');
const { consultarEstadoComercial } = require('./helpers/datos-comerciales');

test.use({ escenario: 'E' });

async function prepararAnulacion(page, ventaId) {
  await page.goto('/caja/movimientos');
  const fila = filaMovimiento(page, ventaId);
  await fila.getByRole('button', { name: 'Anular', exact: true }).click();
  await fila.getByLabel('Motivo de anulación').fill('Pedido duplicado E2E');
  return fila;
}

test('E · un administrador restituye el stock y una segunda anulación es rechazada', async ({ page, paginaAdmin, turno, consultar }) => {
  test.setTimeout(60_000);
  const id = await vender(page, productos.efectivo, 'efectivo');
  expect(await consultarStock(consultar, productos.efectivo)).toBe(9);

  await iniciarAdmin(paginaAdmin);
  const otraPestana = await paginaAdmin.context().newPage();
  const filaRepetida = await prepararAnulacion(otraPestana, id);
  const fila = await prepararAnulacion(paginaAdmin, id);

  const antesDelMotivoCorto = await consultarEstadoComercial(consultar);
  await fila.getByLabel('Motivo de anulación').fill(' ab ');
  await fila.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(paginaAdmin.getByText(/motivo justificado \(mínimo 3 caracteres\)/)).toBeVisible();
  expect(await consultarEstadoComercial(consultar)).toEqual(antesDelMotivoCorto);

  await fila.getByLabel('Motivo de anulación').fill('Pedido duplicado E2E');
  await fila.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(fila.getByText('ANULADO', { exact: true })).toBeVisible();
  await expect(fila.getByRole('button', { name: 'Anular', exact: true })).toHaveCount(0);
  expect(await consultarStock(consultar, productos.efectivo)).toBe(productos.efectivo.stock);

  const antesDeRepetir = await consultarEstadoComercial(consultar);
  await filaRepetida.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(otraPestana.getByText('Este movimiento ya fue anulado.', { exact: true })).toBeVisible();
  expect(await consultarEstadoComercial(consultar)).toEqual(antesDeRepetir);
  expect(await consultarStock(consultar, productos.efectivo)).toBe(productos.efectivo.stock);
  expect(await consultar(`
    SELECT m.estado, m.motivo_anulacion, u.rol FROM movimientos m
    JOIN usuarios u ON u.id = m.anulado_por WHERE m.id = $1
  `, [id])).toEqual([{ estado: 'anulado', motivo_anulacion: 'Pedido duplicado E2E', rol: 'admin' }]);
  expect(await consultar(`
    SELECT cantidad FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'reingreso_anulacion'
  `, [id])).toEqual([{ cantidad: 1 }]);
  expect(await consultar(`
    SELECT e.antes->>'estado' AS antes, e.despues->>'estado' AS despues, u.rol, e.motivo
    FROM eventos_auditoria e JOIN usuarios u ON u.id = e.actor_id
    WHERE e.entidad = 'movimientos' AND e.entidad_id = $1 AND e.evento = 'anulacion'
  `, [id])).toEqual([{ antes: 'completado', despues: 'anulado', rol: 'admin', motivo: 'Pedido duplicado E2E' }]);

  const ventaDelCierre = await vender(page, productos.efectivo, 'efectivo');
  const filaDelCierre = await prepararAnulacion(paginaAdmin, ventaDelCierre);
  await cerrarTurno(page, turno, 125);
  expect(await consultarArqueo(consultar, turno)).toMatchObject({ estado: 'cerrada', efectivo_esperado: '125.00' });
  const estadoCerrado = await consultarEstadoComercial(consultar);
  await filaDelCierre.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(paginaAdmin.getByText(/No se puede anular un movimiento de una caja cerrada/)).toBeVisible();
  expect(await consultarEstadoComercial(consultar)).toEqual(estadoCerrado);
});
