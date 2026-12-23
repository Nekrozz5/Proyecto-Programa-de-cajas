const { test, expect, iniciarAdmin, prepararEnBaseComercial, productos } = require('./helpers/ciclo-comercial');
const { consultarEstadoComercial } = require('./helpers/datos-comerciales');
const { leerPdfEtiquetas } = require('./helpers/lectura-etiquetas');

test.use({ escenario: 'etiquetas', viewport: { width: 360, height: 800 } });

test('lote mixto, cambio de precio, respuesta perdida y lectura tras recargar', async ({
  paginaAdmin: admin, page, turno, poolComercial, consultar, fijarPrecio,
}) => {
  await prepararEnBaseComercial(poolComercial, cliente => cliente.query(
    "UPDATE productos SET codigo_barras = '000123' WHERE nombre = $1", [productos.efectivo.nombre]
  ));
  await admin.setViewportSize({ width: 360, height: 800 });
  await iniciarAdmin(admin, 'admin', '/admin/catalogo');
  const abrir = () => admin.getByRole('button', { name: 'Etiquetas', exact: true }).click();
  await abrir();
  const panel = admin.getByRole('region', { name: 'Lote de etiquetas' });
  const cafe = panel.getByLabel('Seleccionar Cafe E2E');
  const jugo = panel.getByLabel('Seleccionar Jugo E2E');
  const copias = panel.getByLabel('Copias de Cafe E2E');
  const previa = panel.getByRole('button', { name: 'Vista previa' });
  const asignar = panel.getByRole('button', { name: 'Asignar códigos' });
  const precio = panel.getByLabel('Mostrar precio base');
  const estado = () => consultarEstadoComercial(consultar);
  const antes = await estado();
  await cafe.press('Space');
  await jugo.check();
  await expect(copias).toHaveValue('1');
  await expect(precio).not.toBeChecked();
  await copias.fill('1000');
  await expect(previa).toBeDisabled();
  await copias.fill('2');
  await precio.check();
  await previa.press('Enter');
  await expect(panel.getByText('Pendiente de asignación')).toBeVisible();
  await expect(panel.getByText('POS-2', { exact: true })).toBeVisible();
  await expect(panel.getByText(/Etiquetas listas/)).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /imprimir/i })).toHaveCount(0);
  expect(await estado()).toEqual(antes);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);

  await fijarPrecio(productos.efectivo, 26.50);
  await asignar.click();
  await expect(panel.getByRole('alert')).toContainText('Bs 25.00 → Bs 26.50');
  const actualizado = await estado();
  expect(JSON.parse(actualizado.productos)[1].codigo_barras).toBeNull();

  // Entregar el POST al servidor y perder únicamente su respuesta ya completada.
  await admin.evaluate(() => {
    const original = window.fetch;
    window.fetch = async function (url, init) {
      const respuesta = await original.call(this, url, init);
      if (new Headers(init?.headers).has('next-action')) {
        window.fetch = original;
        await respuesta.arrayBuffer();
        throw new TypeError('Respuesta perdida en el ensayo');
      }
      return respuesta;
    };
  });
  await asignar.click();
  await expect(panel.getByRole('alert')).toContainText('No se recibió la confirmación');
  const confirmado = await estado();
  expect(JSON.parse(confirmado.productos).map(p => p.codigo_barras)).toEqual(['000123', 'POS-2', null]);
  expect({ ...confirmado, productos: null }).toEqual({ ...actualizado, productos: null });
  await asignar.click();
  await expect(panel.getByText('Etiquetas listas · 3 copias')).toBeVisible();
  await expect(asignar).toHaveCount(0);
  expect(await estado()).toEqual(confirmado);

  await admin.reload();
  await abrir();
  await cafe.check();
  await jugo.check();
  await copias.fill('2');
  await previa.click();
  await expect(panel.getByText('Etiquetas listas · 3 copias')).toBeVisible();
  await expect(panel.locator('code')).toHaveText(['000123', 'POS-2']);
  await expect(panel.getByText(/Bs /)).toHaveCount(0);

  const lector = page.getByLabel('Escanear código', { exact: true });
  for (const [codigo, total] of [['000123', '26.50'], ['000123', '53.00'], ['POS-2', '73.00']]) {
    await lector.fill(codigo);
    await lector.press('Enter');
    await expect(page.getByRole('button', { name: `Proceder al Cobro (Bs ${total})` })).toBeVisible();
  }
  expect(turno.estado).toBe('abierta');
  expect(await estado()).toEqual(confirmado);
});

