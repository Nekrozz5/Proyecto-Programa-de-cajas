const { test, expect, productos, elegirProducto, abrirCobro, consultarStock, consultarPagos, abrirArqueo, cerrarTurno, filaMovimiento, apiNavegador } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { escenariosOffline } = require('../postgres-fixture');

test.skip(true, 'Ventas offline en desarrollo.');
Object.assign(escenarios, escenariosOffline);
const producto = productos.efectivo;

async function leerCola(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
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
}

async function leerVenta(page) {
  const ventas = await leerCola(page);
  expect(ventas).toHaveLength(1);
  return ventas[0];
}

async function cobrarSinRed(page, { descuento, recibido } = {}) {
  await elegirProducto(page, producto);
  const cobro = await abrirCobro(page, producto.precio);
  await page.context().setOffline(true);
  await expect(page.getByText('Sin conexión', { exact: true })).toBeVisible();
  if (descuento) {
    await cobro.getByLabel(/Descuento Ticket/).fill(descuento);
    await cobro.getByPlaceholder('Motivo del descuento').fill('Promoción del turno');
  }
  if (recibido) await cobro.getByLabel(/Billete Recibido/).fill(recibido);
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
  test('dos pestañas ven el precio en revisión y recuperan el mismo ticket', async ({ page, context, turno, consultar, fijarPrecio }) => {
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
    await fijarPrecio(producto, 25.01);
    await context.setOffline(false);
    await expect(page.getByText(/El importe cobrado sin conexión difiere del catálogo vigente/)).toBeVisible();
    await expect(segunda.getByText(/1 fallida/)).toBeVisible();
    expect(await leerVenta(page)).toMatchObject({
      ...original, estado: 'con_error', tipoError: 'negocio', proximoIntento: null, intentos: 1,
      errorMensaje: expect.stringContaining('El importe cobrado sin conexión difiere del catálogo vigente'),
    });
    expect(await consultar('SELECT id FROM movimientos WHERE caja_id = $1', [turno.id])).toEqual([]);
    expect(await consultarStock(consultar, producto)).toBe(10);

    await fijarPrecio(producto, producto.precio);
    await page.getByRole('button', { name: /Reintentar/ }).click();
    await comprobarConfirmacion(page, consultar, original);
    await comprobarConfirmacion(segunda, consultar, original);
    expect(envios).toBe(2);
  });
});

