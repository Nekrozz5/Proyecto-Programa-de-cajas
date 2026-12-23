const {
  test, expect, productos, prepararEnBaseComercial, abrirCobro, confirmarVenta, consultarPagos, consultarStock,
} = require('./helpers/ciclo-comercial');

test.use({ viewport: { width: 360, height: 800 } });

test.beforeEach(async ({ poolComercial, escenario }) => {
  await prepararEnBaseComercial(poolComercial, async cliente => {
    const { rows: [primero] } = await cliente.query(
      'UPDATE productos SET codigo_barras = $1, nombre = $2 WHERE nombre = $3 RETURNING id',
      ['000123', escenario === 'lector' ? productos.efectivo.nombre : 'Café del segundo negocio', productos.efectivo.nombre]
    );
    expect(primero.id).toBe('1');
    await cliente.query('UPDATE productos SET codigo_barras = $1 WHERE nombre = $2', ['123', productos.qr.nombre]);
    await cliente.query('UPDATE productos SET codigo_barras = $1 WHERE nombre = $2', ['OP-1', productos.mixto.nombre]);
    await cliente.query(`
      INSERT INTO productos (nombre, precio, codigo_barras, activo) VALUES ('Retirado', 5, 'BAJA-1', 0);
      INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño', 1);
      INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional)
        VALUES (1, 'Mediano', 0), (1, 'Grande', 1.50);
      INSERT INTO producto_grupos_modificadores SELECT id, 1 FROM productos WHERE codigo_barras = 'OP-1';
    `);
    if (escenario === 'lectorOtro') {
      await cliente.query("INSERT INTO producto_grupos_modificadores SELECT id, 1 FROM productos WHERE codigo_barras = '123'");
    }
  });
});

async function escanear(page, codigo) {
  await page.keyboard.type(codigo);
  await page.keyboard.press('Enter');
}

const captura = page => page.locator('[data-captura-barras]');
const estado = page => page.locator('#estado-lectura');
const total = (page, importe) => page.getByRole('button', { name: `Proceder al Cobro (Bs ${importe})` });

