const {
  test, expect, productos, iniciarCajero, elegirProducto, abrirCobro, vender,
  consultarStock, filaMovimiento,
} = require('./helpers/ciclo-comercial');
const { escenarios, prepararDatosComerciales } = require('./helpers/datos-comerciales');
const { crearUsuarioEnTenant } = require('../../server/repositories/auth.repo');

// El fixture ya reserva este negocio sin datos comerciales para pruebas de aislamiento.
escenarios.tickets = 'otro-negocio';
test.use({ escenario: 'tickets' });

async function prepararNegocio(pool) {
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN READ WRITE');
    await prepararDatosComerciales(cliente);
    const tenant = process.env.POS_E2E_OTRO_TENANT_ID;
    await crearUsuarioEnTenant(cliente, tenant, 'Propietario E2E', 'propietario e2e', process.env.POS_E2E_CLAVE, 'propietario');
    await crearUsuarioEnTenant(cliente, tenant, 'Cajero E2E', 'cajero e2e', process.env.POS_E2E_PIN, 'user');
    await cliente.query('COMMIT');
  } catch (error) {
    await cliente.query('ROLLBACK');
    throw error;
  } finally {
    cliente.release();
  }
}

async function leerCola(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const abrir = indexedDB.open('pos-offline-v1', 1);
    abrir.onerror = () => reject(abrir.error);
    abrir.onsuccess = () => {
      const db = abrir.result;
      const tx = db.transaction('ventas_pendientes');
      const consulta = tx.objectStore('ventas_pendientes').getAll();
      tx.oncomplete = () => { db.close(); resolve(consulta.result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }));
}

function esAccion(solicitud) {
  return solicitud.method() === 'POST' && Boolean(solicitud.headers()['next-action']);
}

