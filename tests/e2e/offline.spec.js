const { test, expect, productos, elegirProducto, abrirCobro, consultarStock, abrirArqueo, cerrarTurno, filaMovimiento, apiNavegador } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { escenariosOffline } = require('../postgres-fixture');

Object.assign(escenarios, escenariosOffline);
const producto = productos.efectivo;

async function leerVenta(page) {
  const ventas = await page.evaluate(() => new Promise((resolve, reject) => {
    const abrir = indexedDB.open('pos-offline-v1', 1);
    abrir.onerror = () => reject(abrir.error);
    abrir.onsuccess = () => {
      const db = abrir.result;
      const consulta = db.transaction('ventas_pendientes').objectStore('ventas_pendientes').getAll();
      consulta.onsuccess = () => resolve(consulta.result);
      consulta.onerror = () => reject(consulta.error);
      db.close();
    };
  }));
  expect(ventas).toHaveLength(1);
  return ventas[0];
}

async function cobrarSinRed(page) {
  await elegirProducto(page, producto);
  const cobro = await abrirCobro(page, producto.precio);
  await page.context().setOffline(true);
  await expect(page.getByText('Sin conexión', { exact: true })).toBeVisible();
  await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
  await expect(cobro).toBeHidden();
  await expect(page.getByText(/Guardada localmente/)).toBeVisible();
  const venta = await leerVenta(page);
  expect(venta.estado).toBe('pendiente');
  return venta;
}

async function comprobarConfirmacion(page, consultar, original) {
  await expect(page.getByText(/Sincronización completada/)).toBeVisible();
  const local = await leerVenta(page);
  expect(local).toMatchObject({ ...original, estado: 'sincronizada', errorMensaje: null });
  const ventas = await consultar(`
    SELECT m.id, m.clave_venta, m.usuario_id, m.caja_id, m.fecha_hora, p.metodo_pago, i.cantidad
    FROM movimientos m JOIN movimientos_pagos p ON p.movimiento_id = m.id
    JOIN movimientos_insumos i ON i.movimiento_id = m.id WHERE i.tipo = 'consumo_venta'
  `);
  expect(ventas).toEqual([{
    id: String(local.movimientoId), clave_venta: original.claveVenta,
    usuario_id: String(original.usuarioId), caja_id: String(original.cajaId),
    fecha_hora: new Date(original.timestamp), metodo_pago: 'efectivo', cantidad: 1,
  }]);
  expect(await consultarStock(consultar, producto)).toBe(9);
}

test.describe('Reconexión', () => {
  test.use({ escenario: 'L' });
  test('dos pestañas ven la misma cola y una sola venta confirmada', async ({ page, context, turno, consultar }) => {
    const segunda = await context.newPage();
    await segunda.goto('/caja/pos');
    await expect(segunda.getByText('Catálogo de Productos')).toBeVisible();
    const original = await cobrarSinRed(page);
    expect(String(original.cajaId)).toBe(turno.id);
    await expect(segunda.getByText(/1 pendiente/)).toBeVisible();
    let envios = 0;
    context.on('request', solicitud => {
      if (solicitud.method() === 'POST' && solicitud.headers()['next-action']) envios++;
    });
    await context.setOffline(false);
    await comprobarConfirmacion(page, consultar, original);
    await comprobarConfirmacion(segunda, consultar, original);
    expect(envios).toBe(1);
  });
});

test.describe('Transporte', () => {
  test.use({ escenario: 'M' });
  test('si se pierde la respuesta tras confirmar, recargar y reintentar conserva el ticket', async ({ page, context, turno, consultar }) => {
    const original = await cobrarSinRed(page);
    // Chromium hace el POST real. Se pierde la respuesta completa antes de que la lea React.
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        const respuesta = await original(...args);
        if (args[1]?.method === 'POST' && new Headers(args[1].headers).has('Next-Action')) {
          await respuesta.arrayBuffer();
          throw new TypeError('Respuesta perdida');
        }
        return respuesta;
      };
    });
    await context.setOffline(false);
    await expect.poll(() => consultar('SELECT id FROM movimientos WHERE caja_id = $1', [turno.id])).toHaveLength(1);
    await expect(page.getByText(/1 fallida/)).toBeVisible();
    await expect(page.getByText(/Sincronización completada/)).toHaveCount(0);
    await page.reload();
    await expect(page.getByText(/1 fallida/)).toBeVisible();
    expect(await leerVenta(page)).toMatchObject({ ...original, estado: 'con_error', tipoError: 'temporal', errorMensaje: expect.any(String) });
    await page.getByRole('button', { name: /Reintentar/ }).click();
    await comprobarConfirmacion(page, consultar, original);
  });
});

