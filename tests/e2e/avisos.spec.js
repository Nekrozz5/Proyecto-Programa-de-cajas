const { test, expect, iniciarAdmin, productos, conBaseComercial, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { emitirAviso, resolverAviso } = require('../../server/repositories/avisos.repo');

const incidencia = { origen: 'stock', incidencia: 'insumo:e2e:episodio:1' };
const hecho = { ...incidencia, prioridad: 'alta' };
const segundoHecho = { ...hecho, origen: 'vencimiento', prioridad: 'baja' };

async function comoProductor(escenario, tarea) {
  const slug = escenarios[escenario];
  return conBaseComercial(escenario, pool => prepararEnBaseComercial(pool, async cliente => {
    const { rows: [{ tenant_id: tenantId }] } = await cliente.query("SELECT tenant_id FROM usuarios WHERE rol = 'admin'");
    const { rows: [{ id: objetoId }] } = await cliente.query(
      'SELECT id FROM insumos WHERE nombre = $1', [productos.efectivo.insumo]
    );
    return ejecutarConContextoTenant({ tenantId, tenant: { tenant_id: tenantId, slug }, pool, client: cliente },
      () => tarea(String(objetoId), cliente));
  }));
}

function indicador(page) {
  return page.getByRole('button', { name: /^Avisos(?: · \d+ pendientes?)?$/ });
}

function bandeja(page) {
  return page.getByRole('dialog', { name: 'Centro de notificaciones' });
}

test.describe('Centro de avisos por negocio y destinatario', () => {
  test.use({ escenario: 'BH' });

  test('BH · deduplicación, lectura individual y en lote, resolución y cambio de negocio', async ({ page, paginaAdmin, baseURL, consultar }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await iniciarAdmin(page);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 0 pendientes');
    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(indicador(page)).toBeFocused();
    await page.keyboard.press('Enter');
    const centro = bandeja(page);
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await expect(centro.getByRole('button', { name: 'Cerrar avisos' })).toBeFocused();

    const primero = await comoProductor('BH', objetoId => emitirAviso({ ...hecho, objetoId }));
    expect(primero.creado).toBe(true);
    expect(await comoProductor('BH', objetoId => emitirAviso({ ...hecho, objetoId })))
      .toEqual({ id: primero.id, creado: false });
    await centro.getByRole('button', { name: 'Actualizar avisos' }).click();
    await expect(centro.getByRole('status')).toHaveText('1 pendiente · 1 activo');
    await expect(centro.getByRole('listitem')).toHaveCount(1);
    const detalle = centro.getByRole('button', { name: /Ver detalle de Reposición/ });
    await detalle.press('Enter');
    await expect(centro.getByRole('region', { name: 'Detalle del aviso' })).toContainText('Insumo #');
    await expect(centro).not.toContainText(productos.efectivo.insumo);
    await expect(centro.getByRole('status')).toHaveText('1 pendiente · 1 activo');
    await expect.poll(() => centro.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    await centro.getByRole('button', { name: /Marcar como leído: Reposición/ }).press('Enter');
    await expect(centro.getByRole('status')).toHaveText('0 pendientes · 1 activo');
    await expect(centro.getByRole('listitem')).toContainText('Activo · Leído');
    await page.keyboard.press('Escape');
    await expect(centro).toBeHidden();
    await expect(indicador(page)).toBeFocused();

    await iniciarAdmin(paginaAdmin, 'propietario');
    await expect(indicador(paginaAdmin)).toHaveAccessibleName('Avisos · 1 pendiente');
    await comoProductor('BH', objetoId => emitirAviso({ ...segundoHecho, objetoId }));
    await indicador(paginaAdmin).click();
    const centroPropietario = bandeja(paginaAdmin);
    await expect(centroPropietario.getByRole('status')).toHaveText('2 pendientes · 2 activos');
    await centroPropietario.getByLabel('Origen', { exact: true }).selectOption('vencimiento');
    await expect(centroPropietario.getByRole('listitem')).toHaveCount(1);
    await expect(centroPropietario.getByRole('listitem')).toContainText('Vencimiento de insumo');
    await centroPropietario.getByLabel('Prioridad', { exact: true }).selectOption('alta');
    await expect(centroPropietario.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await centroPropietario.getByLabel('Prioridad', { exact: true }).selectOption('');
    await expect(centroPropietario.getByRole('listitem')).toHaveCount(1);
    await centroPropietario.getByLabel('Origen', { exact: true }).selectOption('');
    await centroPropietario.getByRole('button', { name: 'Marcar visibles como leídos (2)' }).click();
    await expect(centroPropietario.getByRole('status')).toHaveText('0 pendientes · 2 activos');
    expect(await consultar(`SELECT rol, COUNT(*)::int AS leidos FROM avisos_lecturas l
      JOIN usuarios u ON u.tenant_id = l.tenant_id AND u.id = l.usuario_id GROUP BY rol ORDER BY rol`))
      .toEqual([{ rol: 'admin', leidos: 1 }, { rol: 'propietario', leidos: 2 }]);

    await comoProductor('BH', () => resolverAviso(incidencia));
    await centroPropietario.getByRole('button', { name: 'Actualizar avisos' }).click();
    await expect(centroPropietario.getByRole('status')).toHaveText('0 pendientes · 1 activo');
    await centroPropietario.getByLabel('Estado', { exact: true }).selectOption('resueltos');
    await expect(centroPropietario.getByRole('listitem')).toContainText('Resuelto · Leído');
    await centroPropietario.getByRole('button', { name: /Ver detalle de Reposición/ }).click();
    await expect(centroPropietario.getByRole('region', { name: 'Detalle del aviso' })).toContainText('Resolución');

    const otroAviso = await comoProductor('BI', objetoId => emitirAviso({ ...segundoHecho, objetoId }));
    expect(otroAviso.id).toBe(primero.id);
    const otroNegocio = new URL(baseURL);
    otroNegocio.hostname = `${escenarios.BI}.localhost`;
    await iniciarAdmin(paginaAdmin, 'propietario', new URL('/admin/arqueos', otroNegocio).href);
    await expect(bandeja(paginaAdmin)).toBeHidden();
    await expect(indicador(paginaAdmin)).toHaveAccessibleName('Avisos · 1 pendiente');
    await indicador(paginaAdmin).click();
    const otroCentro = bandeja(paginaAdmin);
    await expect(otroCentro.getByLabel('Estado', { exact: true })).toHaveValue('activos');
    await expect(otroCentro.getByRole('listitem')).toContainText('Vencimiento de insumo');
    await expect(otroCentro).not.toContainText('Reposición de inventario');
    await expect(otroCentro.getByRole('region', { name: 'Detalle del aviso' })).toHaveCount(0);
  });
});

test.describe('Recuperación de avisos', () => {
  test.use({ escenario: 'BJ' });

  test('BJ · carga, reintento, rechazo de objeto y descarte al cambiar de sesión', async ({ page, consultar }) => {
    await comoProductor('BJ', objetoId => emitirAviso({ ...hecho, objetoId }));
    await iniciarAdmin(page);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 1 pendiente');
    const fallo = Promise.withResolvers();
    const interrumpir = async route => {
      if (!route.request().headers()['next-action']) return route.continue();
      await fallo.promise;
      await route.abort();
    };
    await page.route('**/admin/arqueos', interrumpir);
    try {
      await indicador(page).click();
      await expect(bandeja(page).getByRole('status')).toHaveText('Cargando avisos…');
    } finally {
      fallo.resolve();
    }
    const centro = bandeja(page);
    await expect(centro.getByRole('alert')).toHaveText('No se pudieron cargar o actualizar los avisos.');
    await page.unroute('**/admin/arqueos', interrumpir);
    await centro.getByRole('button', { name: 'Reintentar' }).click();
    await expect(centro.getByRole('listitem')).toContainText('Reposición de inventario');

    const cambiarInsumo = activo => comoProductor('BJ', (id, cliente) =>
      cliente.query('UPDATE insumos SET activo = $1 WHERE id = $2', [activo, id]));
    await cambiarInsumo(0);
    await centro.getByRole('button', { name: /Marcar como leído: Reposición/ }).click();
    await expect(centro.getByRole('alert')).toHaveText('El aviso o su objeto ya no está disponible.');
    expect(await consultar('SELECT aviso_id FROM avisos_lecturas')).toEqual([]);
    await centro.getByRole('button', { name: 'Reintentar' }).click();
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await cambiarInsumo(1);
    await centro.getByRole('button', { name: 'Actualizar avisos' }).click();
    await expect(centro.getByRole('listitem')).toHaveCount(1);

    const detalleRetenido = Promise.withResolvers();
    const entregarDetalle = Promise.withResolvers();
    let peticionDetalle;
    const demorarDetalle = async route => {
      if (!route.request().headers()['next-action']) return route.continue();
      peticionDetalle = route.request();
      detalleRetenido.resolve();
      await entregarDetalle.promise;
      await route.continue();
    };
    await page.route('**/admin/arqueos', demorarDetalle);
    try {
      await centro.getByRole('button', { name: /Ver detalle de Reposición/ }).click();
      await detalleRetenido.promise;
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      await expect(centro).toBeHidden();
    } finally {
      const respuesta = peticionDetalle && page.waitForResponse(resultado => resultado.request() === peticionDetalle);
      entregarDetalle.resolve();
      await respuesta;
      await page.unroute('**/admin/arqueos', demorarDetalle);
    }
    await indicador(page).click();
    await expect(centro.getByRole('listitem')).toHaveCount(1);
    await expect(centro.getByRole('region', { name: 'Detalle del aviso' })).toHaveCount(0);
    await centro.getByRole('button', { name: /Ver detalle de Reposición/ }).click();
    await expect(centro.getByRole('region', { name: 'Detalle del aviso' })).toBeVisible();

    const cambio = await page.evaluate(async pin => {
      const autenticar = datos => fetch('/api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(datos)
      });
      const salida = await autenticar({ accion: 'logout' });
      const entrada = await autenticar({ accion: 'login', nombreUsuario: 'propietario e2e', pin });
      return [salida.status, entrada.status];
    }, process.env.POS_E2E_CLAVE);
    expect(cambio).toEqual([200, 200]);
    await centro.getByRole('button', { name: /Marcar como leído: Reposición/ }).click();
    await expect(centro.getByRole('alert')).toHaveText('La sesión de avisos cambió o dejó de estar disponible.');
    await expect(centro.getByRole('listitem')).toHaveCount(0);
    await expect(centro.getByRole('region', { name: 'Detalle del aviso' })).toHaveCount(0);
    expect(await consultar('SELECT aviso_id FROM avisos_lecturas')).toEqual([]);
    await centro.getByRole('button', { name: 'Recargar sesión' }).click();
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 1 pendiente');
    await expect(bandeja(page)).toBeHidden();
  });
});