test.describe('Lecturas en vuelo en el segundo negocio', () => {
  test.use({ escenario: 'lectorOtro' });

  test('respeta el foco, el cobro y el cambio de apertura, sin reenvíos al reconectar', async ({
    page, context, turno, consultar, poolComercial,
  }) => {
    const campo = captura(page);
    const buscar = page.getByLabel('Buscar producto', { exact: true });
    const codigos = [];
    let retencion;
    await page.route('**/caja/pos', async ruta => {
      const solicitud = ruta.request();
      if (!solicitud.headers()['next-action']) return ruta.continue();
      const [codigo] = JSON.parse(solicitud.postData());
      codigos.push(codigo);
      const espera = retencion;
      if (!espera) return ruta.continue();
      retencion = null;
      // El cliente HTTP de Node necesita el destino local y el host del negocio por separado.
      const url = new URL(solicitud.url());
      const host = url.host;
      url.hostname = '127.0.0.1';
      const respuesta = await ruta.fetch({ url: url.href, headers: { ...await solicitud.allHeaders(), host } });
      expect(respuesta.status()).toBe(200);
      espera.recibida.resolve();
      await espera.liberar.promise;
      await ruta.fulfill({ response: respuesta });
      espera.enviada.resolve();
    });
    async function demorar(codigo) {
      const espera = {
        recibida: Promise.withResolvers(), liberar: Promise.withResolvers(), enviada: Promise.withResolvers(),
      };
      retencion = espera;
      await campo.focus();
      await escanear(page, codigo);
      await espera.recibida.promise;
      await expect(estado(page)).toContainText('Buscando');
      return async () => {
        espera.liberar.resolve();
        await espera.enviada.promise;
      };
    }

    const primera = await demorar('000123');
    await buscar.fill('Café');
    await primera();
    await expect(estado(page)).toHaveText('Agregado · Café del segundo negocio');
    await expect(buscar).toBeFocused();
    await expect(total(page, '25.00')).toBeVisible();

    const segunda = await demorar('123');
    const cobro = await abrirCobro(page, 25);
    await expect(campo).toBeDisabled();
    await segunda();
    await cobro.getByRole('button', { name: 'Cancelar', exact: true }).click();
    await expect(total(page, '25.00')).toBeVisible();

    const tercera = await demorar('000123');
    await escanear(page, '123');
    await page.keyboard.type('OP-1');
    await context.setOffline(true);
    const bloqueo = page.getByRole('dialog', { name: 'Sin conexión' });
    await expect(bloqueo).toBeVisible();
    await expect(campo).toBeDisabled();
    await context.setOffline(false);
    await expect(bloqueo).toBeHidden();
    await expect(campo).toBeEnabled();
    await tercera();
    await expect(campo).toHaveValue('');
    await campo.focus();
    await escanear(page, 'DESCONOCIDO');
    await expect(estado(page)).toContainText('Código desconocido');
    expect(codigos).toEqual(['000123', '123', '000123', 'DESCONOCIDO']);
    await expect(total(page, '25.00')).toBeVisible();

    const cuarta = await demorar('OP-1');
    await escanear(page, '000123');
    await cuarta();
    const opciones = page.getByRole('dialog', { name: 'Personalizar producto' });
    await expect(opciones).toBeVisible();
    await expect(campo).toBeDisabled();
    await expect(opciones).toBeFocused();
    expect(codigos.at(-1)).toBe('OP-1');
    await page.keyboard.press('Escape');
    await expect(opciones).toBeHidden();
    await expect(campo).toBeFocused();
    await expect(total(page, '50.00')).toBeVisible();
    expect(codigos.slice(4)).toEqual(['OP-1', '000123']);
    const anterior = await demorar('123');
    await prepararEnBaseComercial(poolComercial, async cliente => {
      await cliente.query("UPDATE cajas SET estado = 'cerrada', fecha_cierre = now() WHERE id = $1", [turno.id]);
      await cliente.query(`UPDATE cajas SET estado = 'abierta', fecha_cierre = NULL,
        veces_reabierta = veces_reabierta + 1, historial_reaperturas = '[{}]' WHERE id = $1`, [turno.id]);
    });
    await anterior();
    await expect(total(page, '50.00')).toBeHidden();
    await expect(campo).toBeEnabled();
    await campo.focus();
    await escanear(page, '000123');
    await expect(total(page, '25.00')).toBeVisible();
    await escanear(page, '123');
    await opciones.getByRole('button', { name: 'Agregar al Pedido' }).click();
    await expect(total(page, '45.00')).toBeVisible();
    await expect(campo).toBeFocused();
    await escanear(page, '123');
    await expect(estado(page)).toContainText('Stock máximo alcanzado');
    await expect(opciones).toBeHidden();
    await expect(total(page, '45.00')).toBeVisible();
    expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(10);
  });
});

