const {
  test, expect, productos, vender, elegirProducto, abrirCobro, cerrarTurno,
  consultarArqueo, consultarPagos, consultarStock, filaMovimiento, iniciarAdmin, confirmarVenta,
} = require('./helpers/ciclo-comercial');
const { consultarEstadoComercial } = require('./helpers/datos-comerciales');
const { comprobarImportes } = require('../helpers/validaciones-simulador');

test.describe('Cobro por QR', () => {
  test.use({ escenario: 'B' });

  test('B · una venta QR se concilia sin aumentar el efectivo físico', async ({ page, turno, consultar }) => {
    const id = await vender(page, productos.qr, 'qr');
    expect(await consultarPagos(consultar, id)).toEqual([{ metodo_pago: 'qr', monto: '20.00' }]);
    await cerrarTurno(page, turno, 100, 20);
    expect(await consultarArqueo(consultar, turno)).toEqual({
      estado: 'cerrada', efectivo_esperado: '100.00', efectivo_real: '100.00',
      diferencia_efectivo: '0.00', qr_esperado: '20.00',
    });
  });
});

test.describe('Cobro mixto', () => {
  test.use({ escenario: 'C' });

  test('C · el total impar, el descuento y el vuelto coinciden con los pagos guardados', async ({ page, turno, consultar, fijarPrecio }) => {
    await fijarPrecio(productos.efectivo, 10.01);
    await page.reload();
    await elegirProducto(page, productos.efectivo);
    const cobro = await abrirCobro(page, 10.01);
    const metodoMixto = cobro.getByRole('button', { name: 'Mixto', exact: true });
    const descuento = cobro.getByLabel(/Descuento Ticket/);
    const efectivo = cobro.getByLabel(/Parte en Efectivo/);
    const qr = cobro.getByLabel(/Parte por QR/);
    const recibido = cobro.getByLabel(/Billete Recibido/);
    const vuelto = cobro.getByLabel(/Cambio que Sale de Caja/);
    const confirmar = cobro.getByRole('button', { name: 'Confirmar Cobro (MIXTO)' });

    await metodoMixto.click();
    await expect(efectivo).toHaveValue('5.01');
    await expect(qr).toHaveValue('5');
    await descuento.fill('0.01');
    await expect(efectivo).toHaveValue('5');
    await expect(qr).toHaveValue('5');
    await descuento.fill('10.00');
    await expect(metodoMixto).toBeDisabled();
    await descuento.fill('');
    await expect(efectivo).toHaveValue('5.01');
    await qr.fill('0');
    await expect(efectivo).toHaveValue('10.01');
    await expect(confirmar).toBeDisabled();
    await qr.fill('');
    await expect(qr).toHaveValue('');
    await expect(confirmar).toBeDisabled();
    await qr.fill('5');
    await recibido.fill('10');
    await expect(vuelto).toHaveValue('4.99');
    await vuelto.fill('4.98');
    await expect(confirmar).toBeDisabled();
    await vuelto.fill('4.99');
    await confirmar.click();
    await expect(cobro).toBeHidden();
    await expect(page.getByText(/Cobrado Bs 10\.01/)).toBeVisible();
    await expect(page.getByText('Efectivo Bs 5.01', { exact: true })).toBeVisible();
    await expect(page.getByText('QR Bs 5.00', { exact: true })).toBeVisible();

    // Estos precios enteros en centavos conservan los dos subtotales de referencia.
    await fijarPrecio(productos.efectivo, 8.97);
    await fijarPrecio(productos.mixto, 17.96);
    await page.reload();
    await elegirProducto(page, productos.efectivo);
    await elegirProducto(page, productos.efectivo);
    await elegirProducto(page, productos.mixto);
    await abrirCobro(page, 35.90);
    await metodoMixto.click();
    const antesDeSuperarElTope = await consultarEstadoComercial(consultar);
    await descuento.fill('35.90');
    await expect(confirmar).toBeDisabled();
    expect(await consultarEstadoComercial(consultar)).toEqual(antesDeSuperarElTope);
    await descuento.fill('5.40');
    await expect(confirmar).toBeDisabled();
    await expect(cobro.getByText(/Tope cajero superado: máx\. 15% \(Bs 5\.39\)/)).toBeVisible();
    expect(await consultarEstadoComercial(consultar)).toEqual(antesDeSuperarElTope);
    await descuento.fill('5.39');
    await expect(confirmar).toBeEnabled();
    await descuento.fill('2.50');
    await cobro.getByPlaceholder('Motivo del descuento').fill('Promoción del turno');
    await expect(efectivo).toHaveValue('16.7');
    await expect(qr).toHaveValue('16.7');
    await efectivo.fill('13.40');
    await expect(qr).toHaveValue('20');
    await recibido.fill('20');
    await expect(vuelto).toHaveValue('6.6');
    await confirmar.click();
    await expect(cobro).toBeHidden();
    await expect(page.getByText(/Cobrado Bs 33\.40/)).toBeVisible();
    await expect(page.getByText('Efectivo Bs 13.40', { exact: true })).toBeVisible();
    await expect(page.getByText('QR Bs 20.00', { exact: true })).toBeVisible();
    await expect(page.getByText('Cambio entregado: Bs 6.60', { exact: true })).toBeVisible();

    const ventas = await consultar(`
      SELECT id, subtotal_bruto::text, descuento_total::text, monto::text, monto_recibido::text, cambio::text
      FROM movimientos WHERE caja_id = $1 ORDER BY id
    `, [turno.id]);
    expect(ventas).toHaveLength(2);
    comprobarImportes(ventas[0], {
      subtotal_bruto: '10.01', descuento_total: '0.00', monto: '10.01', monto_recibido: '10.00', cambio: '4.99',
    });
    comprobarImportes(ventas[1], {
      subtotal_bruto: '35.90', descuento_total: '2.50', monto: '33.40', monto_recibido: '20.00', cambio: '6.60',
    });
    expect(await consultarPagos(consultar, ventas[0].id)).toEqual([
      { metodo_pago: 'efectivo', monto: '5.01' }, { metodo_pago: 'qr', monto: '5.00' },
    ]);
    expect(await consultarPagos(consultar, ventas[1].id)).toEqual([
      { metodo_pago: 'efectivo', monto: '13.40' }, { metodo_pago: 'qr', monto: '20.00' },
    ]);
    expect(await consultar(`
      SELECT cantidad, subtotal::text FROM detalle_movimientos WHERE movimiento_id = $1 ORDER BY cantidad DESC
    `, [ventas[1].id])).toEqual([
      { cantidad: 2, subtotal: '17.94' }, { cantidad: 1, subtotal: '17.96' },
    ]);
    await cerrarTurno(page, turno, 118.41, 25);
    expect(await consultarArqueo(consultar, turno)).toMatchObject({
      estado: 'cerrada', efectivo_esperado: '118.41', diferencia_efectivo: '0.00', qr_esperado: '25.00',
    });
  });
});

