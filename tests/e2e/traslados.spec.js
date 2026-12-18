const {
  test, expect, productos, elegirProducto, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');

const { consultarEstadoComercial } = require('./helpers/datos-comerciales');
const boton = (vista, name) => vista.getByRole('button', { name, exact: typeof name === 'string' });
const plano = page => page.getByRole('dialog', { name: /Mesas por zona|Mesa [478]/ });
const mesa = (page, numero) => boton(plano(page), new RegExp('^Mesa ' + numero + '\\b'));

async function guardarCuenta(page, numero, producto, { cantidad, opcion } = {}) {
  await mesa(page, numero).click();
  await boton(plano(page), new RegExp(producto.nombre)).click();
  if (opcion) {
    await plano(page).getByLabel(opcion).check();
    await boton(plano(page), 'Agregar a la mesa').click();
  }
  if (cantidad) await plano(page).getByLabel('Cantidad de ' + producto.nombre).fill(cantidad);
  await boton(plano(page), 'Guardar cuenta').click();
  await expect(plano(page)).toContainText('Cuenta guardada');
}

async function prepararTraslado(page, origen, destino, motivo) {
  await mesa(page, origen).click();
  await boton(plano(page), 'Trasladar mesa').click();
  await plano(page).getByLabel('Mesa de destino').selectOption({ label: destino });
  await plano(page).getByLabel('Motivo del traslado').fill(motivo);
}

const cuentas = consultar => consultar('SELECT * FROM cuentas_mesa ORDER BY abierta_en, id');

test.describe('Traslado de la cuenta guardada', () => {
  test.use({ escenario: 'AH' });

  test('AH · Patio 4 a 7 tras ocupación concurrente y recuperación de una respuesta perdida', async ({
    page, turno, baseURL, poolComercial, consultar,
  }) => {
    test.setTimeout(120_000);
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO mesas (zona, numero) VALUES ('Patio', 4), ('Patio', 7), ('Sala', 8);
      INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño', 1);
      INSERT INTO producto_grupos_modificadores (producto_id, grupo_id)
        SELECT p.id, g.id FROM productos p, grupos_modificadores g WHERE p.nombre = 'Cafe E2E';
      INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional)
        SELECT id, 'Grande', 1.50 FROM grupos_modificadores;
    `));
    const mesas = await consultar('SELECT id, numero FROM mesas ORDER BY numero');
    const [cuatro, siete, ocho] = mesas.map(fila => fila.id);
    await page.reload();
    await elegirProducto(page, productos.qr);
    await boton(page, 'Mesas').click();
    await guardarCuenta(page, 4, productos.efectivo, { cantidad: '2', opcion: /Grande/ });
    await boton(plano(page), 'Editar cuenta').click();
    await boton(plano(page), /Jugo E2E/).click();
    await boton(plano(page), 'Guardar cuenta').click();
    await expect(plano(page)).toContainText('Total estimado Bs 73.00');
    const [original] = await cuentas(consultar);
    expect(original).toMatchObject({ mesa_id: cuatro, caja_id: turno.id, version: 2 });
    expect(original.lineas).toHaveLength(2);
    await boton(plano(page), 'Ver mesas').click();
    await prepararTraslado(page, 4, 'Patio · Mesa 7', 'Cambio por lluvia');
    await expect(plano(page)).toContainText('Grande');
    await expect(plano(page)).toContainText('Total estimado Bs 73.00');

    const otra = await page.context().newPage();
    await otra.goto(new URL('/caja/pos', baseURL).href);
    await boton(otra, 'Mesas').click();
    await guardarCuenta(otra, 7, productos.qr);
    const [, rival] = await cuentas(consultar);
    const estadoAntes = await consultarEstadoComercial(consultar);

    await boton(plano(page), 'Confirmar traslado').click();
    await expect(plano(page).getByRole('alert')).toContainText('Mesa de destino ocupada');
    await expect(mesa(page, 4)).toContainText('Ocupada');
    await expect(mesa(page, 4)).toContainText('Bs 73.00');
    await expect(mesa(page, 7)).toContainText('Ocupada');
    expect(await cuentas(consultar)).toEqual([original, rival]);
    expect(await consultarEstadoComercial(consultar)).toEqual(estadoAntes);

    await boton(plano(otra), 'Ver mesas').click();
    await prepararTraslado(otra, 7, 'Sala · Mesa 8', 'Liberar Patio 7');
    await boton(plano(otra), 'Confirmar traslado').click();
    await expect(mesa(otra, 8)).toContainText('Bs 20.00');
    await prepararTraslado(page, 4, 'Patio · Mesa 7', 'Cambio por lluvia');
    // Chromium completa la acción real. Solo se descarta su respuesta.
    await page.evaluate(() => {
      const fetchOriginal = window.fetch;
      window.fetch = async (url, opciones) => {
        if (!new Headers(opciones?.headers).has('next-action')) return fetchOriginal(url, opciones);
        window.fetch = fetchOriginal;
        const respuesta = await fetchOriginal(url, opciones);
        await respuesta.text();
        throw new TypeError('Respuesta del traslado perdida');
      };
    });
    await boton(plano(page), 'Confirmar traslado').click();
    await expect(plano(page).getByRole('alert')).toContainText('Resultado del traslado sin confirmar');
    await expect(plano(page).getByRole('list', { name: 'Estado actual de las mesas' })).toContainText('Mesa 4 · Libre');
    await expect(plano(page).getByRole('list', { name: 'Estado actual de las mesas' })).toContainText('Mesa 7 · Ocupada');
    await expect(boton(plano(page), 'Volver a la cuenta')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(plano(page)).toBeVisible();
    const movidas = [{ ...original, mesa_id: siete, version: 3 }, { ...rival, mesa_id: ocho, version: 2 }];
    expect(await cuentas(consultar)).toEqual(movidas);

    await boton(plano(page), 'Recuperar traslado').click();
    await expect(plano(page).getByRole('status').filter({ hasText: 'Traslado recuperado' }))
      .toContainText('Traslado recuperado · Bs 73.00');
    await expect(mesa(page, 4)).toContainText('Libre');
    await expect(mesa(page, 7)).toContainText('Bs 73.00');
    await mesa(page, 7).click();
    await expect(plano(page)).toContainText('Versión 3');
    await expect(plano(page)).toContainText('Grande');
    await boton(plano(page), 'Ver mesas').click();
    await boton(plano(page), 'Volver al mostrador').click();
    await expect(boton(page, 'Proceder al Cobro (Bs 20.00)')).toBeEnabled();

    expect(await cuentas(consultar)).toEqual(movidas);
    const estadoDespues = await consultarEstadoComercial(consultar);
    expect({ ...estadoDespues, auditoria: estadoAntes.auditoria }).toEqual(estadoAntes);
    const eventos = await consultar(`
      SELECT motivo, antes->>'mesaId' AS origen, despues->>'destinoId' AS destino,
             despues->>'cuentaId' AS cuenta, despues->>'totalEstimado' AS total
      FROM eventos_auditoria WHERE evento = 'traslado_mesa' ORDER BY id
    `);
    expect(eventos).toEqual([
      { motivo: 'Liberar Patio 7', origen: siete, destino: ocho, cuenta: rival.id, total: '20' },
      { motivo: 'Cambio por lluvia', origen: cuatro, destino: siete, cuenta: original.id, total: '73' },
    ]);
  });
});

test.describe('Destinos de traslado', () => {
  test.use({ escenario: 'AI' });

  test('AI · carga, error, reintento, destino vacío y foco a 360 px', async ({
    page, turno, poolComercial, consultar,
  }) => {
    test.setTimeout(90_000);
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(
      "INSERT INTO mesas (zona, numero) VALUES ('Patio', 4)"
    ));
    await page.setViewportSize({ width: 360, height: 720 });
    await boton(page, 'Mesas').press('Enter');
    await guardarCuenta(page, 4, productos.efectivo);
    let soltar;
    const espera = new Promise(resolve => { soltar = resolve; });
    await page.route('**/caja/pos', async route => {
      await espera;
      await route.abort();
    }, { times: 1 });
    await boton(plano(page), 'Trasladar mesa').press('Enter');
    try {
      await expect(plano(page).getByRole('status')).toContainText('Procesando cuenta');
      await expect(plano(page).getByRole('heading')).toBeFocused();
    } finally {
      soltar();
    }
    await expect(plano(page).getByRole('alert')).toContainText('Sin respuesta del servidor');
    await boton(plano(page), 'Reintentar consulta de destinos').press('Enter');
    await expect(plano(page).getByRole('status')).toContainText('No hay mesas libres');
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(
      "INSERT INTO mesas (zona, numero) VALUES ('Patio', 7)"
    ));
    await boton(plano(page), 'Actualizar destinos').press('Enter');
    const destino = plano(page).getByLabel('Mesa de destino');
    await expect(destino).toBeEnabled();
    await destino.press('ArrowDown');
    await expect(destino).not.toHaveValue('');
    await page.keyboard.press('Tab');
    await expect(plano(page).getByLabel('Motivo del traslado')).toBeFocused();
    await page.keyboard.type('Cambio de ubicacion');
    await page.keyboard.press('Tab');
    await expect(boton(plano(page), 'Confirmar traslado')).toBeFocused();
    expect(await plano(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(boton(plano(page), 'Trasladar mesa')).toBeVisible();
    await expect(plano(page).getByRole('heading')).toBeFocused();
    expect(await cuentas(consultar)).toEqual([
      expect.objectContaining({ caja_id: turno.id, version: 1, venta_id: null }),
    ]);
    expect(await consultar("SELECT id FROM eventos_auditoria WHERE evento = 'traslado_mesa'")).toHaveLength(0);
  });
});
