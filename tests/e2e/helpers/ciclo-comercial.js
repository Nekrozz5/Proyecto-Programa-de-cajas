const { test: base, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { obtenerSslDesdeEntorno } = require('../../../database/postgres');
const { escenarios, estacion, productos } = require('./datos-comerciales');

const test = base.extend({
  escenario: [undefined, { option: true }],
  baseURL: async ({ escenario }, use) => {
    await use(`http://${escenarios[escenario]}.localhost:${process.env.POS_E2E_BOUND_PORT}`);
  },
  poolComercial: async ({ escenario }, use) => {
    await conBaseComercial(escenario, use);
  },
  consultar: async ({ poolComercial }, use) => {
    await use(async (sql, params) => (await poolComercial.query(sql, params)).rows);
  },
  fijarPrecio: async ({ poolComercial }, use) => {
    await use(({ nombre }, precio) => prepararEnBaseComercial(poolComercial, async cliente => {
      const resultado = await cliente.query('UPDATE productos SET precio = $1 WHERE nombre = $2', [precio, nombre]);
      expect(resultado.rowCount).toBe(1);
    }));
  },
  paginaAdmin: async ({ browser, baseURL }, use) => {
    const contexto = await browser.newContext({ baseURL, acceptDownloads: true });
    try {
      await use(await contexto.newPage());
    } finally {
      await contexto.close();
    }
  },
  turno: async ({ page, playwright, baseURL, consultar }, use) => {
    await iniciarCajero(page, playwright, baseURL);
    await abrirTurnoEnPos(page, '100');

    const [turno] = await consultar(`
      SELECT c.id, c.estado, c.monto_inicial::numeric(12, 2)::text, cf.nombre AS estacion, u.nombre AS operador
      FROM cajas c JOIN cajas_fisicas cf ON cf.id = c.caja_fisica_id
      JOIN usuarios u ON u.id = c.usuario_id
    `);
    expect(turno).toMatchObject({ estado: 'abierta', monto_inicial: '100.00', estacion, operador: 'Cajero E2E' });
    await expect(page.getByText(`Turno #${turno.id} (${estacion})`, { exact: false })).toBeVisible();
    await use(turno);
  },
});

async function conBaseComercial(escenario, usar, { soloLectura = true } = {}) {
  const url = JSON.parse(process.env.TENANT_DATABASE_URLS_JSON)[escenarios[escenario]];
  if (!/^\/pos_f3_[a-f0-9]{20}_\d+$/.test(new URL(url).pathname)) {
    throw new Error('La comprobación comercial requiere una base temporal del fixture.');
  }
  const pool = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: 5000,
    ssl: obtenerSslDesdeEntorno(),
    options: soloLectura ? '-c default_transaction_read_only=on' : '-c default_transaction_read_only=off',
  });
  try {
    return await usar(pool);
  } finally {
    await pool.end();
  }
}

async function prepararEnBaseComercial(pool, preparar) {
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN READ WRITE');
    const resultado = await preparar(cliente);
    await cliente.query('COMMIT');
    return resultado;
  } catch (error) {
    await cliente.query('ROLLBACK');
    throw error;
  } finally {
    cliente.release();
  }
}

