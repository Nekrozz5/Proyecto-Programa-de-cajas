const { test, expect, productos, vender, iniciarAdmin, filaMovimiento, apiNavegador } =
  require('./helpers/ciclo-comercial');
const { negocio } = require('./helpers/datos-comerciales');

test.use({ escenario: 'H' });

test('H · el cajero queda fuera de administración y el admin no puede modificar configuración general', async ({ page, paginaAdmin, turno, consultar }) => {
  const id = await vender(page, productos.efectivo, 'efectivo');
  await page.goto('/caja/movimientos');
  const fila = filaMovimiento(page, id);
  await expect(fila).toBeVisible();
  await expect(fila.getByRole('button', { name: 'Anular', exact: true })).toHaveCount(0);

  await page.goto('/admin/exportacion');
  await expect(page.getByRole('heading', { name: 'Acceso Administrativo' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Descargar CSV Contable' })).toHaveCount(0);
  expect(await apiNavegador(page, '/api/reportes?formato=csv')).toEqual({
    status: 403, datos: { error: 'Permiso denegado: tu rol no tiene autorización para esta operación.', pendientes: [] },
  });

  await iniciarAdmin(paginaAdmin, 'admin', '/admin/configuracion');
  await expect(paginaAdmin.getByRole('button', { name: 'Actualizar Configuración Contable' })).toBeVisible();
  await expect(paginaAdmin.getByRole('checkbox', { name: /Servicio de Envíos y Delivery/ })).toBeDisabled();
  await expect(paginaAdmin.getByRole('heading', { name: 'Proveedor fiscal por negocio' })).toHaveCount(0);
  const resultado = await apiNavegador(paginaAdmin, '/api/configuracion', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nombre_negocio: 'Cambio denegado E2E' }),
  });
  expect(resultado).toEqual({
    status: 403,
    datos: { ok: false, error: 'Permiso denegado: se requieren permisos administrativos para modificar la configuración.' },
  });
  expect(await consultar('SELECT nombre_negocio FROM configuracion_negocio WHERE id = 1')).toEqual([
    { nombre_negocio: negocio },
  ]);
  expect(await consultar('SELECT estado FROM cajas WHERE id = $1', [turno.id])).toEqual([{ estado: 'abierta' }]);
});