test.describe('Impresión del lote confirmado', () => {
  test.use({ escenario: 'impresionEtiquetas' });

  test('imprime, cancela y reimprime las barras que resuelve Caja sin escrituras', async ({
    paginaAdmin: admin, page, turno, poolComercial, consultar, fijarPrecio,
  }) => {
    test.setTimeout(75_000);
    await prepararEnBaseComercial(poolComercial, async cliente => {
      await cliente.query("UPDATE productos SET codigo_barras = '000123' WHERE id = 1");
      await cliente.query("UPDATE productos SET codigo_barras = '95010939' WHERE id = 3");
      await cliente.query('UPDATE insumos SET stock_actual = 3 WHERE id = 2');
    });
    await admin.setViewportSize({ width: 360, height: 800 });
    await iniciarAdmin(admin, 'admin', '/admin/catalogo');
    await admin.getByRole('button', { name: 'Etiquetas', exact: true }).click();
    // Sustituir solo el diálogo nativo. El documento, sus estilos y sus barras los produce el POS.
    await admin.evaluate(() => {
      const abrir = window.open;
      window.impresionesE2E = 0;
      window.open = (...args) => {
        const ventana = abrir(...args);
        ventana.addEventListener('afterprint', e => {
          if (e.detail !== 'cancelación simulada') e.stopImmediatePropagation();
        });
        ventana.print = () => { window.impresionesE2E++; };
        return ventana;
      };
    });
    const panel = admin.getByRole('region', { name: 'Lote de etiquetas' });
    const imprimir = panel.getByRole('button', { name: 'Imprimir etiquetas', exact: true });
    const reimprimir = panel.getByRole('button', { name: 'Reimprimir etiquetas', exact: true });
    const actualizar = panel.getByRole('button', { name: 'Actualizar vista previa' });
    const precio = panel.getByLabel('Mostrar precio base');
    const estado = async () => ({
      ...await consultarEstadoComercial(consultar),
      versiones: await consultar('SELECT id, xmin::text AS version FROM productos ORDER BY id'),
    });
    const abrirDocumento = async boton => {
      const nueva = admin.context().waitForEvent('page');
      await boton.press('Enter');
      return nueva;
    };
    const dialogos = () => admin.evaluate(() => window.impresionesE2E);
    const cancelar = async documento => {
      const cerrada = documento.waitForEvent('close');
      await documento.evaluate(() => {
        window.dispatchEvent(new CustomEvent('afterprint', { detail: 'cancelación simulada' }));
      });
      await cerrada;
    };

    await panel.getByLabel('Seleccionar Cafe E2E').check();
    await panel.getByLabel('Seleccionar Jugo E2E').check();
    await panel.getByLabel('Seleccionar Sandwich E2E').check();
    await panel.getByLabel('Copias de Cafe E2E').fill('2');
    await panel.getByLabel('Formato de Sandwich E2E').selectOption('EAN8');
    await precio.check();
    await panel.getByRole('button', { name: 'Vista previa', exact: true }).click();
    await expect(panel.getByText('Pendiente de asignación')).toBeVisible();
    await expect(imprimir).toHaveCount(0);
    await panel.getByRole('button', { name: 'Asignar códigos' }).click();
    await expect(panel.getByText('Etiquetas listas · 4 copias')).toBeVisible();
    const confirmado = await estado();

    await panel.getByLabel('Papel').selectOption('etiqueta');
    await panel.getByLabel('Ancho (mm)').fill('20');
    await panel.getByLabel('Alto (mm)').fill('20');
    await expect(imprimir).toBeDisabled();
    await expect(panel.getByText(/Para este lote, usa entre/)).toBeVisible();
    expect(await dialogos()).toBe(0);
    await panel.getByRole('button', { name: /Usar 50 × \d+ mm/ }).click();
    await panel.getByLabel('Alto (mm)').fill('40');
    await expect(panel.getByText(/Tamaño real 50 × 40 mm. Imprime al 100/)).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);

    const recuperadas = [];
    const esperadas = [
      [{ codigo: '000123', formato: 'Code128' }, productos.efectivo],
      [{ codigo: '000123', formato: 'Code128' }, productos.efectivo],
      [{ codigo: 'POS-2', formato: 'Code128' }, productos.qr],
      [{ codigo: '95010939', formato: 'EAN8' }, productos.mixto],
    ];
    for (const intento of [1, 2]) {
      const documento = await abrirDocumento(intento === 1 ? imprimir : reimprimir);
      await expect.poll(dialogos).toBe(intento);
      const pdf = await documento.pdf({ preferCSSPageSize: true, scale: 1, displayHeaderFooter: false });
      for (const dpi of [203, 300]) {
        const paginas = await leerPdfEtiquetas(pdf, [[null], [null], [null], [null]], dpi);
        expect(paginas).toHaveLength(4);
        for (const [i, hoja] of paginas.entries()) {
          const [lectura, articulo] = esperadas[i];
          expect(Math.abs(hoja.ancho - 50)).toBeLessThan(0.4);
          expect(Math.abs(hoja.alto - 40)).toBeLessThan(0.4);
          expect(hoja.lecturas).toEqual([[lectura]]);
          expect(hoja.texto.replace(/\s+/g, ' ').trim()).toBe(
            `${articulo.nombre} Bs ${articulo.precio.toFixed(2)} ${lectura.codigo}`
          );
          if (dpi === 203) recuperadas.push([hoja.lecturas[0][0].codigo, articulo.nombre]);
        }
      }
      await cancelar(documento);
      expect(await estado()).toEqual(confirmado);
    }

    const lector = page.getByLabel('Escanear código', { exact: true });
    const cantidades = new Map();
    for (const [codigo, producto] of recuperadas) {
      await lector.fill(codigo);
      await lector.press('Enter');
      await expect(page.locator('#estado-lectura')).toHaveText(`Agregado · ${producto}`);
      const cantidad = (cantidades.get(producto) ?? 0) + 1;
      cantidades.set(producto, cantidad);
      await expect(page.getByRole('spinbutton', { name: `Cantidad de ${producto}` })).toHaveValue(String(cantidad));
    }
    expect([...cantidades.values()]).toEqual([4, 2, 2]);
    expect(turno.estado).toBe('abierta');
    expect(await estado()).toEqual(confirmado);

    const red = await admin.context().newCDPSession(admin);
    const normal = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
    await red.send('Network.emulateNetworkConditionsByRule', {
      matchedNetworkConditions: [{ ...normal, latency: 5000, urlPattern: admin.url() }],
    });
    const enCurso = admin.waitForRequest(r => r.method() === 'POST' && !!r.headers()['next-action']);
    const cortado = await abrirDocumento(reimprimir);
    const cerrado = cortado.waitForEvent('close');
    const bloqueo = admin.getByRole('dialog', { name: 'Sin conexión' });
    try {
      await enCurso;
      await red.send('Network.emulateNetworkConditionsByRule', {
        matchedNetworkConditions: [{ ...normal, offline: true, urlPattern: '' }],
      });
      await red.send('Network.overrideNetworkState', { ...normal, offline: true });
      await expect.poll(() => admin.evaluate(() => navigator.onLine)).toBe(false);
      await expect(bloqueo).toBeVisible();
      await cerrado;
    } finally {
      await red.send('Network.emulateNetworkConditionsByRule', { matchedNetworkConditions: [] });
      await red.send('Network.overrideNetworkState', { ...normal, offline: false });
    }
    await expect.poll(() => admin.evaluate(() => navigator.onLine)).toBe(true);
    await expect(bloqueo).toBeHidden({ timeout: 15_000 });
    await red.detach();
    await expect(reimprimir).toBeEnabled();
    expect(await dialogos()).toBe(2);
    expect(await estado()).toEqual(confirmado);

    await fijarPrecio(productos.efectivo, 26.50);
    for (const [cambiar, mensaje] of [
      [async () => {}, 'Cambió el catálogo.'],
      [() => prepararEnBaseComercial(poolComercial, c => c.query("UPDATE productos SET codigo_barras = '000124' WHERE id = 1")), 'Cambió el catálogo.'],
      [() => prepararEnBaseComercial(poolComercial, c => c.query('UPDATE productos SET activo = 0 WHERE id = 3')), 'está inactivo'],
    ]) {
      await cambiar();
      const editado = await estado();
      const rechazada = await abrirDocumento(panel.getByRole('button', { name: /^(Re)?imprimir etiquetas$/i }));
      await expect.poll(() => rechazada.isClosed()).toBe(true);
      await expect(panel.getByRole('alert')).toContainText(mensaje);
      await expect(panel.getByRole('alert')).toContainText('Actualiza la vista previa dentro del POS');
      expect(await estado()).toEqual(editado);
      await actualizar.click();
      if (mensaje === 'está inactivo') await expect(panel.getByRole('alert')).toContainText(mensaje);
      else await expect(imprimir).toBeEnabled();
    }
    expect(await dialogos()).toBe(2);

    await panel.getByRole('button', { name: 'Quitar Sandwich E2E' }).click();
    await precio.uncheck();
    await panel.getByRole('button', { name: 'Vista previa', exact: true }).click();
    await panel.getByLabel('Papel').selectOption('a4');
    await panel.getByLabel('Alto (mm)').fill('30');
    await fijarPrecio(productos.efectivo, 27.50);
    const sinPrecio = await estado();
    const a4 = await abrirDocumento(imprimir);
    await expect.poll(dialogos).toBe(3);
    const pdf = await a4.pdf({ preferCSSPageSize: true, scale: 1, displayHeaderFooter: false });
    const hojas = await leerPdfEtiquetas(pdf, [[10, 62, 114].map(x => ({ x, y: 10, ancho: 50, alto: 30 }))], 203);
    expect(hojas).toHaveLength(1);
    expect(Math.abs(hojas[0].ancho - 210)).toBeLessThan(0.4);
    expect(Math.abs(hojas[0].alto - 297)).toBeLessThan(0.4);
    expect(hojas[0].texto).not.toContain('Bs');
    expect(hojas[0].lecturas).toEqual(['000124', '000124', 'POS-2'].map(codigo => [{ codigo, formato: 'Code128' }]));
    await cancelar(a4);
    expect(await estado()).toEqual(sinPrecio);
  });
});
