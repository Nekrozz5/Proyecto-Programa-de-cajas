const {
  test, expect, productos, iniciarAdmin, elegirProducto, abrirCobro, confirmarVenta,
  cerrarTurno, consultarArqueo, consultarPagos, consultarStock, filaMovimiento,
} = require('./helpers/ciclo-comercial');

const producto = productos.efectivo;
const entrega = { cliente: 'Cliente Mototaxi E2E', direccion: 'Calle de prueba 123', telefono: '70012345' };
const nombreEnvio = /Envío \/ Mototaxi/;

async function habilitarDelivery(paginaAdmin, page, consultar) {
  await iniciarAdmin(paginaAdmin, 'propietario', '/admin/configuracion');
  await paginaAdmin.getByRole('checkbox', { name: /Servicio de Envíos y Delivery/ }).check();
  await paginaAdmin.getByRole('button', { name: 'Guardar Modalidad y Continuar' }).click();
  await expect.poll(() => consultar('SELECT habilita_delivery FROM configuracion_negocio WHERE id = 1'))
    .toEqual([{ habilita_delivery: 1 }]);
  await page.reload();
}

async function prepararMototaxi(cobro) {
  await cobro.getByRole('checkbox', { name: nombreEnvio }).check();
  await cobro.getByLabel('Cliente (Opcional):').fill(entrega.cliente);
  await cobro.getByLabel('Dirección (Opcional):').fill(entrega.direccion);
  await cobro.getByLabel('Teléfono (Opcional):').fill(entrega.telefono);
}

async function prepararCobro(page, titulo) {
  await elegirProducto(page, producto);
  const cobro = await abrirCobro(page, producto.precio);
  await cobro.getByRole('button', { name: titulo, exact: true }).click();
  if (titulo === 'Mixto') await cobro.getByLabel('Parte en Efectivo (Bs):').fill('10');
  return cobro;
}

function leerColaOffline(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const abrir = indexedDB.open('pos-offline-v1');
    abrir.onerror = () => reject(abrir.error);
    abrir.onsuccess = () => {
      const db = abrir.result;
      const tx = db.transaction('ventas_pendientes', 'readonly');
      const registros = tx.objectStore('ventas_pendientes').getAll();
      tx.oncomplete = () => {
        db.close();
        resolve(registros.result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || registros.error);
      };
    };
  }));
}

test.describe('Despacho por mototaxi', () => {
  test.use({ escenario: 'J' });

  test('conserva entrega y pagos, muestra el historial y cuadra tras anular', async ({ page, paginaAdmin, turno, consultar }) => {
    await habilitarDelivery(paginaAdmin, page, consultar);
    const cobros = [
      { nombre: 'Efectivo', pagos: [{ metodo_pago: 'efectivo', monto: '25.00' }] },
      { nombre: 'QR', pagos: [{ metodo_pago: 'qr', monto: '25.00' }] },
      { nombre: 'Mixto', pagos: [{ metodo_pago: 'efectivo', monto: '10.00' }, { metodo_pago: 'qr', monto: '15.00' }] },
    ];
    const mototaxi = {};
    const locales = {};
    for (const { nombre, pagos } of cobros) {
      const metodo = nombre.toLowerCase();
      const cobro = await prepararCobro(page, nombre);
      await expect(cobro.getByRole('button', { name: /^(PedidosYa|Yango)$/ })).toHaveCount(0);
      await prepararMototaxi(cobro);
      mototaxi[metodo] = await confirmarVenta(page, cobro, metodo, producto.precio);

      const cobroLocal = await prepararCobro(page, nombre);
      const envio = cobroLocal.getByRole('checkbox', { name: nombreEnvio });
      await expect(envio).not.toBeChecked();
      await prepararMototaxi(cobroLocal);
      await envio.uncheck();
      await expect(cobroLocal.getByLabel('Cliente (Opcional):')).toHaveCount(0);
      locales[metodo] = await confirmarVenta(page, cobroLocal, metodo, producto.precio);

      expect(await consultar(`
        SELECT m.canal_venta, m.datos_entrega::jsonb, m.referencia_externa, u.nombre AS operador
        FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id
        WHERE m.caja_id = $1 AND m.id IN ($2, $3) ORDER BY m.id
      `, [turno.id, mototaxi[metodo], locales[metodo]])).toEqual([
        { canal_venta: 'mototaxi', datos_entrega: entrega, referencia_externa: null, operador: turno.operador },
        { canal_venta: 'local', datos_entrega: null, referencia_externa: null, operador: turno.operador },
      ]);
      expect(await consultarPagos(consultar, mototaxi[metodo])).toEqual(pagos);
      expect(await consultarPagos(consultar, locales[metodo])).toEqual(pagos);
    }

    await paginaAdmin.goto('/caja/movimientos');
    const filaAnulada = filaMovimiento(paginaAdmin, mototaxi.mixto);
    await filaAnulada.getByRole('button', { name: 'Anular', exact: true }).click();
    await filaAnulada.getByLabel('Motivo de anulación').fill('Despacho cancelado E2E');
    await filaAnulada.getByRole('button', { name: 'Confirmar', exact: true }).click();
    await expect(filaAnulada.getByText('ANULADO', { exact: true })).toBeVisible();
    expect(await consultarStock(consultar, producto)).toBe(producto.stock - 5);

    await cerrarTurno(page, turno, 160, 65);
    expect(await consultarArqueo(consultar, turno)).toEqual({
      estado: 'cerrada', efectivo_esperado: '160.00', efectivo_real: '160.00',
      diferencia_efectivo: '0.00', qr_esperado: '65.00',
    });

    await paginaAdmin.goto('/admin/arqueos');
    const filaTurno = paginaAdmin.getByRole('row').filter({
      has: paginaAdmin.getByRole('cell', { name: `Turno #${turno.id}`, exact: true }),
    });
    await expect(filaTurno.getByRole('button', { name: 'Auditando' })).toBeVisible();
    await expect(filaMovimiento(paginaAdmin, locales.qr).getByText('Local', { exact: true })).toBeVisible();
    await expect(filaMovimiento(paginaAdmin, mototaxi.qr).getByText('Despacho Mototaxi')).toBeVisible();
    await expect(filaMovimiento(paginaAdmin, mototaxi.mixto).getByText('Anulado', { exact: true })).toBeVisible();
    await filaMovimiento(paginaAdmin, mototaxi.qr).getByRole('button', { name: 'Inspeccionar' }).click();
    const detalle = paginaAdmin.getByRole('dialog', { name: `Auditoría de Movimiento #${mototaxi.qr}` });
    for (const dato of Object.values(entrega)) await expect(detalle.getByText(dato, { exact: true })).toBeVisible();
  });
});

