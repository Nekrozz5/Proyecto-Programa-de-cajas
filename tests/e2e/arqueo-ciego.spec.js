const {
  test, expect, productos, vender, iniciarAdmin, abrirArqueo, cerrarTurno, consultarArqueo, apiNavegador,
} = require('./helpers/ciclo-comercial');

test.describe('Conciliación del turno', () => {
  test.use({ escenario: 'F' });

  test('F · arqueo de Bs 168 frente a Bs 170 de efectivo y Bs 20 de QR', async ({ page, paginaAdmin, turno, consultar }) => {
    await vender(page, productos.mixto, 'efectivo');
    await vender(page, productos.qr, 'qr');

    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await page.getByRole('button', { name: '3. Registrar Egreso', exact: true }).click();
    await page.getByLabel('Monto que sale de Caja (Bs):').fill('10');
    await page.getByLabel('Motivo Obligatorio:', { exact: true }).fill('Gasto de caja E2E');
    await page.getByRole('button', { name: 'Confirmar Salida de Efectivo' }).click();
    await expect(page.getByText(/^Egreso #\d+ registrado por Cajero E2E\.$/)).toBeVisible();

    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await page.getByRole('button', { name: '2. Ingresar Efectivo / Sencillo', exact: true }).click();
    await page.getByLabel('Monto en Efectivo que Entra al Cajón (Bs):').fill('50');
    await page.getByLabel('Motivo Obligatorio (Justificación):').fill('Aporte de sencillo E2E');
    await page.getByRole('button', { name: 'Confirmar Entrada de Efectivo' }).click();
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

  test('G · el arqueo del cajero permanece vacío y no recibe el efectivo esperado', async ({ page, turno }) => {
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
  });
});
