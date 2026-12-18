const {
  test, expect, iniciarCajero, iniciarAdmin, elegirProducto, productos, abrirArqueo, cerrarTurno,
  consultarPagos, consultarStock, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');

const boton = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const mesa4 = page => boton(page, /Mesa 4/);
const panel = page => page.getByRole('dialog', { name: /Mesas por zona|Mesa 4/ });

async function prepararPedido(page) {
  await boton(page, 'Mesas').click();
  await expect(mesa4(page)).toContainText('Libre');
  await mesa4(page).click();
  await panel(page).getByLabel('Personas').fill('2');
  await boton(panel(page), /Cafe E2E/).click();
  await page.getByLabel(/Grande/).check();
  await boton(page, 'Agregar a la mesa').click();
}

test.describe('Cuentas compartidas', () => {
  test.use({ escenario: 'AF' });

  test('AF · dos cajeros disputan Patio 4, cancelan y recuperan el cobro único', async ({
    page, turno, paginaAdmin: segunda, playwright, baseURL, poolComercial, consultar,
  }) => {
    test.setTimeout(120_000);
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO mesas (zona, numero) VALUES ('Patio', 4), ('Sala', 7);
      INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        SELECT tenant_id, 'Segundo E2E', 'segundo e2e', pin_o_password, rol FROM usuarios WHERE rol = 'user';
      INSERT INTO cajas_fisicas (nombre) VALUES ('Segunda E2E');
      INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño', 1);
      INSERT INTO producto_grupos_modificadores (producto_id, grupo_id)
        SELECT p.id, g.id FROM productos p, grupos_modificadores g WHERE p.nombre = 'Cafe E2E';
      INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional)
        SELECT id, 'Grande', 1.50 FROM grupos_modificadores;
    `));
    await iniciarCajero(segunda, playwright, baseURL, { operador: 'Segundo E2E', terminal: 'Segunda E2E' });
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial)
        SELECT u.id, c.id, 100 FROM usuarios u, cajas_fisicas c
        WHERE u.nombre = 'Segundo E2E' AND c.nombre = 'Segunda E2E'
    `));
    await Promise.all([page.reload(), segunda.reload()]);
    await Promise.all([page, segunda].map(prepararPedido));
    await Promise.all([page, segunda].map(p => boton(p, 'Guardar cuenta').click()));
    for (const p of [page, segunda]) {
      await expect(panel(p).getByText(/Cuenta guardada|Mesa ocupada/)).toBeVisible();
    }
    const [cuenta] = await consultar('SELECT caja_id, version, total_estimado::text FROM cuentas_mesa');
    expect(cuenta).toMatchObject({ version: 1, total_estimado: '26.5' });
    const [titular, otra] = String(cuenta.caja_id) === String(turno.id) ? [page, segunda] : [segunda, page];
    await expect(panel(otra)).toContainText('Mesa ocupada');
    await boton(otra, 'Recargar mesas sin guardar').click();
    await expect(mesa4(otra)).toBeDisabled();
    await expect(mesa4(otra)).toContainText('Otro titular');
    await expect(mesa4(otra)).not.toContainText('Bs');
    await titular.reload();
    await boton(titular, 'Mesas').click();
    await expect(mesa4(titular)).toContainText('Bs 26.50');
    await mesa4(titular).click();
    await expect(panel(titular)).toContainText('Grande');
    await boton(titular, 'Editar cuenta').click();
    await titular.getByLabel('Cantidad de Cafe E2E').fill('2');
    await boton(titular, 'Guardar cuenta').click();
    await expect(panel(titular)).toContainText('Versión 2');
    await expect(panel(titular)).toContainText('Bs 53.00');
    await boton(titular, 'Cobrar mesa').click();
    await boton(titular, 'Cancelar cobro').click();
    await expect(panel(titular)).toContainText('Ocupada');
    await boton(titular, 'Ver mesas').click();
    await expect(mesa4(titular)).toContainText('Ocupada');
    await boton(titular, 'Volver al mostrador').click();

    const original = { id: cuenta.caja_id };
    const cierre = await abrirArqueo(titular, original);
    await cierre.getByLabel(/Efectivo Físico Real Contado/).fill('100');
    await boton(cierre, 'Declarar Efectivo y Cerrar Caja').click();
    await expect(titular.getByText(/Hay cuentas de mesa abiertas/).first()).toBeVisible();
    expect(await consultar('SELECT version, venta_id FROM cuentas_mesa')).toEqual([{ version: 2, venta_id: null }]);
    expect(await consultar('SELECT id FROM movimientos')).toHaveLength(0);
    expect(await consultar('SELECT id FROM movimientos_pagos')).toHaveLength(0);
    expect(await consultar('SELECT caja_id FROM correos_cierre')).toHaveLength(0);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(10);

    await titular.reload();
    await elegirProducto(titular, productos.qr);
    await boton(titular, 'Mesas').click();
    await mesa4(titular).click();
    await boton(titular, 'Cobrar mesa').click();
    await titular.getByLabel(/Efectivo recibido/).fill('60');
    await expect(panel(titular)).toContainText('Cambio Bs 7.00');
    // Chromium resuelve el subdominio del negocio. Descartar solo la respuesta ya recibida.
    await titular.evaluate(() => {
      const original = window.fetch;
      window.fetch = async (url, opciones) => {
        if (!new Headers(opciones?.headers).has('next-action')) return original(url, opciones);
        window.fetch = original;
        const respuesta = await original(url, opciones);
        await respuesta.text();
        throw new TypeError('Respuesta perdida tras el envío');
      };
    });
    await boton(titular, 'Confirmar cobro de mesa').click();
    await expect(panel(titular)).toContainText('Resultado sin confirmar');
    const ventas = await consultar('SELECT id, monto::numeric(12,2)::text, caja_id FROM movimientos');
    expect(ventas).toEqual([{ id: expect.anything(), monto: '53.00', caja_id: original.id }]);
    await boton(titular, 'Recuperar resultado').click();
    await expect(panel(titular)).toContainText('recuperada');
    await expect(mesa4(titular)).toContainText('Libre');
    await boton(titular, 'Volver al mostrador').click();
    await expect(boton(titular, 'Proceder al Cobro (Bs 20.00)')).toBeEnabled();
    await titular.reload();
    await cerrarTurno(titular, original, 153, 0);
    expect(await consultar('SELECT venta_id FROM cuentas_mesa')).toEqual([{ venta_id: ventas[0].id }]);
    expect(await consultar('SELECT id FROM movimientos')).toEqual([{ id: ventas[0].id }]);
    expect(await consultarPagos(consultar, ventas[0].id)).toEqual([{ metodo_pago: 'efectivo', monto: '53.00' }]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(8);
    expect(await consultar('SELECT id FROM detalle_movimientos_modificadores')).toHaveLength(1);
  });
});