test('ticket original, recuperación y copias consultan la venta sin volver a cobrar', async ({
  page, context, playwright, baseURL, poolComercial, consultar,
}) => {
  test.setTimeout(120_000);
  await prepararNegocio(poolComercial);
  await page.addInitScript(() => {
    window.dialogosTicket = [];
    window.modoImpresion = 'error';
    window.print = () => {
      const recibo = document.querySelector('article[aria-label="Recibo interno"]');
      window.dialogosTicket.push(recibo?.innerText);
      if (window.modoImpresion === 'error') throw new Error('Impresora ausente');
      if (window.modoImpresion === 'cancelar') window.dispatchEvent(new Event('afterprint'));
    };
  });
  await iniciarCajero(page, playwright, baseURL);
  await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100');
  await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
  await expect(page.getByText('Catálogo de Productos', { exact: true })).toBeVisible();

  const cafe = productos.efectivo;
  const sandwich = productos.mixto;
  const jugo = productos.qr;
  const recibo = page.getByRole('article', { name: 'Recibo interno' });
  const imprimir = page.getByRole('button', { name: 'Imprimir', exact: true });
  const imprimirAhora = page.getByRole('button', { name: 'Imprimir ahora' });
  const leerDialogos = () => page.evaluate(() => window.dialogosTicket);
  const cerrarVista = () => page.getByRole('button', { name: 'Cerrar vista previa' }).click();
  const ventas = () => consultar("SELECT id, clave_venta FROM movimientos WHERE categoria_contable = 'venta' ORDER BY id");
  async function verificarVenta(id, monto, producto) {
    const filas = await consultar(`
      SELECT m.monto::numeric(12,2)::text AS total,
        ARRAY(SELECT p.monto::numeric(12,2)::text FROM movimientos_pagos p WHERE p.movimiento_id = m.id) AS pagos,
        ARRAY(SELECT i.cantidad::numeric(18,4)::text FROM movimientos_insumos i
          WHERE i.movimiento_id = m.id AND i.tipo = 'consumo_venta') AS consumos
      FROM movimientos m WHERE m.id = $1
    `, [id]);
    expect(filas).toEqual([{ total: monto, pagos: [monto], consumos: ['1.0000'] }]);
    expect(await consultarStock(consultar, producto)).toBe(producto.stock - 1);
  }

  let primera;
  await test.step('El original requiere un clic y un fallo del diálogo permite preparar una copia', async () => {
    primera = await vender(page, cafe, 'efectivo', { recibido: 30, cambio: 5 });
    await imprimir.click();
    await expect(recibo.getByText(`Movimiento #${primera}`, { exact: true })).toBeVisible();
    await expect(recibo).toContainText(/Recibido\s*30,00/);
    await expect(recibo).toContainText(/Cambio\s*5,00/);
    await expect(recibo.getByText('COPIA', { exact: true })).toHaveCount(0);
    expect(await leerDialogos()).toEqual([]);

    await imprimirAhora.click();
    await expect(page.getByText(/No se pudo abrir el diálogo/)).toBeVisible();
    await page.evaluate(() => { window.modoImpresion = 'esperar'; });
    await page.getByRole('button', { name: 'Preparar copia' }).click();
    await expect(recibo.getByText('COPIA', { exact: true })).toBeVisible();
    await imprimirAhora.dblclick();
    await expect.poll(async () => (await leerDialogos()).length).toBe(2);
    await expect(imprimirAhora).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    await expect(page.getByText(/La salida en papel se comprueba/)).toBeVisible();
    const [original, copia] = await leerDialogos();
    expect(original).toContain(`Movimiento #${primera}`);
    expect(original).not.toContain('COPIA');
    expect(copia).toContain('COPIA');
    expect(await ventas()).toHaveLength(1);
    await verificarVenta(primera, '25.00', cafe);
  });

  let segunda;
  await test.step('El cobro siguiente conserva su clave tras perder la respuesta y recupera el detalle como copia', async () => {
    await elegirProducto(page, sandwich);
    const cobro = await abrirCobro(page, sandwich.precio);
    await cobro.getByLabel(/Descuento Ticket/).fill('2.50');
    await cobro.getByPlaceholder('Motivo del descuento').fill('Promoción de prueba');
    await cobro.getByLabel(/Billete Recibido/).fill('50');
    await page.evaluate(() => {
      const fetchReal = window.fetch;
      window.fetch = async (...args) => {
        const respuesta = await fetchReal(...args);
        if (args[1]?.method === 'POST' && new Headers(args[1].headers).has('Next-Action')) {
          window.fetch = fetchReal;
          await respuesta.arrayBuffer();
          throw new TypeError('Respuesta del cobro perdida');
        }
        return respuesta;
      };
    });
    const confirmar = cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' });
    await confirmar.click();
    await expect(cobro.getByText(/Error al procesar/)).toBeVisible();
    const confirmadas = await ventas();
    expect(confirmadas).toHaveLength(2);
    segunda = confirmadas[1].id;
    await confirmar.click();
    await expect(cobro).toBeHidden();
    await expect(page.getByText(`Último Ticket #${segunda}: Cobrado Bs 27.50 (EFECTIVO)`, { exact: true })).toBeVisible();
    await expect(page.getByText('Entregó cliente: Bs 0.00', { exact: true })).toHaveCount(0);
    await imprimir.click();
    await expect(recibo.getByText(`Movimiento #${segunda}`, { exact: true })).toBeVisible();
    await expect(recibo.getByText('COPIA', { exact: true })).toBeVisible();
    await expect(recibo).toContainText(/Descuento\s*-2,50/);
    await expect(recibo).toContainText(/Recibido\s*50,00/);
    await expect(recibo).toContainText(/Cambio\s*22,50/);
    await cerrarVista();
    expect(await ventas()).toEqual(confirmadas);
    await verificarVenta(segunda, '27.50', sandwich);
  });

  await test.step('La copia de historial sigue la selección aun cuando llega tarde una lectura anterior', async () => {
    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await page.getByRole('link', { name: /Historial del Turno/ }).click();
    const primeraEnviada = Promise.withResolvers();
    const liberar = Promise.withResolvers();
    await page.route('**/caja/movimientos', async ruta => {
      if (esAccion(ruta.request()) && ruta.request().postData()?.includes(`"${primera}"`)) {
        primeraEnviada.resolve();
        await liberar.promise;
      }
      await ruta.continue();
    });
    try {
      await filaMovimiento(page, primera).getByRole('button', { name: 'Reimprimir' }).click();
      await primeraEnviada.promise;
      await filaMovimiento(page, segunda).getByRole('button', { name: 'Reimprimir' }).click();
      await expect(page.getByRole('region', { name: `Vista previa del ticket #${primera}` })).toHaveCount(0);
    } finally {
      liberar.resolve();
    }
    await expect(recibo.getByText(`Movimiento #${segunda}`, { exact: true })).toBeVisible();
    await expect(recibo.getByText('COPIA', { exact: true })).toBeVisible();
    await page.unroute('**/caja/movimientos');
    await page.evaluate(() => { window.modoImpresion = 'cancelar'; });
    await imprimirAhora.click();
    await expect(page.getByText(/La salida en papel se comprueba/)).toBeVisible();
    expect((await leerDialogos()).at(-1)).toContain(`Movimiento #${segunda}`);
    await cerrarVista();

    await filaMovimiento(page, primera).getByRole('button', { name: 'Reimprimir' }).click();
    await expect(recibo.getByText(`Movimiento #${primera}`, { exact: true })).toBeVisible();
    const cookies = await context.cookies(baseURL);
    await context.clearCookies({ name: 'pos_session' });
    try {
      await imprimirAhora.click();
      await expect(page.getByText('Comprobante no disponible para este turno o sesión.')).toBeVisible();
      await expect(recibo).toHaveCount(0);
    } finally {
      await context.addCookies(cookies);
    }
    await page.getByRole('button', { name: 'Reintentar consulta' }).click();
    await expect(recibo.getByText(`Movimiento #${primera}`, { exact: true })).toBeVisible();
    await expect(recibo.getByText('COPIA', { exact: true })).toBeVisible();
    expect(await leerDialogos()).toHaveLength(3);
    expect(await ventas()).toHaveLength(2);
    await verificarVenta(primera, '25.00', cafe);
    await verificarVenta(segunda, '27.50', sandwich);
    await imprimirAhora.click();
    await expect(page.getByText(/La salida en papel se comprueba/)).toBeVisible();
  });

  await test.step.skip('El ticket local espera la confirmación y conserva su único registro en la cola', async () => {
    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await page.getByRole('link', { name: /Punto de Venta \(Cobrar\)/ }).click();
    await elegirProducto(page, jugo);
    const cobro = await abrirCobro(page, jugo.precio);
    await context.setOffline(true);
    await expect(page.getByText('Sin conexión', { exact: true })).toBeVisible();
    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect(page.getByText(/Guardada localmente — pendiente de confirmación/)).toBeVisible();
    await expect(imprimir).toHaveCount(0);
    const colaInicial = await leerCola(page);
    expect(colaInicial).toHaveLength(1);
    expect(colaInicial[0].estado).toBe('pendiente');

    const enviada = Promise.withResolvers();
    const liberar = Promise.withResolvers();
    await page.route('**/caja/pos', async ruta => {
      if (esAccion(ruta.request()) && ruta.request().postData()?.includes(colaInicial[0].claveVenta)) {
        enviada.resolve();
        await liberar.promise;
      }
      await ruta.continue();
    });
    try {
      await context.setOffline(false);
      await enviada.promise;
      await expect(imprimir).toHaveCount(0);
      expect(await ventas()).toHaveLength(2);
    } finally {
      liberar.resolve();
    }
    await expect(imprimir).toBeEnabled();
    await page.unroute('**/caja/pos');
    const colaFinal = await leerCola(page);
    expect(colaFinal).toEqual([expect.objectContaining({
      claveVenta: colaInicial[0].claveVenta, estado: 'sincronizada',
    })]);
    const id = String(colaFinal[0].movimientoId);
    await imprimir.click();
    await expect(recibo.getByText(`Movimiento #${id}`, { exact: true })).toBeVisible();
    await expect(recibo.getByText('COPIA', { exact: true })).toBeVisible();
    await imprimirAhora.click();
    await expect(page.getByText(/La salida en papel se comprueba/)).toBeVisible();
    expect((await leerDialogos()).at(-1)).toContain(`Movimiento #${id}`);
    const confirmadas = await ventas();
    expect(confirmadas).toHaveLength(3);
    expect(confirmadas[2]).toEqual({ id, clave_venta: colaInicial[0].claveVenta });
    await verificarVenta(id, '20.00', jugo);
  });

  await test.step('Cerrar la sesión descarta una lectura que ya respondió al operador anterior', async () => {
    const dialogosAntesDeSalir = await leerDialogos();
    await page.evaluate(() => {
      const fetchReal = window.fetch;
      window.fetch = async (...args) => {
        const respuesta = await fetchReal(...args);
        if (args[1]?.method === 'POST' && new Headers(args[1].headers).has('Next-Action')) {
          window.fetch = fetchReal;
          await new Promise(resolve => { window.liberarLecturaTicket = resolve; });
        }
        return respuesta;
      };
    });
    await page.getByRole('button', { name: 'Preparar copia' }).click();
    await expect.poll(() => page.evaluate(() => typeof window.liberarLecturaTicket)).toBe('function');
    try {
      await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
      await page.getByRole('button', { name: 'Salir', exact: true }).click();
      await expect(page.getByText('Iniciar Sesión en Caja', { exact: true })).toBeVisible();
    } finally {
      await page.evaluate(() => window.liberarLecturaTicket?.());
    }
    await expect(recibo).toHaveCount(0);
    await expect(imprimirAhora).toHaveCount(0);
    expect(await leerDialogos()).toEqual(dialogosAntesDeSalir);
  });
});
