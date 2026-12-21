const {
  test, expect, iniciarAdmin, elegirProducto, abrirCobro, confirmarVenta, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const inventario = require('../../server/repositories/inventario.repo');
const { crearProductoConInsumos } = require('../../server/repositories/catalogo.repo');
const { anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');

function comoAdmin(pool, tarea) {
  return prepararEnBaseComercial(pool, async cliente => {
    const { rows: [admin] } = await cliente.query("SELECT id, tenant_id FROM usuarios WHERE rol = 'admin'");
    const tenant = { tenant_id: admin.tenant_id, slug: escenarios.BK };
    return ejecutarConContextoTenant({ tenantId: admin.tenant_id, tenant, pool, client: cliente }, () => tarea(admin.id));
  });
}

function indicador(page) {
  return page.getByRole('button', { name: /^Avisos(?: · \d+ pendientes?)?$/ });
}

function bandeja(page) {
  return page.getByRole('dialog', { name: 'Centro de notificaciones' });
}

async function actualizar(centro) {
  await centro.getByRole('button', { name: 'Actualizar avisos' }).press('Enter');
  await expect(centro.getByRole('status')).not.toHaveText('Cargando avisos…');
}

async function comprobarDetalle(fila, nombre, existencia, minimo, unidad, causa) {
  await fila.getByRole('button', { name: /Ver detalle de Reposición/ }).press('Enter');
  const detalle = fila.getByRole('region', { name: 'Detalle del aviso' });
  await expect(detalle).toContainText(nombre);
  await expect(detalle).toContainText(`Existencia actual${existencia} ${unidad}`);
  await expect(detalle).toContainText(`Mínimo de seguridad${minimo} ${unidad}`);
  await expect(detalle).toContainText(`Causa de apertura${causa}`);
  return detalle;
}

async function cobrarUnidades(page, producto, cantidad) {
  for (let unidad = 0; unidad < cantidad; unidad++) await elegirProducto(page, producto);
  const total = producto.precio * cantidad;
  const cobro = await abrirCobro(page, total);
  await cobro.getByRole('button', { name: 'Efectivo', exact: true }).click();
  return confirmarVenta(page, cobro, 'efectivo', total);
}

test.describe('Avisos automáticos de reposición', () => {
  test.use({ escenario: 'BK' });

  test('BK · igualdad, dos episodios, rechazo y recuperación en una reventa 1:1', async ({ page, turno, paginaAdmin, poolComercial, consultar }) => {
    test.setTimeout(75_000);
    const producto = { nombre: 'Botella reventa E2E', precio: 8, insumo: 'Agua física E2E' };
    const { id, compraId } = await comoAdmin(poolComercial, async () => {
      const id = await inventario.crearInsumo(producto.insumo, 'unidades', 6, 2, 5);
      await crearProductoConInsumos({
        nombre: producto.nombre, precio: producto.precio, tipoComposicion: 'unitario', insumoUnitarioId: id,
      });
      const compra = await inventario.registrarCompraInsumo(id, 2, 4);
      return { id, compraId: compra.compraId };
    });
    await page.reload();
    await expect(page.getByText(new RegExp(`Turno #${turno.id}`)).first()).toBeVisible();

    const saldo = async () => (await consultar('SELECT stock_actual FROM insumos WHERE id = $1', [id]))[0].stock_actual;
    const episodios = () => consultar(`SELECT id, abierto_en, resuelto_en FROM avisos
      WHERE origen = 'stock' AND insumo_id = $1 ORDER BY id`, [id]);
    await paginaAdmin.setViewportSize({ width: 320, height: 700 });
    await iniciarAdmin(paginaAdmin);
    await expect(indicador(paginaAdmin)).toHaveAccessibleName('Avisos · 0 pendientes');
    await paginaAdmin.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).focus();
    await paginaAdmin.keyboard.press('Tab');
    await expect(indicador(paginaAdmin)).toBeFocused();
    await paginaAdmin.keyboard.press('Enter');
    const centro = bandeja(paginaAdmin);
    await expect(centro.getByRole('button', { name: 'Cerrar avisos' })).toBeFocused();
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    expect(await saldo()).toBe(8);
    expect(await episodios()).toEqual([]);

    await cobrarUnidades(page, producto, 3);
    expect(await saldo()).toBe(5);
    const [primero] = await episodios();
    expect(primero.resuelto_en).toBeNull();
    await actualizar(centro);
    const filas = centro.getByRole('list', { name: 'Avisos' }).getByRole('listitem');
    await expect(filas).toHaveCount(1);
    await comprobarDetalle(filas.first(), producto.insumo, 5, 5, 'unidades', 'Consumo de una venta');
    await expect.poll(() => centro.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    await comoAdmin(poolComercial, admin => inventario.registrarMermaInsumo(id, 1, 'Envase roto', admin));
    expect(await saldo()).toBe(4);
    const corregir = () => comoAdmin(poolComercial, usuarioId => inventario.corregirCompraInsumo({
      insumoId: id, compraId, cantidadNueva: 1, costoNuevo: 2, motivo: 'Cantidad entregada', usuarioId,
    }));
    await corregir();
    expect(await saldo()).toBe(3);
    await expect(corregir()).rejects.toThrow('Esta compra ya fue corregida');
    expect(await saldo()).toBe(3);
    expect(await episodios()).toEqual([primero]);
    await actualizar(centro);
    await comprobarDetalle(filas.first(), producto.insumo, 3, 5, 'unidades', 'Consumo de una venta');

    await comoAdmin(poolComercial, () => inventario.registrarCompraInsumo(id, 6, 12));
    expect(await saldo()).toBe(9);
    await actualizar(centro);
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await centro.getByLabel('Estado', { exact: true }).selectOption('resueltos');
    await expect(filas).toHaveCount(1);
    const resuelto = await comprobarDetalle(filas.first(), producto.insumo, 9, 5, 'unidades', 'Consumo de una venta');
    await expect(resuelto).toContainText('Resolución');

    // La compra se registró fuera del POS. Cargar el catálogo con el nuevo saldo.
    await page.reload();
    const venta = await cobrarUnidades(page, producto, 7);
    expect(await saldo()).toBe(2);
    const historial = await episodios();
    expect(historial).toHaveLength(2);
    expect(historial[0]).toMatchObject({ id: primero.id, resuelto_en: expect.any(Date) });
    expect(historial[1].resuelto_en).toBeNull();
    for (let revision = 0; revision < 2; revision++) await actualizar(centro);
    expect(await episodios()).toEqual(historial);
    await centro.getByLabel('Estado', { exact: true }).selectOption('activos');
    await expect(filas).toHaveCount(1);
    await comprobarDetalle(filas.first(), producto.insumo, 2, 5, 'unidades', 'Consumo de una venta');
    await paginaAdmin.keyboard.press('Escape');
    await expect(centro).toBeHidden();
    await expect(indicador(paginaAdmin)).toBeFocused();

    await comoAdmin(poolComercial, admin => anularMovimientoConPermiso(admin, venta, 'Devuelve botellas al stock'));
    expect(await saldo()).toBe(9);
    await indicador(paginaAdmin).press('Enter');
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    expect(await episodios()).toEqual([historial[0], { ...historial[1], resuelto_en: expect.any(Date) }]);
  });
});

test.describe('Reconciliación de avisos de stock', () => {
  test.use({ escenario: 'BL' });

  test('BL · carga, fallo en segunda página, reintento y déficit histórico', async ({ page, poolComercial, consultar }) => {
    await iniciarAdmin(page);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 0 pendientes');
    await indicador(page).click();
    const centro = bandeja(page);
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO insumos (nombre, unidad_medida, stock_actual, stock_seguridad)
      SELECT 'Insumo pendiente ' || n, 'kg', 5, 5 FROM generate_series(1, 50) n
    `));
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO insumos (nombre, unidad_medida, stock_actual, stock_seguridad)
      VALUES ('Déficit histórico E2E', 'kg', -2, 0)
    `));
    const episodios = () => consultar("SELECT id, insumo_id FROM avisos WHERE origen = 'stock' ORDER BY id");
    expect(await episodios()).toEqual([]);

    const retenida = Promise.withResolvers();
    const interrumpir = Promise.withResolvers();
    const fallarSegundaPagina = async route => {
      if (!route.request().headers()['next-action'] || !route.request().postData()?.includes('"despuesDe"')) {
        return route.continue();
      }
      retenida.resolve();
      await interrumpir.promise;
      await route.abort();
    };
    await page.route('**/admin/arqueos', fallarSegundaPagina);
    let primeraPagina;
    try {
      await centro.getByRole('button', { name: 'Actualizar avisos' }).click();
      await retenida.promise;
      await expect(centro.getByRole('status')).toHaveText('Cargando avisos…');
      primeraPagina = await episodios();
      expect(primeraPagina).toHaveLength(50);
    } finally {
      interrumpir.resolve();
    }
    await expect(centro.getByRole('alert')).toHaveText('No se pudieron cargar o actualizar los avisos.');
    await page.unroute('**/admin/arqueos', fallarSegundaPagina);
    await centro.getByRole('button', { name: 'Reintentar' }).press('Enter');
    await expect(centro.getByRole('status')).toHaveText('51 pendientes · 51 activos');
    const historial = await episodios();
    expect(historial).toHaveLength(51);
    expect(historial.slice(0, 50)).toEqual(primeraPagina);
    await actualizar(centro);
    expect(await episodios()).toEqual(historial);
    const fila = centro.getByRole('list', { name: 'Avisos' }).getByRole('listitem').first();
    const detalle = await comprobarDetalle(fila, 'Déficit histórico E2E', -2, 0, 'kg', 'Revisión del inventario al actualizar avisos');
    await expect(detalle).toContainText('Stock negativo');

    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(
      'UPDATE insumos SET stock_actual = 1 WHERE id = $1', [historial.at(-1).insumo_id]
    ));
    await actualizar(centro);
    await expect(centro.getByRole('status')).toHaveText('50 pendientes · 50 activos');
    await centro.getByLabel('Estado', { exact: true }).selectOption('resueltos');
    await expect(fila).toContainText('Resuelto');
    await comprobarDetalle(fila, 'Déficit histórico E2E', 1, 0, 'kg', 'Revisión del inventario al actualizar avisos');
    expect(await episodios()).toEqual(historial);
  });
});