test.describe('Salón', () => {
  test.use({ escenario: 'AG' });

  test('AG · carga, error, reintento, vacío y alta por teclado en pantalla estrecha', async ({
    page, poolComercial, consultar,
  }) => {
    test.setTimeout(90_000);
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial)
        SELECT u.id, c.id, 0 FROM usuarios u, cajas_fisicas c WHERE u.rol = 'admin'
    `));
    await iniciarAdmin(page);
    await page.goto('/caja/pos');
    await page.setViewportSize({ width: 360, height: 720 });
    await expect(boton(page, 'Mesas')).toBeEnabled();
    let soltar;
    const espera = new Promise(resolve => { soltar = resolve; });
    await page.route('**/caja/pos', async route => {
      await espera;
      await route.abort();
    }, { times: 1 });
    await boton(page, 'Mesas').press('Enter');
    try {
      await expect(panel(page)).toContainText('Cargando mesas');
    } finally {
      soltar();
    }
    await expect(panel(page)).toContainText('Sin respuesta del servidor');
    await boton(page, 'Reintentar').press('Enter');
    await expect(panel(page)).toContainText('Aún no hay mesas');
    for (const zona of ['Patio', 'Sala']) {
      await page.getByText('Añadir mesa', { exact: true }).press('Enter');
      await page.getByLabel('Zona', { exact: true }).fill(zona);
      await page.getByLabel('Número de mesa').fill('4');
      await boton(page, 'Crear mesa').press('Enter');
      await expect(boton(page, zona)).toHaveAttribute('aria-pressed', 'true');
    }
    await boton(page, 'Patio').press('Enter');
    await mesa4(page).press('Enter');
    await expect(panel(page)).toContainText('Nueva cuenta');
    expect(await panel(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(mesa4(page)).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(boton(page, 'Mesas')).toBeFocused();

    await boton(page, 'Mesas').click();
    await mesa4(page).click();
    await boton(panel(page), /Jugo E2E/).click();
    await page.getByLabel('Cantidad de Jugo E2E').fill('2');
    await boton(page, 'Guardar cuenta').click();
    await boton(page, 'Cobrar mesa').click();
    await boton(page, 'QR').click();
    await boton(page, 'Confirmar cobro de mesa').click();
    await expect(panel(page)).toContainText('Stock insuficiente');
    expect(await consultar('SELECT id FROM movimientos')).toHaveLength(0);
    expect(await consultarStock(consultar, productos.qr)).toBe(1);
    await boton(page, 'Cancelar cobro').click();
    await boton(page, 'Editar cuenta').click();
    await page.getByLabel('Cantidad de Jugo E2E').fill('1');
    await boton(page, 'Guardar cuenta').click();
    await boton(page, 'Cobrar mesa').click();
    await boton(page, 'Mixto').click();
    await page.getByLabel('Descuento (Bs)').fill('0,50');
    await page.getByLabel('Motivo del descuento').fill('Promoción');
    await page.getByLabel('Parte en efectivo (Bs)').fill('10');
    await expect(panel(page)).toContainText('QR Bs 9.50');
    await boton(page, 'Confirmar cobro de mesa').click();
    await expect(panel(page)).toContainText('confirmada · Bs 19.50');
    await expect(mesa4(page)).toContainText('Libre');
    const [venta] = await consultar('SELECT id FROM movimientos');
    expect(await consultarPagos(consultar, venta.id)).toEqual([
      { metodo_pago: 'efectivo', monto: '10.00' }, { metodo_pago: 'qr', monto: '9.50' },
    ]);
    expect(await consultarStock(consultar, productos.qr)).toBe(0);
  });
});
