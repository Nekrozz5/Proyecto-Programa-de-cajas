const { test, expect, iniciarAdmin, cerrarTurno, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');

async function abrirHistorial(page) {
  const boton = page.getByRole('button', { name: 'Historial unificado de acciones de usuarios' });
  await boton.focus();
  await expect(boton).toBeFocused();
  await boton.press('Enter');
  return page.getByRole('region', { name: 'Historial de acciones' });
}

function acciones(historial) {
  return historial.getByRole('list', { name: 'Acciones confirmadas' }).getByRole('listitem');
}

test.describe('Historial de acciones del negocio', () => {
  test.use({ escenario: 'BC' });

  test('BC · reapertura confirmada, rechazo, recarga y aislamiento', async ({ page, paginaAdmin, browser, baseURL, turno, consultar }) => {
    await cerrarTurno(page, turno, 100, 0);
    await iniciarAdmin(paginaAdmin);
    const otraVista = await paginaAdmin.context().newPage();
    await otraVista.goto('/admin/arqueos');
    await otraVista.getByRole('button', { name: 'Reabrir este Turno' }).click();
    await otraVista.getByPlaceholder('Motivo de reapertura...').fill('Reapertura rechazada');

    await paginaAdmin.getByRole('button', { name: 'Reabrir este Turno' }).click();
    await paginaAdmin.getByPlaceholder('Motivo de reapertura...').fill('Reconteo de prueba');
    await paginaAdmin.getByRole('button', { name: 'Confirmar', exact: true }).click();
    await expect(paginaAdmin.getByText(`Caja #${turno.id} reabierta exitosamente.`, { exact: false })).toBeVisible();
    await otraVista.getByRole('button', { name: 'Confirmar', exact: true }).click();
    await expect(otraVista.getByText(/ya se encuentra abierto/)).toBeVisible();

    const filas = await consultar(`SELECT id::text, actor_id::text, entidad_id::text, motivo
      FROM eventos_auditoria WHERE entidad = 'cajas' AND evento = 'reapertura'`);
    const [admin] = await consultar("SELECT id::text FROM usuarios WHERE rol = 'admin'");
    const [cajero] = await consultar("SELECT id::text FROM usuarios WHERE rol = 'user'");
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ actor_id: admin.id, entidad_id: String(turno.id), motivo: 'Reconteo de prueba' });
    expect(admin.id).not.toBe(cajero.id);

    for (let visita = 0; visita < 2; visita++) {
      if (visita) await paginaAdmin.reload();
      const historial = await abrirHistorial(paginaAdmin);
      await expect(acciones(historial)).toHaveCount(1);
      await expect(acciones(historial).first()).toContainText(`eventos_auditoria:${filas[0].id}`);
      await expect(acciones(historial).first()).toContainText(`EjecutorUsuario #${admin.id}`);
      await expect(acciones(historial).first()).toContainText('AutorizadorSin registro separado');
      await expect(acciones(historial).first()).toContainText('Reconteo de prueba');
      await expect(historial).not.toContainText('Reapertura rechazada');
    }

    // La sesión del otro negocio es independiente aunque sus IDs de usuario coincidan.
    const otroURL = new URL(baseURL);
    otroURL.hostname = `${escenarios.BD}.localhost`;
    const otro = await browser.newContext({ baseURL: otroURL.href });
    try {
      const otroAdmin = await otro.newPage();
      await iniciarAdmin(otroAdmin);
      const historial = await abrirHistorial(otroAdmin);
      await expect(historial.getByRole('status')).toHaveText('No hay acciones para los filtros aplicados.');
      await expect(acciones(historial)).toHaveCount(0);
    } finally {
      await otro.close();
    }
  });
});

