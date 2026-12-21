const { test, expect, prepararEnBaseComercial, iniciarAdmin, vender } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'AT' });

async function prepararJarabe(pool) {
  await prepararEnBaseComercial(pool, async cliente => {
    await cliente.query(`
      WITH saldos AS (
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad)
        VALUES ('Azúcar', 'gramos', 2000, 0.018), ('Agua', 'mililitros', 750, 0.004),
               ('Jarabe', 'mililitros', 200, 0.02)
        RETURNING id, stock_actual, costo_por_unidad
      )
      INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante)
      SELECT id, 'inventario_inicial', stock_actual, stock_actual, costo_por_unidad, costo_por_unidad FROM saldos
    `);
    await cliente.query(`
      WITH bebida AS (
        INSERT INTO productos (nombre, precio, costo, tipo_inventario)
        VALUES ('Bebida con jarabe', 8, 1, 'receta') RETURNING id
      )
      INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida)
      SELECT bebida.id, i.id, 50 FROM bebida CROSS JOIN insumos i WHERE i.nombre = 'Jarabe'
    `);
  });
}

async function sinDesborde(dialogo) {
  expect(await dialogo.evaluate(d => d.scrollWidth <= d.clientWidth &&
    d.getBoundingClientRect().left >= 0 && d.getBoundingClientRect().right <= innerWidth)).toBe(true);
}

// Las consultas de avisos y métricas comparten la URL de las acciones de producción.
async function interrumpirUnaAccion(admin, coincide, antesDeAbortar) {
  const ruta = '**/admin/insumos';
  let interceptada = false;
  const manejar = async route => {
    const peticion = route.request();
    if (interceptada || peticion.method() !== 'POST' || !peticion.headers()['next-action']
        || !coincide(peticion.postData() ?? '')) {
      return route.continue();
    }
    interceptada = true;
    try {
      await antesDeAbortar(route);
    } finally {
      // Retirar el manejador antes de abortar deja pasar la petición pendiente.
      await route.abort();
      await admin.unroute(ruta, manejar);
    }
  };
  await admin.route(ruta, manejar);
}

async function perderRespuesta(admin) {
  const esConfirmacion = cuerpo => cuerpo.includes('"rendimientoReal":') && cuerpo.includes('"clave":');
  // Enviar la acción al servidor local sin depender del DNS de Node para *.localhost.
  await interrumpirUnaAccion(admin, esConfirmacion, async route => {
    const peticion = route.request();
    const url = new URL(peticion.url());
    const host = url.host;
    url.hostname = '127.0.0.1';
    const respuesta = await route.fetch({ url: url.href, headers: { ...await peticion.allHeaders(), host } });
    expect(respuesta.ok()).toBe(true);
  });
}