test.describe('Límites de descuento por rol', () => {
  test.use({ escenario: 'X' });

  test('X · VENTA-004 aplica el tope y el neto positivo con la sesión vigente', async ({
    page, paginaAdmin, turno, consultar, fijarPrecio,
  }) => {
    test.setTimeout(60_000);
    await fijarPrecio(productos.efectivo, 10);
    await page.reload();

    async function prepararCobro(pagina) {
      await elegirProducto(pagina, productos.efectivo);
      const modal = await abrirCobro(pagina, 10);
      return {
        modal,
        descuento: modal.getByLabel(/Descuento Ticket/),
        confirmar: modal.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }),
      };
    }
    async function fijarDescuento({ modal, descuento }, importe) {
      await descuento.fill(importe);
      await modal.getByPlaceholder('Motivo del descuento').fill('Promoción de prueba');
    }
    async function comprobarVenta(pagina, cobro, neto) {
      const id = await confirmarVenta(pagina, cobro.modal, 'efectivo', neto);
      expect(await consultarPagos(consultar, id)).toEqual([{ metodo_pago: 'efectivo', monto: neto.toFixed(2) }]);
    }

    const cobroCajero = await prepararCobro(page);
    const antesDelTope = await consultarEstadoComercial(consultar);
    await fijarDescuento(cobroCajero, '1.51');
    await expect(cobroCajero.confirmar).toBeDisabled();
    await expect(cobroCajero.modal.getByText(/Tope cajero superado: máx\. 15% \(Bs 1\.50\)/)).toBeVisible();
    expect(await consultarEstadoComercial(consultar)).toEqual(antesDelTope);
    await fijarDescuento(cobroCajero, '1.50');
    await comprobarVenta(page, cobroCajero, 8.50);

    await iniciarAdmin(paginaAdmin);
    await paginaAdmin.goto('/caja/pos');
    for (const [importe, neto] of [['1.50', 8.50], ['1.51', 8.49], ['9.99', 0.01]]) {
      const cobroAdmin = await prepararCobro(paginaAdmin);
      await fijarDescuento(cobroAdmin, importe);
      await comprobarVenta(paginaAdmin, cobroAdmin, neto);
    }

    const pendiente = await prepararCobro(paginaAdmin);
    const antesDeRechazar = await consultarEstadoComercial(consultar);
    await pendiente.descuento.fill('10.01');
    await expect(pendiente.modal.getByText('Ingresa un descuento en centavos de hasta Bs 10.00.', { exact: true })).toBeVisible();
    await expect(pendiente.confirmar).toBeDisabled();
    expect(await consultarEstadoComercial(consultar)).toEqual(antesDeRechazar);
    await pendiente.descuento.fill('10.00');
    await expect(pendiente.modal.getByText('El total debe ser mayor a Bs 0.00 para confirmar el cobro.', { exact: true })).toBeVisible();
    await expect(pendiente.confirmar).toBeDisabled();
    expect(await consultarEstadoComercial(consultar)).toEqual(antesDeRechazar);

    await fijarDescuento(pendiente, '1.51');
    await expect(pendiente.confirmar).toBeEnabled();
    const [sesionCajero] = (await page.context().cookies()).filter(({ name }) => name === 'pos_session');
    expect(sesionCajero?.httpOnly).toBe(true);
    await paginaAdmin.context().addCookies([sesionCajero]);
    const [administrador] = await consultar('SELECT id FROM usuarios WHERE rol = $1', ['admin']);
    const descuentosEnviados = [];
    await paginaAdmin.route('**/caja/pos', async ruta => {
      const solicitud = ruta.request();
      if (solicitud.method() !== 'POST' || !solicitud.headers()['next-action']) return ruta.continue();
      const [datos] = solicitud.postDataJSON();
      descuentosEnviados.push(datos.descuento);
      // El contrato de entrada debe resolver al actor desde la sesión incluso con otro ID declarado.
      return ruta.continue({ postData: JSON.stringify([{ ...datos, usuarioId: administrador.id, rol: 'admin' }]) });
    });
    await pendiente.confirmar.click();
    await expect(pendiente.modal.getByText(/Permiso denegado: como cajero no puedes aplicar más del 15%/)).toBeVisible();
    expect(await consultarEstadoComercial(consultar)).toEqual(antesDeRechazar);

    await fijarDescuento(pendiente, '1.50');
    await pendiente.confirmar.click();
    await expect(pendiente.modal).toBeHidden();
    // Al actualizar la sesión, el POS descarta el último ticket del operador anterior.
    const aviso = paginaAdmin.getByText(/^Venta #\d+ registrada exitosamente\./);
    await expect(aviso).toBeVisible();
    const id = (await aviso.textContent()).match(/#(\d+)/)[1];
    expect(await consultarPagos(consultar, id)).toEqual([{ metodo_pago: 'efectivo', monto: '8.50' }]);
    expect(descuentosEnviados).toEqual([1.51, 1.50]);
    expect(await consultar(`
      SELECT u.rol, m.descuento_total::numeric(12, 2)::text AS descuento
      FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id
      WHERE m.caja_id = $1 ORDER BY m.id
    `, [turno.id])).toEqual([
      { rol: 'user', descuento: '1.50' },
      { rol: 'admin', descuento: '1.50' },
      { rol: 'admin', descuento: '1.51' },
      { rol: 'admin', descuento: '9.99' },
      { rol: 'user', descuento: '1.50' },
    ]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(5);
  });
});

test.describe('Stock insuficiente', () => {
  test.use({ escenario: 'D' });

  test('D · el cobro con stock agotado en otra pestaña no deja venta ni consumo parcial', async ({ page, context, turno, consultar }) => {
    expect(await consultarStock(consultar, productos.qr)).toBe(1);
    await elegirProducto(page, productos.efectivo);
    await elegirProducto(page, productos.qr);
    const cobro = await abrirCobro(page, 45);

    const otraPestana = await context.newPage();
    await otraPestana.goto('/caja/pos');
    const ventaValida = await vender(otraPestana, productos.qr, 'efectivo');
    expect(await consultarStock(consultar, productos.qr)).toBe(0);

    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect(cobro.getByText(/Stock insuficiente de insumo "Insumo Jugo E2E"/)).toBeVisible();
    await cobro.getByRole('button', { name: 'Cancelar' }).click();
    await page.goto('/caja/movimientos');
    await expect(filaMovimiento(page, ventaValida)).toBeVisible();

    expect(await consultar('SELECT id, estado FROM movimientos WHERE caja_id = $1', [turno.id])).toEqual([
      { id: ventaValida, estado: 'completado' },
    ]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(productos.efectivo.stock);
    expect(await consultarStock(consultar, productos.qr)).toBe(0);
    expect(await consultar(`
      SELECT movimiento_id, tipo, cantidad FROM movimientos_insumos WHERE movimiento_id IS NOT NULL
    `)).toEqual([{ movimiento_id: ventaValida, tipo: 'consumo_venta', cantidad: 1 }]);
  });
});