test.describe('Transporte', () => {
  test.use({ escenario: 'M' });
  test('si se pierde la respuesta tras confirmar, recargar y reintentar conserva el ticket', async ({ page, context, turno, consultar }) => {
    const original = await cobrarSinRed(page, { descuento: '0.01', recibido: '30.07' });
    await expect(page.getByText(/Cobrado Bs 24\.99/)).toBeVisible();
    await expect(page.getByText('Cambio entregado: Bs 5.08', { exact: true })).toBeVisible();
    expect(original.payload).toMatchObject({
      claveVenta: original.claveVenta, descuento: 0.01, montoEfectivo: 24.99,
      montoQr: 0, montoRecibido: 30.07, cambioEntregado: 5.08,
    });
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
    const ventas = await consultar(`
      SELECT m.monto::text, m.descuento_total::text, m.monto_recibido::text, m.cambio::text, p.monto::text AS pago
      FROM movimientos m JOIN movimientos_pagos p ON p.movimiento_id = m.id WHERE m.clave_venta = $1
    `, [original.claveVenta]);
    expect(ventas).toEqual([{ monto: '24.99', descuento_total: '0.01', monto_recibido: '30.07', cambio: '5.08', pago: '24.99' }]);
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
    const tieneCola = await otro.evaluate(async () =>
      (await indexedDB.databases()).some(db => db.name === 'pos-offline-v1'));
    if (tieneCola) {
      expect(await leerCola(otro)).toEqual([]);
    }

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

for (const [escenario, fallo] of Object.entries({ S: 'apertura', T: 'cuota', U: 'aborto', V: 'incierto' })) {
  test.describe(`OFF-001 · ${fallo}`, () => {
    test.use({ escenario });
    test.beforeEach(async ({ poolComercial, page }) => {
      // Solo en la base temporal de este caso, antes de cargar el catálogo.
      const cliente = await poolComercial.connect();
      try {
        await cliente.query('BEGIN READ WRITE');
        await cliente.query(`
          WITH grupo AS (
            INSERT INTO grupos_modificadores (nombre) VALUES ('Sabor E2E') RETURNING id
          ), opcion AS (
            INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional)
            SELECT id, 'Vainilla E2E', 1 FROM grupo
          )
          INSERT INTO producto_grupos_modificadores (producto_id, grupo_id)
          SELECT p.id, g.id FROM productos p CROSS JOIN grupo g WHERE p.nombre = $1
        `, [producto.nombre]);
        await cliente.query('COMMIT');
      } catch (error) {
        await cliente.query('ROLLBACK');
        throw error;
      } finally {
        cliente.release();
      }
      if (fallo === 'apertura') await page.addInitScript(() => {
        const abrir = indexedDB.open.bind(indexedDB);
        indexedDB.open = (...args) => {
          const solicitud = abrir(...args);
          if (args[0] === 'pos-offline-v1') {
            solicitud.addEventListener('success', () => {
              window.conexionPOS = solicitud.result;
              delete indexedDB.open;
            });
          }
          return solicitud;
        };
      });
    });

    test('recupera el carrito y confirma un solo movimiento con consumo', async ({ page, context, turno, consultar }) => {
      if (fallo === 'apertura') await comprobarLecturaFallida(page, turno, consultar);
      await elegirProducto(page, producto);
      await page.getByText('Vainilla E2E', { exact: true }).click();
      await page.getByRole('button', { name: /Agregar al (pedido|carrito)/i }).click();
      await page.getByTitle('Sumar 1 unidad').click();
      await elegirProducto(page, productos.qr);
      const cobro = await abrirCobro(page, 72);
      await cobro.getByLabel(/Descuento Ticket/).fill('2.50');
      await cobro.getByPlaceholder('Motivo del descuento').fill('Promoción del turno');
      await context.setOffline(true);
      await expect(page.getByText('Sin conexión', { exact: true })).toBeVisible();
      const confirmar = cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' });
      await provocarFallo(page, fallo);
      await confirmar.click();
      await expect(cobro.getByText(/Error al procesar/)).toBeVisible();
      await expect(page.getByText(/guardada localmente|Último Ticket/i)).toHaveCount(0);
      await expect(page.getByText('Bs 26.00 × 2 = Bs 52.00')).toBeVisible();
      await expect(page.getByText('Bs 20.00 × 1 = Bs 20.00')).toBeVisible();
      await expect(page.getByText('Vainilla E2E (+Bs 1.00)')).toBeVisible();
      await expect(cobro.getByLabel(/Descuento Ticket/)).toHaveValue('2.50');
      await expect(cobro.getByPlaceholder('Motivo del descuento')).toHaveValue('Promoción del turno');
      const intento = await page.evaluate(() => window.intentoPOS);
      expect(intento).toMatchObject({ fallo, clave: expect.any(String) });
      expect(await leerCola(page)).toEqual(fallo === 'incierto' ? [intento.venta] : []);
      if (fallo === 'incierto') {
        await cobro.getByLabel(/Descuento Ticket/).fill('1.50');
        await confirmar.click();
        await expect(cobro.getByText(/La clave ya tiene otro registro/)).toBeVisible();
        expect(await leerVenta(page)).toEqual(intento.venta);
        await cobro.getByLabel(/Descuento Ticket/).fill('2.50');
      }
      if (fallo === 'cuota') {
        // El reintento se confirma aunque falle la notificación posterior a la escritura.
        await page.evaluate(() => {
          const emitir = window.dispatchEvent.bind(window);
          window.dispatchEvent = evento => {
            if (evento.type !== 'pos:ventas-pendientes') return emitir(evento);
            delete window.dispatchEvent;
            window.avisoFallido = true;
            throw new Error('Aviso local fallido');
          };
        });
      }
      await confirmar.click();
      await expect(cobro).toBeHidden();
      if (fallo === 'cuota') expect(await page.evaluate(() => window.avisoFallido)).toBe(true);
      await expect(page.getByText(/Guardada localmente/)).toBeVisible();
      await expect(page.getByText('El carrito está vacío')).toBeVisible();
      const original = await leerVenta(page);
      expect(original.claveVenta).toBe(intento.clave);
      expect(original.estado).toBe('pendiente');
      if (intento.venta) expect(original.payload).toEqual(intento.venta.payload);
      if (fallo === 'incierto') expect(original).toEqual(intento.venta);
      expect(original.payload).toMatchObject({
        claveVenta: original.claveVenta, descuento: 2.5, montoEfectivo: 69.5,
        items: [{ cantidad: 2, modificadores: [expect.anything()] }, { cantidad: 1, modificadores: [] }],
      });
      await context.setOffline(false);
      await expect(page.getByText(/Sincronización completada/)).toBeVisible();
      const local = await leerVenta(page);
      expect(local).toMatchObject({ ...original, estado: 'sincronizada' });
      expect(await consultar(`
        SELECT id, clave_venta, monto = 69.50 AS importe_correcto, fecha_hora
        FROM movimientos WHERE caja_id = $1
      `, [turno.id])).toEqual([{
        id: String(local.movimientoId), clave_venta: original.claveVenta,
        importe_correcto: true, fecha_hora: new Date(original.timestamp),
      }]);
      expect(await consultarPagos(consultar, local.movimientoId)).toEqual([{ metodo_pago: 'efectivo', monto: '69.50' }]);
      expect(await consultar(`
        SELECT i.nombre, m.cantidad, i.stock_actual FROM movimientos_insumos m
        JOIN insumos i ON i.id = m.insumo_id
        WHERE m.movimiento_id = $1 AND m.tipo = 'consumo_venta' ORDER BY i.nombre
      `, [local.movimientoId])).toEqual([
        { nombre: producto.insumo, cantidad: 2, stock_actual: 8 },
        { nombre: productos.qr.insumo, cantidad: 1, stock_actual: 0 },
      ]);
    });
  });
}

async function comprobarLecturaFallida(page, turno, consultar) {
  const arqueo = await abrirArqueo(page, turno);
  await arqueo.getByLabel(/Efectivo Físico Real Contado/).fill('100');
  await page.evaluate(() => {
    const leer = IDBIndex.prototype.getAll;
    IDBIndex.prototype.getAll = function (...args) {
      if (this.objectStore.name !== 'ventas_pendientes') return leer.apply(this, args);
      IDBIndex.prototype.getAll = leer;
      throw new DOMException('Lectura de pendientes fallida', 'UnknownError');
    };
  });
  const envios = [];
  const registrar = r => { if (r.method() === 'POST' && r.headers()['next-action']) envios.push(r); };
  page.on('request', registrar);
  await arqueo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
  await expect(page.getByText(/Lectura de pendientes fallida/)).toBeVisible();
  page.off('request', registrar);
  expect(envios).toHaveLength(0);
  expect(await consultar('SELECT estado FROM cajas WHERE id = $1', [turno.id])).toEqual([{ estado: 'abierta' }]);
  await arqueo.getByRole('button', { name: 'Cerrar modal' }).click();
}

async function provocarFallo(page, fallo) {
  await page.evaluate(tipo => {
    window.intentoPOS = {};
    crypto.randomUUID = () => {
      delete crypto.randomUUID;
      window.intentoPOS.clave = crypto.randomUUID();
      return window.intentoPOS.clave;
    };
    if (tipo === 'apertura') {
      // Simular el cierre inesperado de la conexión previamente abierta por el catálogo.
      window.conexionPOS.close();
      window.conexionPOS.dispatchEvent(new Event('close'));
      indexedDB.open = () => {
        delete indexedDB.open;
        window.intentoPOS.fallo = tipo;
        throw new DOMException('Apertura fallida', 'UnknownError');
      };
      return;
    }
    const agregar = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (venta) {
      if (this.name !== 'ventas_pendientes') return agregar.apply(this, arguments);
      IDBObjectStore.prototype.add = agregar;
      Object.assign(window.intentoPOS, { fallo: tipo, venta });
      if (tipo === 'cuota') throw new DOMException('Cuota agotada', 'QuotaExceededError');
      const solicitud = agregar.call(this, venta);
      // El navegador ya recibió el alta, pero el llamador pierde la respuesta.
      if (tipo === 'incierto') throw new Error('Resultado desconocido');
      window.intentoPOS.fallo = null;
      solicitud.addEventListener('success', () => {
        window.intentoPOS.fallo = tipo;
        this.transaction.abort();
      });
      return solicitud;
    };
  }, fallo);
}
