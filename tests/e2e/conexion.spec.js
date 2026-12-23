const {
  test, expect, productos, elegirProducto, abrirCobro, confirmarVenta, consultarStock,
} = require('./helpers/ciclo-comercial');

const pausa = page => page.getByRole('dialog', { name: 'Sin conexión' });
const ventas = consultar => consultar('SELECT id, origen_offline, sincronizado_en FROM movimientos');

async function preparar(page) {
  await elegirProducto(page, productos.efectivo);
  return abrirCobro(page, 25);
}

test.describe('Corte durante un cobro', () => {
  test.use({ escenario: 'S' });
  test('la caja se bloquea y la reconexión no envía la venta', async ({ page, context, turno, consultar }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const cobro = await preparar(page);
    await context.setOffline(true);
    await expect(pausa(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+3');
    await expect(pausa(page)).toBeVisible();
    await expect(page.locator('[data-pos-cobro-dialogo] button[form="venta-pos"]')).toBeDisabled();
    await page.evaluate(() => document.querySelector('#venta-pos').requestSubmit());
    expect(await ventas(consultar)).toEqual([]);
    await context.setOffline(false);
    await expect(pausa(page)).toHaveCount(0);
    await expect(cobro).toBeVisible();
    expect(await ventas(consultar)).toEqual([]);
    expect(await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name)))
      .not.toContain('pos-offline-v1');
    const id = await confirmarVenta(page, cobro, 'efectivo', 25);
    expect(await ventas(consultar)).toEqual([{ id, origen_offline: false, sincronizado_en: null }]);
  });
});

test.describe('El navegador tiene red y el servidor no responde', () => {
  test.use({ escenario: 'T' });
  test('una respuesta ajena no habilita la caja', async ({ page, turno, consultar }) => {
    const cobro = await preparar(page);
    await page.route('**/api/health', ruta => ruta.fulfill({ status: 200, body: '<html>Acceso a red</html>' }));
    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect(pausa(page)).toBeVisible();
    expect(await ventas(consultar)).toEqual([]);
    await page.unroute('**/api/health');
    await pausa(page).getByRole('button', { name: 'Comprobar conexión' }).click();
    await expect(pausa(page)).toHaveCount(0);
    await confirmarVenta(page, cobro, 'efectivo', 25);
  });
});

test.describe('Respuesta interrumpida', () => {
  test.use({ escenario: 'U' });
  test('perder la respuesta tras confirmar permite recuperar un solo cobro', async ({ page, turno, consultar }) => {
    const cobro = await preparar(page);
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        const res = await original(...args);
        if (args[1]?.method === 'POST' && new Headers(args[1].headers).has('Next-Action')) {
          window.fetch = original;
          throw new TypeError('Respuesta interrumpida');
        }
        return res;
      };
    });
    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect(cobro.getByText(/Sin confirmación del servidor/)).toBeVisible();
    const existentes = await ventas(consultar);
    expect(existentes).toHaveLength(1);
    await cobro.getByRole('button', { name: 'Reintentar con la misma clave' }).click();
    await expect(cobro).toBeHidden();
    expect(await ventas(consultar)).toEqual(existentes);
    expect(await consultar('SELECT movimiento_id FROM movimientos_pagos')).toEqual([{ movimiento_id: existentes[0].id }]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(9);
  });
});

test.describe('Cambio de versión', () => {
  test.use({ escenario: 'V' });
  test('se conserva un pendiente previo sin cargarlo en la caja ni reenviarlo', async ({ page, turno, consultar }) => {
    const anterior = await page.evaluate(async () => {
      const { usuarioSesion: usuario, cajaAbierta: caja } = await (await fetch('/api/caja')).json();
      const claveVenta = crypto.randomUUID();
      const origen = { tenantId: usuario.tenantId, usuarioId: usuario.id, cajaId: caja.id };
      const venta = { ...origen, claveVenta, estado: 'pendiente', timestamp: new Date().toISOString(),
        payload: { ...origen, claveVenta, origen_offline: true, metodoPago: 'efectivo', montoEfectivo: 25,
          items: [{ productoId: 1, cantidad: 1 }] } };
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('pos-offline-v1', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('ventas_pendientes', { keyPath: 'claveVenta' });
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const tx = req.result.transaction('ventas_pendientes', 'readwrite');
          tx.objectStore('ventas_pendientes').put(venta);
          tx.oncomplete = () => { req.result.close(); resolve(venta); };
          tx.onabort = () => reject(tx.error);
        };
      });
    });
    const enviados = [];
    page.on('request', req => { if (req.postData()?.includes(anterior.claveVenta)) enviados.push(req.url()); });
    await page.reload();
    await preparar(page);
    await expect(page.getByText(/Ver tickets locales|Reintentar ticket/)).toHaveCount(0);
    expect(await page.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('pos-offline-v1');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const filas = req.result.transaction('ventas_pendientes').objectStore('ventas_pendientes').getAll();
        filas.onsuccess = () => { req.result.close(); resolve(filas.result); };
      };
    }))).toEqual([anterior]);
    expect(enviados).toEqual([]);
    expect(await ventas(consultar)).toEqual([]);
  });
});