async function iniciarCajero(page, playwright, baseURL, {
  operador = 'Cajero E2E', terminal = 'Terminal Comercial E2E',
} = {}) {
  const [arranque] = await Promise.all([
    page.waitForResponse((respuesta) => new URL(respuesta.url()).pathname === '/api/caja'),
    page.goto('/caja/pos'),
  ]);
  expect(arranque.status(), 'Respuesta inicial de /api/caja').toBe(200);
  const datos = await arranque.json();
  expect(datos.usuarios).toContainEqual(expect.objectContaining({ nombre: operador }));
  await expect(page.getByText('Iniciar Sesión en Caja', { exact: true })).toBeVisible({ timeout: 20_000 });
  const url = new URL(baseURL);
  const { host, origin } = url;
  url.hostname = '127.0.0.1';
  const configurador = await playwright.request.newContext({ baseURL: url.href, extraHTTPHeaders: { host, origin } });
  let codigo;
  try {
    const login = await configurador.post('/api/auth', {
      data: { accion: 'login', nombreUsuario: 'propietario e2e', pin: process.env.POS_E2E_CLAVE },
    });
    expect(login.status()).toBe(200);
    const respuesta = await configurador.post('/api/auth/device', { data: { accion: 'crear-desafio' } });
    expect(respuesta.status()).toBe(200);
    ({ desafio: { codigo } } = await respuesta.json());
  } finally {
    await configurador.dispose();
  }

  await page.getByRole('button', { name: 'Emparejar terminal' }).click();
  await page.getByLabel('Código de emparejamiento').fill(codigo);
  await page.getByLabel('Nombre de la terminal').fill(terminal);
  await page.getByRole('button', { name: 'Activar terminal' }).click();
  await expect(page.getByText('Terminal emparejada y lista para iniciar sesión.')).toBeVisible();
  await page.getByLabel('Selecciona tu Usuario').selectOption({ label: operador }, { timeout: 5000 });
  await page.getByLabel('PIN / Contraseña').fill(process.env.POS_E2E_PIN);
  await page.getByRole('button', { name: 'Ingresar a Caja' }).click();
  await expect(page.getByText('Estado: Sin Turno Abierto', { exact: true })).toBeVisible();
}

async function abrirTurnoEnPos(page, fondo) {
  await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill(fondo);
  // La primera recarga tras la apertura debe funcionar, aunque luego haya otra.
  const [recarga] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/caja',
      { timeout: 5000 }),
    page.getByRole('button', { name: 'Abrir Turno de Caja', exact: true }).click(),
  ]);
  expect(recarga.status(), 'Recarga de caja tras abrir turno').toBe(200);
  const { cajaAbierta, productos } = await recarga.json();
  expect(cajaAbierta?.estado).toBe('abierta');
  expect(Array.isArray(productos)).toBe(true);

  const pos = page.locator('[data-pos]');
  await expect(pos).toBeVisible();
  await expect(pos.getByText('Catálogo de Productos', { exact: true })).toBeVisible();
  await expect(pos.getByLabel('Buscar producto', { exact: true })).toBeEditable();
}

async function iniciarAdmin(page, rol = 'admin', ruta = '/admin/arqueos') {
  await page.goto(ruta);
  await expect(page.getByRole('heading', { name: 'Acceso Administrativo' })).toBeVisible({ timeout: 20_000 });
  await page.getByPlaceholder('Nombre de usuario').fill(rol === 'admin' ? 'administrador e2e' : 'propietario e2e');
  await page.getByPlaceholder('Ingresa tu PIN o contraseña').fill(process.env.POS_E2E_CLAVE);
  await page.getByRole('button', { name: 'Entrar al Panel Admin' }).click();
  await expect(page.getByRole('button', { name: 'Abrir menú de navegación', exact: true })).toBeVisible();
}

function elegirProducto(page, producto) {
  return page.getByRole('button', { name: producto.nombre, exact: true }).click();
}

