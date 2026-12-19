const { test, expect, iniciarAdmin, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');

function indicador(page) {
  return page.getByRole('button', { name: /^Avisos(?: · \d+ pendientes?)?$/ });
}

function bandeja(page) {
  return page.getByRole('dialog', { name: 'Centro de notificaciones' });
}

function episodios(consultar) {
  return consultar(`SELECT id, insumo_id, incidencia, resuelto_en
    FROM avisos WHERE origen = 'vencimiento' ORDER BY id`);
}

async function actualizar(centro) {
  await centro.getByRole('button', { name: 'Actualizar avisos' }).press('Enter');
  await expect(centro.getByRole('status')).not.toHaveText('Cargando avisos…');
}

test.describe('Avisos de vencimiento informativo', () => {
  test.use({ escenario: 'BM' });

  test('BM · vacío con función apagada, revisión diaria, estados e historial a 320 px', async ({ page, poolComercial, consultar }) => {
    const preparar = (sql, parametros) => prepararEnBaseComercial(poolComercial, cliente => cliente.query(sql, parametros));
    const habilitar = valor => preparar('UPDATE configuracion_negocio SET usa_vencimiento = $1 WHERE id = 1', [valor]);
    const [{ id: vencido }, { id: proximo }] = (await preparar(`
      INSERT INTO insumos (nombre, unidad_medida, stock_actual, fecha_vencimiento) VALUES
        ('Café en grano E2E', 'kg', 3.125, '2000-01-01'),
        ('Té E2E', 'kg', 2, to_char((CURRENT_TIMESTAMP AT TIME ZONE 'America/La_Paz')::date + 7, 'YYYY-MM-DD')),
        ('Sin fecha E2E', 'kg', 1, NULL)
      RETURNING id
    `)).rows;
    const inventario = async () => ({
      insumos: await consultar('SELECT * FROM insumos ORDER BY id'),
      kardex: await consultar('SELECT * FROM movimientos_insumos ORDER BY id')
    });
    const inicial = await inventario();
    await page.clock.install({ time: new Date('2026-01-01T03:59:00Z') });
    await page.setViewportSize({ width: 320, height: 700 });
    await iniciarAdmin(page);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 0 pendientes');
    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(indicador(page)).toBeFocused();
    await page.keyboard.press('Enter');
    const centro = bandeja(page);
    await expect(centro.getByRole('button', { name: 'Cerrar avisos' })).toBeFocused();
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    expect(await episodios(consultar)).toEqual([]);

    await habilitar(1);
    // El reloj de Chromium dispara la revisión. El servidor sigue clasificando con su propio día.
    await page.clock.fastForward(61_000);
    await expect(centro.getByRole('status')).toHaveText('2 pendientes · 2 activos');
    expect(await inventario()).toEqual(inicial);
    const primeros = await episodios(consultar);

    await centro.getByLabel('Origen', { exact: true }).selectOption('vencimiento');
    const filas = centro.getByRole('list', { name: 'Avisos' }).getByRole('listitem');
    await expect(filas).toHaveCount(2);
    const filaVencida = filas.filter({ hasText: 'Vencido · Fecha informativa 2000-01-01' });
    await filaVencida.getByRole('button', { name: /Ver detalle de Vencimiento de insumo/ }).press('Enter');
    const detalle = filaVencida.getByRole('region', { name: 'Detalle del aviso' });
    await expect(detalle).toContainText('Café en grano E2E');
    await expect(detalle).toContainText('Existencia actual 3,125 kg');
    await expect(filaVencida).toContainText('Prioridad alta');
    await expect(filas.filter({ hasText: 'Próximo · Fecha informativa' })).toContainText('Prioridad media');
    await expect.poll(() => centro.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    for (let revision = 0; revision < 2; revision++) await actualizar(centro);
    expect(await episodios(consultar)).toEqual(primeros);

    await preparar("UPDATE insumos SET fecha_vencimiento = NULL WHERE id = $1", [proximo]);
    await preparar('UPDATE insumos SET stock_actual = 0 WHERE id = $1', [vencido]);
    const editado = await inventario();
    await actualizar(centro);
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await centro.getByLabel('Estado', { exact: true }).selectOption('resueltos');
    await expect(filas).toHaveCount(2);
    await expect(filas.first()).toContainText('Resuelto');
    expect(await episodios(consultar)).toEqual(primeros.map(aviso => ({ ...aviso, resuelto_en: expect.any(Date) })));
    expect(await inventario()).toEqual(editado);
    await page.keyboard.press('Escape');
    await expect(centro).toBeHidden();
    await expect(indicador(page)).toBeFocused();
  });
});

test.describe('Recuperación de la revisión de vencimientos', () => {
  test.use({ escenario: 'BN' });

  test('BN · rechazo de cursor, reinicio, fallo de transporte y reintento sin duplicados', async ({ page, poolComercial, consultar }) => {
    await iniciarAdmin(page);
    await indicador(page).click();
    const centro = bandeja(page);
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await prepararEnBaseComercial(poolComercial, async cliente => {
      await cliente.query('UPDATE configuracion_negocio SET usa_vencimiento = 1 WHERE id = 1');
      await cliente.query(`
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, fecha_vencimiento)
        SELECT 'Vencimiento pendiente ' || n, 'kg', 1, '2000-01-01' FROM generate_series(1, 51) n
      `);
    });
    const retenida = Promise.withResolvers();
    const interrumpir = Promise.withResolvers();
    let paginasConCursor = 0;
    const interceptar = async route => {
      const peticion = route.request();
      const cuerpo = peticion.postData();
      if (!peticion.headers()['next-action'] || !cuerpo?.includes('"diaLocal"')) return route.continue();
      if (++paginasConCursor === 1) {
        // Provoca el rechazo real que se produciría al cruzar medianoche durante la paginación.
        return route.continue({ postData: cuerpo.replace(/"diaLocal":"[^"]+"/, '"diaLocal":"2000-01-01"') });
      }
      retenida.resolve();
      await interrumpir.promise;
      await route.abort();
    };
    await page.route('**/admin/arqueos', interceptar);
    let primeraPagina;
    try {
      await centro.getByRole('button', { name: 'Actualizar avisos' }).click();
      await Promise.race([
        retenida.promise,
        centro.getByRole('alert').waitFor({ timeout: 15_000 }).then(() => {
          throw new Error('La revisión no se reinició tras rechazar el cursor del día anterior.');
        })
      ]);
      await expect(centro.getByRole('status')).toHaveText('Cargando avisos…');
      expect(paginasConCursor).toBe(2);
      primeraPagina = await episodios(consultar);
      expect(primeraPagina).toHaveLength(50);
    } finally {
      interrumpir.resolve();
    }
    await expect(centro.getByRole('alert')).toHaveText('No se pudieron cargar o actualizar los avisos.');
    await page.unroute('**/admin/arqueos', interceptar);
    await centro.getByRole('button', { name: 'Reintentar' }).press('Enter');
    await expect(centro.getByRole('status')).toHaveText('51 pendientes · 51 activos');
    const historial = await episodios(consultar);
    expect(historial).toHaveLength(51);
    expect(historial.slice(0, 50)).toEqual(primeraPagina);
    await actualizar(centro);
    expect(await episodios(consultar)).toEqual(historial);

    await prepararEnBaseComercial(poolComercial, cliente =>
      cliente.query('UPDATE configuracion_negocio SET usa_vencimiento = 0 WHERE id = 1'));
    await actualizar(centro);
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    expect(await episodios(consultar)).toEqual(historial.map(aviso => ({ ...aviso, resuelto_en: expect.any(Date) })));
  });
});
