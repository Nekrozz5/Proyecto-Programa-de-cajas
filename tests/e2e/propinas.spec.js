const {
  test, expect, iniciarAdmin, productos, elegirProducto, abrirCobro, confirmarVenta,
  consultarPagos, cerrarTurno, consultarArqueo, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');

test.use({ escenario: 'AL' });

// Espera la respuesta real antes de ocultarla. La transacción ya terminó cuando
// el navegador recibe el error. Solo se intercepta una acción de esta página.
async function perderRespuesta(page, marca) {
  await page.evaluate(marca => {
    const original = window.fetch;
    window.fetch = async (url, opciones) => {
      if (new Headers(opciones?.headers).has('next-action') && String(opciones.body).includes(marca)) {
        window.fetch = original;
        const respuesta = await original(url, opciones);
        await respuesta.arrayBuffer();
        throw new TypeError('Respuesta perdida en la prueba');
      }
      return original(url, opciones);
    };
  }, marca);
}

async function comprobarAncho(zona) {
  expect(await zona.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
}

test('AL · Propina voluntaria, respuesta perdida, reparto único, compensación y cierre por medio', async ({
  page, turno, paginaAdmin: admin, consultar, poolComercial,
}) => {
  test.setTimeout(120_000);
  const estrecha = { width: 360, height: 760 };
  await iniciarAdmin(admin);
  await admin.setViewportSize(estrecha);
  const panel = admin.getByRole('region', { name: 'Propinas del turno' });
  const abrir = panel.getByRole('button', { name: 'Ver propinas' });
  await abrir.focus();
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  const cortarConsulta = async ruta => {
    if (!ruta.request().headers()['next-action']) return ruta.continue();
    await espera;
    await ruta.abort();
  };
  await admin.route('**/admin/arqueos*', cortarConsulta);
  await abrir.press('Enter');
  try {
    await expect(panel.getByRole('status')).toContainText('Cargando propinas');
  } finally {
    liberar();
  }
  await expect(panel.getByRole('alert')).toContainText('No se pudo consultar');
  await admin.unroute('**/admin/arqueos*', cortarConsulta);
  await panel.getByRole('button', { name: 'Reintentar consulta' }).click();
  await expect(panel.getByText('Sin propinas en este turno.')).toBeVisible();

  await page.setViewportSize(estrecha);
  await elegirProducto(page, productos.efectivo);
  await elegirProducto(page, productos.qr);
  const cobro = await abrirCobro(page, 45);
  const importe = cobro.getByLabel('Propina voluntaria (Bs)', { exact: true });
  await expect(importe).toHaveValue('0');
  await importe.fill('0.001');
  const confirmar = cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' });
  await expect(confirmar).toBeDisabled();
  await importe.fill('5,00');
  await expect(confirmar).toBeDisabled();
  await importe.press('Tab');
  const medio = cobro.getByLabel('Medio de la propina');
  await expect(medio).toBeFocused();
  const aceptar = cobro.getByRole('checkbox', { name: /Confirmo la propina/ });
  await aceptar.check();
  await medio.selectOption('qr');
  await expect(aceptar).not.toBeChecked();
  await medio.selectOption('efectivo');
  await aceptar.press('Space');
  await expect(cobro.getByText(/Productos Bs 45.00 · Propina Bs 5.00/)).toBeVisible();
  await comprobarAncho(cobro);
  await page.keyboard.press('Escape');
  await expect(cobro).toBeHidden();
  await abrirCobro(page, 45);
  await expect(importe).toHaveValue('0');
  await cobro.getByLabel(/Descuento Ticket/).fill('5');
  await cobro.getByLabel('Motivo del descuento').fill('Descuento ordinario');
  await importe.fill('5');
  await aceptar.check();
  await expect(cobro.getByText(/Productos Bs 40.00 · Propina Bs 5.00/)).toBeVisible();
  await cobro.getByRole('button', { name: 'Exacto' }).click();
  await expect(cobro.getByLabel(/Billete Recibido/)).toHaveValue('45');
  await cobro.getByLabel(/Billete Recibido/).fill('50');
  await expect(cobro.getByLabel(/Cambio que Sale/)).toHaveValue('5');
  await perderRespuesta(page, 'propina');
  await confirmar.click();
  await cobro.getByRole('button', { name: 'Recuperar resultado' }).click();
  await expect(cobro).toBeHidden();
  await expect(page.getByText(/Productos Bs 40.00 · Propina Bs 5.00 en efectivo/)).toBeVisible();
  await expect(page.getByText(/Total Bs 45.00/)).toBeVisible();
  const ventas = await consultar(`SELECT m.id, m.monto::numeric(12,2)::text, m.cambio::numeric(12,2)::text,
    m.monto_recibido::numeric(12,2)::text, p.importe::numeric(12,2)::text, p.medio, p.receptor_id = m.usuario_id AS receptor
    FROM movimientos m JOIN propinas p ON m.id = p.venta_id`);
  expect(ventas).toEqual([{ id: expect.any(String), monto: '40.00', cambio: '5.00', monto_recibido: '50.00',
    importe: '5.00', medio: 'efectivo', receptor: true }]);
  const id = ventas[0].id;
  expect(await consultarPagos(consultar, id)).toEqual([{ metodo_pago: 'efectivo', monto: '40.00' }]);

  await panel.getByRole('button', { name: 'Actualizar propinas' }).click();
  const fila = panel.getByRole('article', { name: `Propina de venta #${id}` });
  await expect(fila).toContainText('Sin liquidaciones');
  await comprobarAncho(panel);
  const pagar = fila.getByRole('button', { name: 'Registrar liquidación' });
  const confirmarPago = fila.getByLabel(/Confirmo el pago/);
  const propietario = fila.getByLabel(/Propietario E2E/);
  await propietario.check();
  await confirmarPago.check();
  const activar = activo => prepararEnBaseComercial(poolComercial, cliente =>
    cliente.query("UPDATE usuarios SET activo = $1 WHERE rol = 'propietario'", [activo]));
  await activar(0);
  try {
    await pagar.click();
    await expect(panel.getByRole('alert')).toContainText('Selecciona usuarios activos');
    expect(await consultar('SELECT clave FROM operaciones_propina')).toEqual([]);
  } finally {
    await activar(1);
  }
  await panel.getByRole('button', { name: 'Reintentar consulta' }).click();
  await fila.getByLabel(/Cajero E2E/).check();
  await propietario.check();
  await fila.getByLabel(/Administrador E2E/).check();
  await expect(fila).toContainText('#1 · Bs 1.67 / #2 · Bs 1.67 / #3 · Bs 1.66');
  await confirmarPago.check();
  await perderRespuesta(admin, 'liquidar');
  await pagar.press('Enter');
  await panel.getByRole('button', { name: 'Reintentar operación' }).click();
  await expect(panel.getByRole('status')).toContainText('Operación ya registrada');
  await expect(fila).toContainText('Liquidación #1');
  expect(await consultar('SELECT reparto FROM operaciones_propina')).toEqual([{ reparto: [
    { usuarioId: 1, importe: 1.67 }, { usuarioId: 2, importe: 1.67 }, { usuarioId: 3, importe: 1.66 },
  ] }]);
  await fila.getByLabel('Motivo de la compensación').fill('Reintegro total de prueba');
  await fila.getByLabel(/Confirmo el reintegro/).check();
  await fila.getByRole('button', { name: 'Registrar compensación' }).click();
  await expect(fila).toContainText('Compensación #2');
  await expect(fila).toContainText('Bs -1.66');
  await expect(fila).toContainText('Reintegro total de prueba');

  await elegirProducto(page, productos.mixto);
  await abrirCobro(page, 30);
  await expect(importe).toHaveValue('0');
  await confirmarVenta(page, cobro, 'efectivo', 30);
  await elegirProducto(page, productos.mixto);
  await abrirCobro(page, 30);
  await cobro.getByRole('button', { name: 'Mixto', exact: true }).click();
  await importe.fill('3.25');
  await medio.selectOption('qr');
  await aceptar.check();
  await expect(cobro.getByText('Efectivo Bs 15.00 · QR Bs 18.25')).toBeVisible();
  const mixta = await confirmarVenta(page, cobro, 'mixto', 30);
  expect(await consultarPagos(consultar, mixta)).toEqual([
    { metodo_pago: 'efectivo', monto: '15.00' }, { metodo_pago: 'qr', monto: '15.00' },
  ]);
  expect(await consultar('SELECT medio FROM propinas ORDER BY venta_id')).toEqual([{ medio: 'efectivo' }, { medio: 'qr' }]);
  await cerrarTurno(page, turno, 190, 18.25);
  expect(await consultarArqueo(consultar, turno)).toMatchObject({
    estado: 'cerrada', efectivo_esperado: '190.00', diferencia_efectivo: '0.00', qr_esperado: '18.25',
  });
  await admin.reload();
  await abrir.click();
  const alCierre = panel.getByText('En custodia al cierre').locator('..');
  await expect(alCierre).toContainText('Efectivo Bs 5.00 · QR Bs 3.25');
  await propietario.check();
  await confirmarPago.check();
  await pagar.click();
  await expect(fila).toContainText('Liquidación #3');
  await expect(panel.getByText('En custodia ahora').locator('..')).toContainText('Efectivo Bs 0.00 · QR Bs 3.25');
  await expect(alCierre).toContainText('Efectivo Bs 5.00 · QR Bs 3.25');
  expect(await consultarArqueo(consultar, turno)).toMatchObject({ efectivo_esperado: '190.00', qr_esperado: '18.25' });
});
