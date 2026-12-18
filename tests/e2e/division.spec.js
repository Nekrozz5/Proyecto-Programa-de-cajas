const {
  test, expect, productos, prepararEnBaseComercial, consultarStock, consultarPagos,
  iniciarAdmin, cerrarTurno, consultarArqueo,
} = require('./helpers/ciclo-comercial');
const { consultarEstadoComercial } = require('./helpers/datos-comerciales');

const dialogo = page => page.getByRole('dialog', { name: /Mesas por zona|Mesa 4/ });
const boton = (page, name) => dialogo(page).getByRole('button', { name, exact: typeof name === 'string' });
const abrir = page => page.getByRole('button', { name: 'Mesas', exact: true }).press('Enter');
const cuatro = page => boton(page, /^Mesa 4\b/);
const cabe = async page => expect(await dialogo(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

async function guardar(page, cantidad) {
  await abrir(page);
  await cuatro(page).click();
  await boton(page, /Cafe E2E/).click();
  await dialogo(page).getByLabel('Cantidad de Cafe E2E').fill(cantidad);
  await boton(page, 'Guardar cuenta').click();
  await expect(dialogo(page)).toContainText('Cuenta guardada');
}

test.describe('División en partes iguales', () => {
  test.use({ escenario: 'AJ' });

  test('AJ · Bs 100 en tres recibos, traslado rechazado, disputa y recuperación del mixto', async ({
    page, paginaAdmin, turno, poolComercial, consultar,
  }) => {
    test.setTimeout(120_000);
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO mesas (zona, numero) VALUES ('Patio', 4), ('Patio', 7);
      INSERT INTO cajas_fisicas (nombre) VALUES ('Barra');
      INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial)
        SELECT u.id, c.id, 0 FROM usuarios u, cajas_fisicas c WHERE u.rol='admin' AND c.nombre='Barra';
    `));
    await guardar(page, '4');
    await iniciarAdmin(paginaAdmin);
    await paginaAdmin.goto('/caja/pos');
    await abrir(paginaAdmin);
    await cuatro(paginaAdmin).click();
    await boton(paginaAdmin, 'Trasladar mesa').click();
    await dialogo(paginaAdmin).getByLabel('Mesa de destino').selectOption({ label: 'Patio · Mesa 7' });
    await dialogo(paginaAdmin).getByLabel('Motivo del traslado').fill('Cambio de mesa');

    const vista = dialogo(page);
    await boton(page, 'Dividir cuenta').click();
    await vista.getByLabel('Personas que pagan').fill('3');
    await boton(page, 'Previsualizar reparto').click();
    await expect(vista.getByRole('heading', { level: 3 })).toHaveText([
      'Persona 1 · Bs 33.33', 'Persona 2 · Bs 33.33', 'Persona 3 · Bs 33.34',
    ]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(10);
    await boton(page, 'Cobrar persona 1').click();
    await vista.getByLabel('Efectivo recibido').fill('40');
    await expect(vista).toContainText('Cambio Bs 6.67');
    await boton(page, 'Confirmar cobro de persona 1').click();
    await expect(vista).toContainText('Neto pendiente Bs 66.67');
    await expect(vista).toContainText('Pagada 1.3333 · Libre 2.6667');
    await expect(boton(page, 'Cobrar persona 1')).toHaveCount(0);
    const antes = await consultarEstadoComercial(consultar);
    await boton(page, 'Cobrar persona 2').click();
    await boton(page, 'Cancelar cobro').click();
    await expect(vista).toContainText('Neto pendiente Bs 66.67');
    await boton(paginaAdmin, 'Confirmar traslado').click();
    await expect(dialogo(paginaAdmin).getByRole('alert')).toContainText('La cuenta cambió');
    await expect(cuatro(paginaAdmin)).toContainText('Ocupada');
    await expect(boton(paginaAdmin, /^Mesa 7\b/)).toContainText('Libre');
    expect(await consultarEstadoComercial(consultar)).toEqual(antes);
    await cuatro(paginaAdmin).click();
    await expect(dialogo(paginaAdmin)).toContainText('Neto pendiente Bs 66.67');
    for (const accion of ['Editar cuenta', 'Trasladar mesa', 'Cobrar mesa', 'Cambiar reparto']) {
      await expect(boton(paginaAdmin, accion)).toHaveCount(0);
    }
    await boton(paginaAdmin, 'Cobrar persona 2').click();
    await page.reload();
    await abrir(page);
    await cuatro(page).click();
    await boton(page, 'Cobrar persona 2').click();
    await boton(page, 'Mixto').click();
    await vista.getByLabel('Parte en efectivo').fill('13.33');
    await vista.getByLabel('Efectivo recibido').fill('15');
    await expect(vista).toContainText('QR Bs 20.00 · Cambio Bs 1.67');
    // El servidor completa la venta. Solo se pierde la respuesta en el navegador.
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = async (url, opciones) => {
        if (!new Headers(opciones?.headers).has('next-action')) return original(url, opciones);
        window.fetch = original;
        const respuesta = await original(url, opciones);
        await respuesta.text();
        throw new TypeError('Respuesta perdida');
      };
    });
    await boton(page, 'Confirmar cobro de persona 2').click();
    await expect(vista.getByRole('alert')).toContainText('Resultado sin confirmar');
    await page.keyboard.press('Escape');
    await expect(boton(page, 'Volver al reparto')).toBeDisabled();
    const segundo = await consultarEstadoComercial(consultar);
    await boton(paginaAdmin, 'Confirmar cobro de persona 2').click();
    await expect(dialogo(paginaAdmin).getByRole('alert')).toContainText('La cuenta cambió');
    await boton(page, 'Recuperar resultado').click();
    await expect(vista).toContainText('recuperada · Bs 33.33');
    await expect(vista).toContainText('Neto pendiente Bs 33.34');
    await expect(boton(page, 'Cobrar persona 2')).toHaveCount(0);
    expect(await consultarEstadoComercial(consultar)).toEqual(segundo);
    await boton(page, 'Cobrar persona 3').click();
    await boton(page, 'QR').click();
    await boton(page, 'Confirmar cobro de persona 3').click();
    await expect(vista).toContainText('Cuenta saldada');
    await expect(cuatro(page)).toContainText('Libre');
    const ventas = await consultar(`
      SELECT id, clave_venta, nro_recibo_interno, monto::text, caja_id FROM movimientos
      WHERE categoria_contable='venta' ORDER BY id
    `);
    expect(ventas.map(v => v.monto)).toEqual(['33.33', '33.33', '33.34']);
    expect(new Set(ventas.map(v => v.clave_venta)).size).toBe(3);
    expect(new Set(ventas.map(v => v.nro_recibo_interno)).size).toBe(3);
    expect(ventas.every(v => v.caja_id === turno.id)).toBe(true);
    expect(await consultarPagos(consultar, ventas[1].id)).toEqual([
      { metodo_pago: 'efectivo', monto: '13.33' }, { metodo_pago: 'qr', monto: '20.00' },
    ]);
    expect(await consultar('SELECT cantidad FROM movimientos_insumos WHERE tipo = $1 ORDER BY id', ['consumo_venta']))
      .toEqual([{ cantidad: 1.3333 }, { cantidad: 1.3333 }, { cantidad: 1.3334 }]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(6);
    expect(await consultar('SELECT version, venta_id FROM cuentas_mesa')).toEqual([{ version: 4, venta_id: ventas[2].id }]);
    await boton(page, 'Volver al mostrador').click();
    await cerrarTurno(page, turno, 146.66, 53.34);
    expect(await consultarArqueo(consultar, turno)).toMatchObject({
      efectivo_esperado: '146.66', qr_esperado: '53.34', diferencia_efectivo: '0.00',
    });
  });
});

test.describe('División por producto y cantidad', () => {
  test.use({ escenario: 'AK' });

  test('AK · carga, fallo, vacío, corrección de cantidades y descuento a 360 px', async ({
    page, turno, poolComercial, consultar,
  }) => {
    test.setTimeout(90_000);
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query("INSERT INTO mesas (zona, numero) VALUES ('Patio', 4)"));
    await page.setViewportSize({ width: 360, height: 720 });
    await guardar(page, '1');
    const vista = dialogo(page);
    let soltar;
    const pausa = new Promise(resolve => { soltar = resolve; });
    await page.route('**/caja/pos', async route => {
      await pausa;
      await route.abort();
    }, { times: 1 });
    await boton(page, 'Dividir cuenta').press('Enter');
    try {
      await expect(vista.getByRole('status')).toContainText('Procesando cuenta');
      await expect(vista.getByRole('heading')).toBeFocused();
    } finally {
      soltar();
    }
    await expect(vista.getByRole('alert')).toContainText('No se pudo consultar el reparto');
    await boton(page, 'Reintentar consulta de reparto').press('Enter');
    await expect(vista.getByRole('status')).toContainText('Sin partes pagadas');
    await vista.getByLabel('Repartir').press('ArrowDown');
    await page.keyboard.press('Tab');
    await expect(vista.getByLabel('Personas que pagan')).toBeFocused();
    await vista.getByLabel('Descuento de la cuenta').fill('0,03');
    await vista.getByLabel('Motivo del descuento').fill('Promoción');
    await vista.getByLabel('Persona 1').fill('0,25');
    await vista.getByLabel('Persona 2').fill('1');
    await cabe(page);
    await boton(page, 'Previsualizar reparto').press('Enter');
    await expect(vista.getByRole('alert')).toContainText('supera la guardada');
    expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
    await vista.getByLabel('Persona 2').fill('0,75');
    await boton(page, 'Previsualizar reparto').press('Enter');
    await expect(vista).toContainText('Neto pendiente Bs 24.97');
    await expect(vista.getByRole('heading', { level: 3 })).toHaveText(['Persona 1 · Bs 6.24', 'Persona 2 · Bs 18.73']);
    await cabe(page);
    await boton(page, 'Cambiar reparto').press('Enter');
    await vista.getByLabel('Personas que pagan').fill('3');
    await expect(vista.getByLabel('Persona 3')).toHaveValue('');
    await vista.getByLabel('Personas que pagan').fill('2');
    await expect(vista.getByLabel('Persona 2')).toHaveValue('0.75');
    await expect(vista.getByLabel('Motivo del descuento')).toHaveValue('Promoción');
    await expect(boton(page, 'Cobrar persona 1')).toHaveCount(0);
    await boton(page, 'Previsualizar reparto').press('Enter');
    await boton(page, 'Cobrar persona 1').press('Enter');
    await page.keyboard.press('Escape');
    await expect(vista.getByRole('heading', { level: 2 })).toBeFocused();
    await boton(page, 'Cobrar persona 1').press('Enter');
    await boton(page, 'Confirmar cobro de persona 1').press('Enter');
    await expect(vista).toContainText('Pagada 0.25 · Libre 0.75');
    await boton(page, 'Cobrar persona 2').press('Enter');
    await cabe(page);
    await boton(page, 'Confirmar cobro de persona 2').press('Enter');
    await expect(cuatro(page)).toContainText('Libre');
    expect(await consultar('SELECT descuento_total::text, monto::text FROM movimientos WHERE caja_id=$1 ORDER BY id', [turno.id]))
      .toEqual([{ descuento_total: '0.01', monto: '6.24' }, { descuento_total: '0.02', monto: '18.73' }]);
    expect(await consultarStock(consultar, productos.efectivo)).toBe(9);
  });
});