test.describe('Lector en la caja', () => {
  test.use({ escenario: 'lector' });

  test('dos lecturas, filtros, errores y opciones mantienen un solo cobro con consumo exacto', async ({
    page, turno, consultar,
  }) => {
    const campo = page.getByLabel('Escanear código', { exact: true });
    const buscar = page.getByLabel('Buscar producto', { exact: true });
    await buscar.focus();
    await page.keyboard.press('Tab');
    await expect(campo).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(buscar).toBeFocused();
    await escanear(page, '000123');
    await expect(buscar).toHaveValue('000123');
    await expect(page.getByRole('button', { name: productos.efectivo.nombre, exact: true })).toBeHidden();
    await campo.focus();
    await page.keyboard.type('000123');
    await campo.dispatchEvent('keydown', { key: 'Enter', repeat: true });
    await expect(campo).toHaveValue('000123');
    await page.keyboard.press('Enter');
    await expect(total(page, '25.00')).toBeVisible();
    await escanear(page, '000123');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(estado(page)).toHaveText('Agregado · Cafe E2E');
    await expect(total(page, '50.00')).toBeVisible();
    await expect(campo).toBeFocused();
    await expect(buscar).toHaveValue('000123');
    const cantidad = page.getByRole('spinbutton', { name: 'Cantidad de Cafe E2E' });
    await expect(cantidad).toHaveValue('2');
    await cantidad.focus();
    await cantidad.fill('2');
    await cantidad.press('Enter');
    await expect(campo).toHaveValue('');
    await campo.focus();
    for (const [codigo, motivo] of [
      [' 000123', 'Código inválido'], ['XXX', 'Código desconocido'], ['BAJA-1', 'Producto inactivo'],
    ]) {
      await escanear(page, codigo);
      await expect(estado(page)).toContainText(motivo);
      await expect(campo).toBeFocused();
      await expect(cantidad).toHaveValue('2');
      await expect(total(page, '50.00')).toBeVisible();
    }

    await buscar.fill('123');
    await buscar.press('Control+a');
    await buscar.press('Control+c');
    await campo.focus();
    await campo.press('Control+v');
    await expect(campo).toHaveValue('123');
    await page.getByRole('button', { name: 'Agregar', exact: true }).click();
    await expect(estado(page)).toHaveText('Agregado · Jugo E2E');
    await expect(campo).toBeFocused();
    await escanear(page, '123');
    await expect(estado(page)).toContainText('Stock máximo alcanzado');
    await expect(total(page, '70.00')).toBeVisible();

    const opciones = page.getByRole('dialog', { name: 'Personalizar producto' });
    await escanear(page, 'OP-1');
    await expect(opciones).toBeVisible();
    await expect(campo).toBeDisabled();
    await opciones.getByRole('button', { name: 'Cancelar' }).click();
    await expect(campo).toBeFocused();
    await expect(total(page, '70.00')).toBeVisible();
    await escanear(page, 'OP-1');
    await opciones.getByRole('button', { name: /Grande/ }).click();
    await opciones.getByRole('button', { name: 'Agregar al Pedido' }).click();
    await expect(campo).toBeFocused();
    await expect(total(page, '101.50')).toBeVisible();
    await expect(estado(page)).toHaveText('Agregado · Sandwich E2E');
    expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
    for (const producto of Object.values(productos)) {
      expect(await consultarStock(consultar, producto)).toBe(producto.stock);
    }
    const cobro = await abrirCobro(page, 101.50);
    await expect(campo).toBeDisabled();
    await cobro.getByLabel('Billete Recibido (Opcional):').fill('110');
    const id = await confirmarVenta(page, cobro, 'efectivo', 101.50);
    expect(await consultar('SELECT id, caja_id, monto * 100 = 10150 AS monto_exacto FROM movimientos')).toEqual([
      { id, caja_id: turno.id, monto_exacto: true },
    ]);
    expect(await consultarPagos(consultar, id)).toEqual([{ metodo_pago: 'efectivo', monto: '101.50' }]);
    expect(await consultar(`SELECT producto_id, cantidad, (precio_unitario * 100)::integer AS centavos
      FROM detalle_movimientos WHERE movimiento_id = $1 ORDER BY producto_id`, [id])).toEqual([
      { producto_id: '1', cantidad: 2, centavos: 2500 },
      { producto_id: '2', cantidad: 1, centavos: 2000 },
      { producto_id: '3', cantidad: 1, centavos: 3150 },
    ]);
    expect(await consultar('SELECT nombre FROM detalle_movimientos_modificadores')).toEqual([{ nombre: 'Grande' }]);
    expect(await consultar(`SELECT insumo_id, abs(cantidad) AS consumo, stock_resultante
      FROM movimientos_insumos WHERE movimiento_id = $1 ORDER BY insumo_id`, [id])).toEqual([
      { insumo_id: '1', consumo: 2, stock_resultante: 8 },
      { insumo_id: '2', consumo: 1, stock_resultante: 0 },
      { insumo_id: '3', consumo: 1, stock_resultante: 9 },
    ]);
    for (const [producto, saldo] of [[productos.efectivo, 8], [productos.qr, 0], [productos.mixto, 9]]) {
      expect(await consultarStock(consultar, producto)).toBe(saldo);
    }
  });
});