test.describe.skip('Despacho sin conexión', () => {
  test.use({ escenario: 'K' });

  test('IndexedDB conserva los datos y la sincronización los registra en PostgreSQL', async ({ page, context, paginaAdmin, turno, consultar }) => {
    await habilitarDelivery(paginaAdmin, page, consultar);
    const cobro = await prepararCobro(page, 'Efectivo');
    await prepararMototaxi(cobro);
    await context.setOffline(true);
    await expect(page.getByText('Sin conexión', { exact: true })).toBeVisible();
    await expect(cobro.getByLabel('Cliente (Opcional):')).toHaveValue(entrega.cliente);
    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect(cobro).toBeHidden();
    await expect(page.getByText(/Guardada localmente/)).toBeVisible();

    const cobroLocal = await prepararCobro(page, 'QR');
    await expect(cobroLocal.getByRole('checkbox', { name: nombreEnvio })).not.toBeChecked();
    await cobroLocal.getByRole('button', { name: 'Confirmar Cobro (QR)' }).click();
    await expect(cobroLocal).toBeHidden();
    const cola = await leerColaOffline(page);
    expect(cola).toHaveLength(2);
    const envio = cola.find(({ payload }) => payload.canalVenta === 'mototaxi');
    const local = cola.find(({ payload }) => payload.canalVenta === 'local');
    expect(envio).toMatchObject({
      estado: 'pendiente',
      payload: { datosEntrega: entrega, referenciaExterna: null, origen_offline: true, metodoPago: 'efectivo' },
    });
    expect(local).toMatchObject({
      estado: 'pendiente',
      payload: { datosEntrega: null, referenciaExterna: null, origen_offline: true, metodoPago: 'qr' },
    });
    expect(await consultar('SELECT id FROM movimientos WHERE caja_id = $1', [turno.id])).toEqual([]);

    await context.setOffline(false);
    await expect.poll(async () => (await leerColaOffline(page)).map(({ estado }) => estado)).toEqual([
      'sincronizada', 'sincronizada',
    ]);
    const movimientos = await consultar(`
      SELECT m.clave_venta, m.canal_venta, m.datos_entrega::jsonb, m.referencia_externa,
        m.origen_offline, m.sincronizado_en, m.fecha_hora, u.nombre AS operador
      FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id WHERE m.caja_id = $1 ORDER BY m.id
    `, [turno.id]);
    expect(movimientos).toHaveLength(2);
    for (const { claveVenta, payload, timestamp } of [envio, local]) {
      expect(movimientos.find(({ clave_venta }) => clave_venta === claveVenta)).toMatchObject({
        canal_venta: payload.canalVenta, datos_entrega: payload.datosEntrega, referencia_externa: null,
        origen_offline: true, sincronizado_en: expect.any(Date), fecha_hora: new Date(timestamp), operador: turno.operador,
      });
    }
  });
});