test('AT · fórmula, faltante, lote recuperado, Kardex y bebida con jarabe a 360 px', async ({
  paginaAdmin: admin, poolComercial, consultar, page, turno,
}) => {
  test.setTimeout(120_000);
  await prepararJarabe(poolComercial);
  await iniciarAdmin(admin, 'admin', '/admin/insumos');
  await admin.setViewportSize({ width: 360, height: 800 });
  const abrir = admin.getByRole('button', { name: 'Preparar elaboración' });
  await abrir.press('Enter');
  const d = admin.getByRole('dialog', { name: 'Producción de insumos intermedios' });
  const boton = name => d.getByRole('button', { name, exact: true });
  const campo = name => d.getByRole('combobox', { name, exact: true });
  const elegir = (nombre, label) => campo(nombre).selectOption({ label });

  // Bloquear la primera lectura hasta comprobar el estado de carga.
  let liberar;
  const bloqueada = new Promise(resolve => { liberar = resolve; });
  const jarabe = 'Jarabe (mililitros)';
  const idJarabe = await campo('Insumo de salida').getByRole('option', { name: jarabe, exact: true })
    .evaluate(opcion => opcion.value);
  await interrumpirUnaAccion(admin, cuerpo => cuerpo === JSON.stringify([idJarabe]), () => bloqueada);
  try {
    await elegir('Insumo de salida', jarabe);
    await expect(d.getByRole('status')).toHaveText('Cargando fórmula…');
  } finally {
    liberar();
  }
  await expect(d.getByRole('alert')).toContainText('No se recibió respuesta');
  await boton('Reintentar consulta').press('Enter');
  await expect(d.getByText(/Sin fórmula guardada/)).toBeVisible();
  await expect(campo('Componente 1').getByRole('option', { name: /Jarabe/ })).toHaveCount(0);
  const esperado = d.getByLabel(/Rendimiento esperado/);
  await esperado.fill('1000');
  await esperado.press('Tab');
  await expect(campo('Componente 1')).toBeFocused();
  await elegir('Componente 1', 'Azúcar (gramos)');
  await d.getByLabel(/Cantidad 1/).fill('500');
  await boton('Añadir componente').press('Enter');
  await elegir('Componente 2', 'Agua (mililitros)');
  await d.getByLabel(/Cantidad 2/).fill('751');
  await sinDesborde(d);
  await boton('Guardar fórmula').click();
  const real = d.getByLabel(/Rendimiento real/);
  await expect(real).toHaveValue('1000');
  await real.fill('800');
  const revisar = boton('Revisar elaboración');
  const confirmar = boton('Confirmar elaboración');
  await revisar.click();
  await expect(d.getByText('Faltan 1 mililitros de Agua')).toBeVisible();
  await expect(confirmar).toBeDisabled();
  await boton('Editar fórmula').click();
  await d.getByLabel(/Cantidad 2/).fill('750');
  await boton('Guardar fórmula').click();
  await real.fill('0');
  await revisar.click();
  await expect(d.getByRole('alert')).toContainText('rendimiento real');
  expect(await consultar('SELECT clave FROM elaboraciones')).toEqual([]);
  await real.fill('800,0');
  await revisar.click();
  await expect(d.getByText(/Costo del lote Bs 12,00 · Bs 0,015\/mililitros/)).toBeVisible();
  await expect(d.getByText(/CPP resultante Bs 0,016/)).toBeVisible();
  await real.fill('801');
  await expect(confirmar).toHaveCount(0);
  await real.fill('800');
  await revisar.click();
  await expect(confirmar).toBeEnabled();
  await sinDesborde(d);

  // El servidor confirma. Solo se interrumpe la entrega al navegador.
  await perderRespuesta(admin);
  await confirmar.press('Enter');
  await expect(d.getByRole('alert')).toContainText('No se recibió respuesta');
  const lotes = () => consultar('SELECT clave, entrada_id, detalle FROM elaboraciones');
  const antes = await lotes();
  expect(antes).toHaveLength(1);
  const [{ clave, entrada_id: entrada, detalle }] = antes;
  expect(detalle).toMatchObject({ version: 2, rendimientoEsperado: 1000, rendimientoReal: 800, merma: 200,
    costoTotal: 12, costoUnitario: 0.015, cppResultante: 0.016, stockResultante: 1000 });
  expect(detalle.componentes.map(c => [c.nombre, c.cantidad, c.cpp, c.importe])).toEqual([
    ['Azúcar', 500, 0.018, 9], ['Agua', 750, 0.004, 3],
  ]);
  await expect(d).toContainText(clave);
  await boton('Reintentar confirmación').press('Enter');
  await expect(d.getByText('Elaboración registrada')).toBeVisible();
  await expect(d).toContainText(clave);
  await expect(d).toContainText('Merma 200 mililitros');
  await sinDesborde(d);
  expect(await lotes()).toEqual(antes);
  await admin.keyboard.press('Escape');
  await expect(abrir).toBeFocused();

  await admin.getByRole('button', { name: /Desplegar Kardex/ }).click();
  const enlaces = admin.getByRole('button', { name: `Ver lote #${entrada}`, exact: true });
  await expect(enlaces).toHaveCount(3);
  for (const [nombre, cantidad] of [['Azúcar', '-500 gramos'], ['Agua', '-750 mililitros'], ['Jarabe', '+800 mililitros']]) {
    const fila = admin.getByRole('row').filter({ has: enlaces }).filter({ hasText: nombre });
    await expect(fila).toContainText(cantidad);
  }
  await enlaces.first().press('Enter');
  const comprobante = admin.getByRole('dialog', { name: 'Detalle de elaboración' });
  await expect(comprobante).toContainText(clave);
  await expect(comprobante).toContainText('CPP resultante Bs 0,016');
  await sinDesborde(comprobante);
  await admin.keyboard.press('Escape');
  await admin.getByRole('button', { name: /Auditar Integridad del Kardex Ahora/ }).click();
  await expect(admin.getByText('Estado: 100% Íntegro')).toBeVisible();

  await page.reload();
  await expect(page.getByText(`Turno #${turno.id} (`, { exact: false })).toBeVisible();
  const venta = await vender(page, { nombre: 'Bebida con jarabe', precio: 8 }, 'efectivo', { recibido: 8, cambio: 0 });
  expect(await consultar(`
    SELECT i.nombre, m.cantidad, m.monto_total_compra::float AS costo FROM movimientos_insumos m
    JOIN insumos i ON i.id = m.insumo_id WHERE m.movimiento_id = $1
  `, [venta])).toEqual([{ nombre: 'Jarabe', cantidad: 50, costo: 0.8 }]);
  expect(await consultar(`
    SELECT nombre, stock_actual FROM insumos WHERE nombre IN ('Azúcar','Agua','Jarabe') ORDER BY id
  `)).toEqual([{ nombre: 'Azúcar', stock_actual: 1500 }, { nombre: 'Agua', stock_actual: 0 }, { nombre: 'Jarabe', stock_actual: 950 }]);
});

