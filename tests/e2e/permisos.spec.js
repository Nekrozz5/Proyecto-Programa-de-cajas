const { randomBytes } = require('node:crypto');
const { crearUsuarioEnTenant } = require('../../server/repositories/auth.repo');
const {
  test, expect, productos, vender, iniciarAdmin, filaMovimiento, apiNavegador, elegirProducto, abrirCobro,
  prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');
const { negocio, consultarEstadoComercial } = require('./helpers/datos-comerciales');

test.use({ escenario: 'H' });

test('H · AUTH-004 y VENTA-007 respetan la sesión vigente y reservan el perfil técnico', async ({
  page, paginaAdmin, turno, consultar, poolComercial,
}) => {
  test.setTimeout(90_000);
  const tecnico = 'Técnico reservado E2E';
  const [admin] = await consultar('SELECT tenant_id FROM usuarios WHERE rol = $1', ['admin']);
  await prepararEnBaseComercial(poolComercial, cliente =>
    crearUsuarioEnTenant(cliente, admin.tenant_id, tecnico, tecnico, `A1${randomBytes(16).toString('hex')}`, 'developer')
  );

  const id = await vender(page, productos.efectivo, 'efectivo');
  await page.goto('/caja/movimientos');
  const fila = filaMovimiento(page, id);
  await expect(fila).toBeVisible();
  await expect(fila.getByRole('button', { name: 'Anular', exact: true })).toHaveCount(0);
  const antesDeAdministracion = await consultarEstadoComercial(consultar);

  await page.goto('/admin/exportacion');
  await expect(page.getByRole('heading', { name: 'Acceso Administrativo' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Descargar CSV Contable' })).toHaveCount(0);
  expect(await apiNavegador(page, '/api/reportes?formato=csv')).toEqual({
    status: 403, datos: { error: 'Permiso denegado: tu rol no tiene autorización para esta operación.', pendientes: [] },
  });
  expect(await consultarEstadoComercial(consultar)).toEqual(antesDeAdministracion);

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
  expect(await consultarEstadoComercial(consultar)).toEqual(antesDeAdministracion);

  await paginaAdmin.goto('/admin/usuarios');
  await expect(paginaAdmin.getByRole('heading', { name: 'Directorio de Usuarios y Control de PIN' })).toBeVisible();
  await expect(paginaAdmin.getByText('Cajero E2E', { exact: true })).toBeVisible();
  await expect(paginaAdmin.getByText(tecnico, { exact: true })).toHaveCount(0);
  const alta = paginaAdmin.locator('section').filter({ has: paginaAdmin.getByRole('heading', { name: 'Registrar Nuevo Usuario' }) });
  await expect(alta.getByRole('combobox')).toHaveValue('user');
  await expect(alta.locator('option[value="developer"]')).toHaveCount(0);

  const contextoAdmin = paginaAdmin.context();
  const [sesionAdmin] = (await contextoAdmin.cookies()).filter(({ name }) => name === 'pos_session');
  const [sesionCajero] = (await page.context().cookies()).filter(({ name }) => name === 'pos_session');
  expect(sesionAdmin?.httpOnly).toBe(true);
  expect(sesionCajero?.httpOnly).toBe(true);

  await paginaAdmin.goto('/caja/movimientos');
  const filaAdmin = filaMovimiento(paginaAdmin, id);
  await filaAdmin.getByRole('button', { name: 'Anular', exact: true }).click();
  await filaAdmin.getByLabel('Motivo de anulación').fill('Pedido duplicado E2E');
  // El formulario abierto conserva el estado administrativo mientras cambia la sesión válida.
  const antesDeAnular = await consultarEstadoComercial(consultar);
  await contextoAdmin.addCookies([sesionCajero]);
  await filaAdmin.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(paginaAdmin.getByText('Permiso denegado: tu rol no tiene autorización para esta operación.', { exact: true })).toBeVisible();
  expect(await consultarEstadoComercial(consultar)).toEqual(antesDeAnular);

  await page.goto('/caja/pos');
  await elegirProducto(page, productos.efectivo);
  const cobro = await abrirCobro(page, productos.efectivo.precio);
  await contextoAdmin.addCookies([sesionAdmin]);
  await paginaAdmin.goto('/admin/usuarios');
  const filaCajero = paginaAdmin.getByRole('listitem').filter({ hasText: 'Cajero E2E' });
  paginaAdmin.once('dialog', dialogo => dialogo.accept());
  await filaCajero.getByRole('button', { name: 'Dar de baja', exact: true }).click();
  await expect(paginaAdmin.getByText(/dado de baja lógica/)).toBeVisible();
  await expect(filaCajero).toHaveCount(0);

  const antesDeCobrar = await consultarEstadoComercial(consultar);
  await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
  await expect(cobro.getByText('Error al procesar: Usuario no encontrado o inactivo.', { exact: true })).toBeVisible();
  expect(await consultarEstadoComercial(consultar)).toEqual(antesDeCobrar);
});