test.describe('Paginación y estados del historial', () => {
  test.use({ escenario: 'BE' });

  test('BE · 51 eventos simultáneos, filtros, error recuperable y teclado a 360 px', async ({ paginaAdmin, poolComercial, consultar }) => {
    // Filas sintéticas simultáneas para cruzar el límite real de 50 en el navegador.
    await prepararEnBaseComercial(poolComercial, cliente => cliente.query(`
      INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, ocurrido_en)
      SELECT 'usuarios', u.id, 'permiso_fiscal_habilitado', u.id, '2026-12-01 04:00:00.000001+00'
      FROM usuarios u CROSS JOIN generate_series(1, 51) WHERE u.rol = 'admin'`));
    const esperadas = (await consultar('SELECT id::text FROM eventos_auditoria ORDER BY eventos_auditoria.id DESC'))
      .map(fila => `eventos_auditoria:${fila.id}`);
    const [admin] = await consultar("SELECT id::text FROM usuarios WHERE rol = 'admin'");
    await iniciarAdmin(paginaAdmin);
    await paginaAdmin.setViewportSize({ width: 360, height: 800 });
    const historial = await abrirHistorial(paginaAdmin);
    await expect(acciones(historial)).toHaveCount(50);
    const referencias = () => acciones(historial).locator('dd.font-mono').allTextContents();
    expect(await referencias()).toEqual(esperadas.slice(0, 50));
    await historial.getByRole('button', { name: 'Siguiente' }).press('Enter');
    await expect(acciones(historial)).toHaveCount(1);
    await expect(historial.getByRole('status')).toBeFocused();
    expect(await referencias()).toEqual(esperadas.slice(50));
    await expect(historial.getByRole('button', { name: 'Siguiente' })).toBeDisabled();
    await historial.getByRole('button', { name: 'Anterior' }).press('Enter');
    await expect(acciones(historial)).toHaveCount(50);
    expect(await referencias()).toEqual(esperadas.slice(0, 50));

    await historial.getByLabel('Desde').fill('2026-12-01');
    await historial.getByLabel('Hasta').fill('2026-12-01');
    await historial.getByLabel('ID de usuario (ejecutor o autorizador)').fill(admin.id);
    await historial.getByLabel('Tipo de acción').selectOption('permiso_fiscal_habilitado');
    await historial.getByRole('button', { name: 'Consultar historial' }).press('Enter');
    await expect(historial.getByRole('status')).toHaveText('Página 1 · 50 acciones');
    await historial.getByText('Cobertura histórica de las fuentes').click();
    await expect(historial.getByText(/Permiso fiscal habilitado · eventos_auditoria/)).toBeVisible();

    await historial.getByLabel('Tipo de acción').selectOption('reapertura');
    await historial.getByRole('button', { name: 'Consultar historial' }).click();
    await expect(historial.getByRole('status')).toHaveText('No hay acciones para los filtros aplicados.');
    await expect(acciones(historial)).toHaveCount(0);

    // Interrumpir solo el POST de la consulta, con la carga detenida hasta comprobarla.
    let liberar;
    const espera = new Promise(resolve => { liberar = resolve; });
    const ruta = '**/admin/arqueos';
    const interceptar = async route => {
      if (route.request().method() !== 'POST' || !route.request().headers()['next-action']) return route.continue();
      await espera;
      await route.abort('failed');
    };
    await paginaAdmin.route(ruta, interceptar);
    await historial.getByLabel('Tipo de acción').selectOption('permiso_fiscal_habilitado');
    try {
      await historial.getByRole('button', { name: 'Consultar historial' }).click();
      await expect(historial.getByRole('status')).toHaveText('Cargando historial…');
      await expect(acciones(historial)).toHaveCount(0);
    } finally {
      liberar();
    }
    await expect(historial.getByRole('alert')).toHaveText('No se pudo consultar el historial.');
    await paginaAdmin.unroute(ruta, interceptar);
    await historial.getByRole('button', { name: 'Reintentar consulta' }).press('Enter');
    await expect(acciones(historial)).toHaveCount(50);
    expect(await referencias()).toEqual(esperadas.slice(0, 50));
    await expect(historial.getByRole('alert')).toHaveCount(0);

    // Comprobar el recorrido de Tab y que el historial no genera desborde horizontal.
    await historial.getByLabel('ID de usuario (ejecutor o autorizador)').focus();
    await paginaAdmin.keyboard.press('Tab');
    await expect(historial.getByLabel('Tipo de acción')).toBeFocused();
    await paginaAdmin.keyboard.press('Tab');
    await expect(historial.getByRole('button', { name: 'Consultar historial' })).toBeFocused();
    expect(await historial.evaluate(elemento => elemento.scrollWidth <= elemento.clientWidth)).toBe(true);
    const caja = await historial.boundingBox();
    expect(caja.x).toBeGreaterThanOrEqual(0);
    expect(caja.x + caja.width).toBeLessThanOrEqual(360);
  });
});
