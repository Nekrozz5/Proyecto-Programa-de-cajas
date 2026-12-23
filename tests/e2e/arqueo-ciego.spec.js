const {
  test, expect, productos, vender, iniciarAdmin, abrirArqueo, cerrarTurno, consultarArqueo, apiNavegador,
  iniciarCajero, abrirTurnoEnPos,
} = require('./helpers/ciclo-comercial');

async function verificarMovimiento(page, campo, confirmar, importe) {
  await campo.fill('0');
  expect(await campo.evaluate(el => el.validity.rangeUnderflow)).toBe(true);
  await campo.fill('0.01');
  expect(await campo.evaluate(el => el.validity.valid)).toBe(true);
  await campo.fill(importe + '.00000000000000001');
  await confirmar.click();
  await expect(page.getByText(/fracciones de centavo/)).toBeVisible();
  await campo.fill(importe);
  await confirmar.click();
}

test.describe('Conciliación del turno', () => {
  test.use({ escenario: 'F' });

  test('F · arqueo de Bs 168 frente a Bs 170 de efectivo y Bs 20 de QR', async ({ page, paginaAdmin, turno, consultar }) => {
    await vender(page, productos.mixto, 'efectivo');
    await vender(page, productos.qr, 'qr');

    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await page.getByRole('button', { name: '3. Registrar Egreso', exact: true }).click();
    await page.getByLabel('Motivo Obligatorio:', { exact: true }).fill('Gasto de caja E2E');
    await verificarMovimiento(page, page.getByLabel('Monto que sale de Caja (Bs):'),
      page.getByRole('button', { name: 'Confirmar Salida de Efectivo' }), '10');
    await expect(page.getByText(/^Egreso #\d+ registrado por Cajero E2E\.$/)).toBeVisible();

    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await page.getByRole('button', { name: '2. Ingresar Efectivo / Sencillo', exact: true }).click();
    await page.getByLabel('Motivo Obligatorio (Justificación):').fill('Aporte de sencillo E2E');
    await verificarMovimiento(page, page.getByLabel('Monto en Efectivo que Entra al Cajón (Bs):'),
      page.getByRole('button', { name: 'Confirmar Entrada de Efectivo' }), '50');
    await expect(page.getByText(/^Reposición de efectivo #\d+ ingresada exitosamente a la caja\.$/)).toBeVisible();

    await cerrarTurno(page, turno, 168, 20, 'Conteo físico verificado al cierre E2E');
    expect(await consultarArqueo(consultar, turno)).toEqual({
      estado: 'cerrada', efectivo_esperado: '170.00', efectivo_real: '168.00',
      diferencia_efectivo: '-2.00', qr_esperado: '20.00',
    });

    await iniciarAdmin(paginaAdmin);
    const fila = paginaAdmin.getByRole('row').filter({
      has: paginaAdmin.getByRole('cell', { name: `Turno #${turno.id}`, exact: true }),
    });
    for (const valor of ['CERRADA', 'Bs 170.00', 'Bs 168.00', 'Faltante: Bs -2.00', 'Bs 20.00']) {
      await expect(fila.getByRole('cell', { name: valor, exact: true })).toBeVisible();
    }
  });
});

test.describe('Visibilidad del arqueo ciego', () => {
  test.use({ escenario: 'G' });

  test('G · el arqueo del cajero permanece vacío y no recibe el efectivo esperado', async ({ page, playwright, baseURL, consultar }) => {
    await iniciarCajero(page, playwright, baseURL);
    const fondo = page.getByLabel('Fondo Inicial en Efectivo (Bs):');
    await fondo.fill('100.00000000000000001');
    await page.getByRole('button', { name: 'Abrir Turno de Caja', exact: true }).click();
    await expect(page.getByText(/fracciones de centavo/)).toBeVisible();
    expect(await consultar('SELECT id FROM cajas')).toEqual([]);
    await abrirTurnoEnPos(page, '100.00');
    const [turno] = await consultar('SELECT id FROM cajas');
    await vender(page, productos.mixto, 'efectivo');
    const dialogo = await abrirArqueo(page, turno);
    const efectivo = dialogo.getByLabel(/Efectivo Físico Real Contado/);
    await expect(efectivo).toBeVisible();
    await expect(efectivo).toHaveValue('');
    await expect(dialogo.getByLabel(/Total QR Conciliado/)).toHaveValue('');
    await expect(dialogo.getByText(/efectivo esperado|efectivo teórico|Bs\s*130[.,]00/i)).toHaveCount(0);

    const { status, datos } = await apiNavegador(page, `/api/caja?cajaAuditadaId=${turno.id}`);
    expect(status).toBe(200);
    expect(datos.usuarioSesion.rol).toBe('user');
    expect(datos).toMatchObject({ estadisticas: null, desglosePagos: [], historialCajas: [] });
    for (const caja of [datos.cajaAbierta, datos.cajaAuditada, ...datos.cajasAbiertas]) {
      expect(String(caja.id)).toBe(String(turno.id));
      expect(caja.efectivo_esperado ?? null).toBeNull();
    }

    const qr = dialogo.getByLabel(/Total QR Conciliado/);
    const declarar = dialogo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' });
    await declarar.click();
    expect(await efectivo.evaluate(el => el.validity.valueMissing)).toBe(true);
    await efectivo.fill('0.004');
    expect(await efectivo.evaluate(el => el.validity.stepMismatch)).toBe(true);
    await dialogo.getByLabel(/Observaciones de Cierre/).fill('Verificación de conteo');
    await efectivo.fill('130.00000000000000001');
    await declarar.click();
    await expect(page.getByText(/fracciones de centavo/)).toBeVisible();
    await efectivo.fill('0.00');
    await qr.fill('70368744177664.01');
    await declarar.click();
    await expect(page.getByText(/pierde centavos/)).toBeVisible();
    expect((await consultarArqueo(consultar, turno)).estado).toBe('abierta');
    expect(await consultar("SELECT id FROM eventos_auditoria WHERE evento = 'cierre'")).toEqual([]);
    expect(await consultar('SELECT caja_id FROM correos_cierre')).toEqual([]);

    await qr.fill('0');
    const [peticion] = await Promise.all([
      page.waitForRequest(r => r.headers()['next-action'] && r.postData()?.includes('"efectivoReal"')),
      declarar.click(),
    ]);
    expect(peticion.postData()).toContain('"efectivoReal":"0.00"');
    expect(peticion.postData()).toContain('"qrReal":"0"');
    await expect(dialogo).toBeHidden();
    expect(await consultar('SELECT estado, efectivo_real::int, qr_real::int, diferencia_qr::int FROM cajas')).toEqual([
      { estado: 'cerrada', efectivo_real: 0, qr_real: 0, diferencia_qr: 0 },
    ]);
  });
});