test.describe('Recuperación entre pestañas', () => {
  test.use({ escenario: 'AU' });

  test('AU · recargar tras confirmar y rechazar otra tanda que perdió el saldo', async ({
    paginaAdmin: admin, poolComercial, consultar,
  }) => {
    await prepararJarabe(poolComercial);
    await iniciarAdmin(admin, 'admin', '/admin/insumos');
    const segunda = await admin.context().newPage();
    await segunda.goto('/admin/insumos');
    const abrir = pagina => pagina.getByRole('button', { name: 'Preparar elaboración' }).click();
    const dialogo = pagina => pagina.getByRole('dialog', { name: 'Producción de insumos intermedios' });
    const confirmar = pagina => dialogo(pagina).getByRole('button', { name: 'Confirmar elaboración' });
    for (const pagina of [admin, segunda]) {
      await abrir(pagina);
      const d = dialogo(pagina);
      await d.getByRole('combobox', { name: 'Insumo de salida' }).selectOption({ label: 'Jarabe (mililitros)' });
      if (pagina === admin) {
        await d.getByLabel(/Rendimiento esperado/).fill('700');
        await d.getByRole('combobox', { name: 'Componente 1' }).selectOption({ label: 'Agua (mililitros)' });
        await d.getByLabel(/Cantidad 1/).fill('750');
        await d.getByRole('button', { name: 'Guardar fórmula' }).click();
      }
      await d.getByRole('button', { name: 'Revisar elaboración' }).click();
      await expect(confirmar(pagina)).toBeEnabled();
    }
    await perderRespuesta(admin);
    await confirmar(admin).click();
    await expect(dialogo(admin).getByRole('alert')).toContainText('No se recibió respuesta');
    const estado = () => consultar(`
      SELECT e.clave, (SELECT count(*)::int FROM movimientos_insumos WHERE tipo IN ('produccion','consumo_produccion')) AS asientos,
        (SELECT stock_actual FROM insumos WHERE nombre = 'Jarabe') AS saldo FROM elaboraciones e
    `);
    const original = await estado();
    expect(original).toEqual([{ clave: expect.any(String), asientos: 2, saldo: 900 }]);
    await admin.reload();
    await abrir(admin);
    await expect(dialogo(admin)).toContainText(original[0].clave);
    await expect(dialogo(admin).getByText('Elaboración registrada')).toBeVisible();
    await confirmar(segunda).click();
    await expect(dialogo(segunda)).toContainText('Faltan 750 mililitros de Agua');
    await expect(confirmar(segunda)).toBeDisabled();
    expect(await estado()).toEqual(original);
  });
});