test.describe('Origen y autenticación', () => {
  test.use({ escenario: 'N' });
  test('la sesión expira, otro usuario no puede cobrarla y el original recupera la venta', async ({ page, context, turno, consultar }) => {
    const original = await cobrarSinRed(page);
    // La cookie caduca sin que la pestaña haya actualizado el usuario de la interfaz.
    await context.clearCookies({ name: 'pos_session' });
    await page.route('**/api/caja', route => route.abort());
    await context.setOffline(false);
    await expect(page.getByText(/1 fallida/)).toBeVisible();
    expect(await leerVenta(page)).toMatchObject({ tipoError: 'sesion', proximoIntento: null, intentos: 1 });

    const login = await apiNavegador(page, '/api/auth', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accion: 'login', nombreUsuario: 'administrador e2e', pin: process.env.POS_E2E_CLAVE }),
    });
    expect(login.status).toBe(200);
    await page.getByRole('button', { name: /Reintentar/ }).click();
    await expect.poll(async () => (await leerVenta(page)).intentos).toBe(2);
    expect(await leerVenta(page)).toMatchObject({ estado: 'con_error', tipoError: 'sesion', usuarioId: original.usuarioId });
    await page.unroute('**/api/caja');
    await page.reload();
    await expect(page.getByText(/otro operador/)).toBeVisible();
    await expect(page.getByRole('button', { name: /Reintentar/ })).toHaveCount(0);
    await expect(page.getByText(/Sincronización completada/)).toHaveCount(0);
    expect(await consultar('SELECT id FROM movimientos WHERE caja_id = $1', [turno.id])).toEqual([]);

    await context.clearCookies({ name: 'pos_session' });
    await page.reload();
    await page.getByLabel('Selecciona tu Usuario').selectOption({ label: 'Cajero E2E' });
    await page.getByLabel('PIN / Contraseña').fill(process.env.POS_E2E_PIN);
    await page.getByRole('button', { name: 'Ingresar a Caja' }).click();
    await page.getByRole('button', { name: /Reintentar/ }).click();
    await comprobarConfirmacion(page, consultar, original);
  });
});

test.describe('Turno cerrado', () => {
  test.use({ escenario: 'O' });
  test('un cierre en otra terminal deja el ticket en revisión incluso tras abrir otro turno', async ({ page, context, paginaAdmin, turno, consultar }) => {
    await paginaAdmin.context().addCookies(await context.cookies());
    const original = await cobrarSinRed(page);
    await paginaAdmin.goto('/caja/pos');
    await cerrarTurno(paginaAdmin, turno, 100, 0);
    await context.setOffline(false);
    await expect(page.getByText(/1 fallida/)).toBeVisible();
    await expect(page.getByText(/la caja no está abierta/)).toBeVisible();
    await expect(page.getByText(/Sincronización completada/)).toHaveCount(0);
    expect(await leerVenta(page)).toMatchObject({
      ...original, estado: 'con_error', tipoError: 'negocio', errorMensaje: expect.any(String), proximoIntento: null,
    });
    await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
    await page.getByRole('button', { name: /Reintentar/ }).click();
    await expect.poll(async () => (await leerVenta(page)).intentos).toBe(2);
    expect((await leerVenta(page)).cajaId).toBe(original.cajaId);
    expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
    expect(await consultarStock(consultar, producto)).toBe(10);
  });
});