async function abrirCobro(page, total) {
  await page.getByRole('button', { name: `Proceder al Cobro (Bs ${total.toFixed(2)})` }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobro y Salida de Cambio' });
  // Un pedido recuperado vuelve a verificar el catálogo antes de abrir el cobro.
  await expect(cobro).toBeVisible();
  return cobro;
}

async function confirmarVenta(page, cobro, metodo, total) {
  await cobro.getByRole('button', { name: `Confirmar Cobro (${metodo.toUpperCase()})` }).click();
  await expect(cobro).toBeHidden();
  const ticket = page.getByText(new RegExp(`^Último Ticket #\\d+: Cobrado Bs ${total.toFixed(2).replace('.', '\\.')} \\(${metodo.toUpperCase()}\\)$`));
  await expect(ticket).toBeVisible();
  return (await ticket.textContent()).match(/#(\d+)/)[1];
}

async function vender(page, producto, metodo, { recibido, efectivo, cambio } = {}) {
  await elegirProducto(page, producto);
  const cobro = await abrirCobro(page, producto.precio);
  const nombresPago = { efectivo: 'Efectivo', qr: 'QR', mixto: 'Mixto' };
  await cobro.getByRole('button', { name: nombresPago[metodo], exact: true }).click();
  if (metodo === 'mixto') {
    await cobro.getByLabel('Parte en Efectivo (Bs):').fill(String(efectivo));
    await expect(cobro.getByLabel('Parte por QR (Bs):')).toHaveValue(String(producto.precio - efectivo));
  }
  if (metodo === 'qr') {
    await cobro.getByLabel(/Comprobante QR/).fill('QR-E2E-20');
  }
  if (recibido !== undefined) {
    await cobro.getByLabel('Billete Recibido (Opcional):').fill(String(recibido));
    await expect(cobro.getByLabel('Cambio que Sale de Caja (Bs)')).toHaveValue(String(cambio));
  }
  const id = await confirmarVenta(page, cobro, metodo, producto.precio);
  if (cambio !== undefined) {
    await expect(page.getByText(`Cambio entregado: Bs ${cambio.toFixed(2)}`, { exact: true })).toBeVisible();
  }
  return id;
}

async function abrirArqueo(page, turno) {
  await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
  await page.getByRole('button', { name: /Cerrar Turno \(Arqueo\)/ }).click();
  const dialogo = page.getByRole('dialog', { name: `Cerrar Turno #${turno.id} (Arqueo Ciego)` });
  await expect(dialogo).toBeVisible();
  return dialogo;
}

async function cerrarTurno(page, turno, efectivo, qr, observaciones) {
  const dialogo = await abrirArqueo(page, turno);
  await dialogo.getByLabel(/Efectivo Físico Real Contado/).fill(String(efectivo));
  if (qr !== undefined) {
    await dialogo.getByLabel(/Total QR Conciliado/).fill(String(qr));
  }
  if (observaciones) {
    await dialogo.getByLabel('Observaciones de Cierre (obligatorias si hay diferencia):').fill(observaciones);
  }
  await dialogo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
  await expect(page.getByText(`Comprobante de Cierre Ciego (Turno #${turno.id})`, { exact: true })).toBeVisible();
  await expect(page.getByText(/Efectivo físico declarado:/)).toContainText(`Bs ${efectivo.toFixed(2)}`);
}

async function consultarArqueo(consultar, turno) {
  const [arqueo] = await consultar(`
    SELECT estado, round(efectivo_esperado::numeric, 2)::text AS efectivo_esperado,
      round(efectivo_real::numeric, 2)::text AS efectivo_real,
      round(diferencia_efectivo::numeric, 2)::text AS diferencia_efectivo,
      round(qr_esperado::numeric, 2)::text AS qr_esperado
    FROM cajas WHERE id = $1
  `, [turno.id]);
  return arqueo;
}

function consultarPagos(consultar, ventaId) {
  return consultar(`
    SELECT metodo_pago, round(monto::numeric, 2)::text AS monto
    FROM movimientos_pagos WHERE movimiento_id = $1 ORDER BY metodo_pago
  `, [ventaId]);
}

async function consultarStock(consultar, producto) {
  const [insumo] = await consultar('SELECT stock_actual FROM insumos WHERE nombre = $1', [producto.insumo]);
  return insumo.stock_actual;
}

function filaMovimiento(page, id) {
  return page.getByRole('row').filter({ has: page.getByRole('cell', { name: `#${id}`, exact: true }) });
}

async function apiNavegador(page, ruta, opciones) {
  return page.evaluate(async ({ ruta, opciones }) => {
    const respuesta = await fetch(ruta, opciones);
    return { status: respuesta.status, datos: await respuesta.json() };
  }, { ruta, opciones });
}

module.exports = {
  test, expect, estacion, productos, iniciarCajero, abrirTurnoEnPos, iniciarAdmin, elegirProducto, abrirCobro, confirmarVenta, vender,
  abrirArqueo, cerrarTurno, consultarArqueo, consultarPagos, consultarStock, filaMovimiento, apiNavegador,
  conBaseComercial, prepararEnBaseComercial,
};