test.describe('Cambio de negocio', () => {
  test.use({ escenario: 'P' });
  test('dos negocios con el mismo id de operador no comparten la cola ni pueden confirmar por el otro', async ({ page, context, turno, consultar, baseURL }) => {
    const otro = await context.newPage();
    await otro.goto(`http://cafeteria.localhost:${process.env.POS_E2E_BOUND_PORT}/caja/pos`);
    async function autenticar(pagina) {
      const respuesta = await apiNavegador(pagina, '/api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accion: 'login', nombreUsuario: 'propietario e2e', pin: process.env.POS_E2E_CLAVE }),
      });
      expect(respuesta.status).toBe(200);
      return respuesta.datos.usuario;
    }
    const a = await autenticar(page);
    const b = await autenticar(otro);
    expect(a.id).toBe(b.id);
    expect(a.tenantId).not.toBe(b.tenantId);
    await page.reload();
    const cookiesA = await context.cookies(baseURL);
    const sesionB = (await context.cookies(otro.url())).find(c => c.name === 'pos_session');
    const original = await cobrarSinRed(page);
    expect(original.tenantId).toBe(a.tenantId);
    expect(await otro.evaluate(async () => (await indexedDB.databases()).some(db => db.name === 'pos-offline-v1'))).toBe(false);

    // Reproduce una pestaña obsoleta con una sesión auténtica de otro negocio.
    await page.route('**/api/caja', route => route.abort());
    await context.addCookies([{ ...sesionB, domain: new URL(baseURL).hostname }]);
    await context.setOffline(false);
    await expect(page.getByText(/1 fallida/)).toBeVisible();
    expect(await leerVenta(page)).toMatchObject({ tipoError: 'sesion', tenantId: a.tenantId });
    expect(await consultar('SELECT id FROM movimientos WHERE caja_id = $1', [turno.id])).toEqual([]);
    await context.addCookies(cookiesA);
    await page.unroute('**/api/caja');
    await page.getByRole('button', { name: /Reintentar/ }).click();
    await comprobarConfirmacion(page, consultar, original);
  });
});

test.describe('Reintentos', () => {
  test.use({ escenario: 'Q' });
  test('la espera aumenta, se detiene tras tres fallos y admite recuperación manual', async ({ page, context, turno, consultar }) => {
    const original = await cobrarSinRed(page);
    expect(String(original.cajaId)).toBe(turno.id);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    let intentos = 0;
    await page.route('**/caja/pos', route => {
      if (route.request().method() !== 'POST') return route.continue();
      intentos++;
      return route.abort('failed');
    });
    await context.setOffline(false);
    for (const [indice, espera] of [5000, 15000, 60000].entries()) {
      await expect.poll(async () => (await leerVenta(page)).intentos).toBe(indice + 1);
      await expect(page.getByText(/1 fallida/)).toBeVisible();
      await page.clock.fastForward(espera - 1);
      expect(intentos).toBe(indice + 1);
      await page.clock.fastForward(1);
    }
    expect((await leerVenta(page)).proximoIntento).toBeNull();
    expect(intentos).toBe(3);
    await page.unroute('**/caja/pos');
    await page.clock.resume();
    const arqueo = await abrirArqueo(page, turno);
    await arqueo.getByLabel(/Efectivo Físico Real Contado/).fill('125');
    await arqueo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
    await expect(arqueo.getByText(/ventas locales sin confirmar/)).toBeVisible();
    expect(await consultar('SELECT estado FROM cajas WHERE id = $1', [turno.id])).toEqual([{ estado: 'abierta' }]);
    await arqueo.getByRole('button', { name: 'Cerrar modal' }).click();

    await page.getByRole('button', { name: /Reintentar/ }).click();
    await comprobarConfirmacion(page, consultar, original);
    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await page.getByRole('link', { name: /Historial del Turno/ }).click();
    await expect(filaMovimiento(page, (await leerVenta(page)).movimientoId)).toBeVisible();
  });
});

test.describe('Pestañas sin Web Locks', () => {
  test.use({ escenario: 'R' });
  test('si ambas envían, un fallo tardío no revierte la confirmación', async ({ page, context, turno, consultar }) => {
    const segunda = await context.newPage();
    await segunda.goto('/caja/pos');
    await expect(segunda.getByText('Catálogo de Productos')).toBeVisible();
    const original = await cobrarSinRed(page);
    expect(String(original.cajaId)).toBe(turno.id);
    for (const pestaña of [page, segunda]) {
      await pestaña.evaluate(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
    }
    const primeraEnviada = Promise.withResolvers();
    const confirmada = Promise.withResolvers();
    await page.route('**/caja/pos', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      primeraEnviada.resolve();
      await confirmada.promise;
      await route.abort('failed');
    });
    await segunda.route('**/caja/pos', async route => {
      await primeraEnviada.promise;
      await route.continue();
    });
    await context.setOffline(false);
    try {
      await comprobarConfirmacion(segunda, consultar, original);
    } finally {
      confirmada.resolve();
    }
    await comprobarConfirmacion(page, consultar, original);
  });
});
