const { test, expect } = require('@playwright/test');
const { apiNavegador, iniciarAdmin, iniciarCajero } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');

const origen = escenario => `http://${escenarios[escenario]}.localhost:${process.env.POS_E2E_BOUND_PORT}`;
const rutaConfig = '/admin/configuracion';
const logoA = 'https://media.example.test/negocio-a.png';
const logoB = 'https://media.example.test/negocio-b.png';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4P8EBAARhAdAIbX/5AAAAAElFTkSuQmCC', 'base64');
const marca = pagina => pagina.getByRole('region', { name: 'Identidad visual del negocio' });
const vista = pagina => pagina.getByRole('region', { name: 'Vista previa de la marca' });
const portalCaja = pagina => pagina.getByRole('link', { name: 'Ir a Caja (Ventas)' });

async function leer(pagina) {
  const [respuesta, resultado] = await Promise.all([
    pagina.waitForResponse(r => new URL(r.url()).pathname === '/api/configuracion' && r.request().method() === 'GET'),
    apiNavegador(pagina, '/api/configuracion')
  ]);
  expect(resultado.status).toBe(200);
  expect(respuesta.headers()['cache-control']).toContain('no-store');
  return resultado.datos.configuracion;
}

function enviar(pagina, ruta, method, datos) {
  return apiNavegador(pagina, ruta, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(datos)
  });
}

async function configurar(pagina, destino, logo, primario, secundario) {
  await iniciarAdmin(pagina, 'propietario', `${destino}${rutaConfig}`);
  await marca(pagina).getByLabel('URL del logo (opcional)').fill(logo);
  await marca(pagina).getByLabel('Color primario', { exact: true }).fill(primario);
  await marca(pagina).getByLabel('Color secundario', { exact: true }).fill(secundario);
}

async function cabeEnPantalla(pagina) {
  expect(await pagina.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
}

async function responderLogo(ruta) {
  if (ruta.request().url() === logoB) return ruta.abort();
  expect(ruta.request().headers().referer).toBeUndefined();
  await ruta.fulfill({
    contentType: 'image/png', body: png, headers: { 'access-control-allow-origin': '*' }
  });
}

test('CB y CC · previsualizar, corregir, guardar, alternar y restablecer sin mezclar marcas', async ({ context, page, browser, playwright }) => {
  test.setTimeout(180_000);
  const a = origen('CB');
  const b = origen('CC');
  const vecina = await context.newPage();
  const panel = await context.newPage();
  await page.setViewportSize({ width: 360, height: 780 });

  await context.route('https://media.example.test/**', responderLogo);
  let continuar;
  const espera = new Promise(resolve => { continuar = resolve; });
  const interrumpirCarga = async ruta => {
    await espera;
    await ruta.fulfill({ status: 503 });
  };
  await page.route('**/api/caja', interrumpirCarga);
  await page.goto(a);
  try {
    await expect(page.getByText('Cargando sistema...', { exact: true })).toBeVisible();
  } finally {
    continuar();
  }
  const alertaPortal = page.getByRole('main').getByRole('alert');
  await expect(alertaPortal).toHaveText('No se pudo cargar la identidad del negocio.');
  await expect(portalCaja(page)).toHaveCSS('background-color', 'rgb(2, 132, 199)');
  await page.unroute('**/api/caja', interrumpirCarga);
  await page.getByRole('button', { name: 'Reintentar carga' }).press('Enter');
  await expect(page.getByText('Negocio Comercial E2E', { exact: true })).toBeVisible();
  await expect(alertaPortal).toHaveCount(0);
  await expect(page.locator('main [data-marca-logo="alternativo"]')).toBeVisible();
  await cabeEnPantalla(page);
  const anonimo = await enviar(page, '/api/configuracion', 'PATCH', { color_primario: '#123456' });
  expect(anonimo.status).toBe(401);

  await configurar(page, a, 'http://media.example.test/logo.png', '#fffefe', '#fefefe');
  await expect(marca(page).getByLabel(/Tema visual|Nombre corto/)).toHaveCount(0);
  await expect(vista(page).getByText('Sin logo configurado.')).toBeVisible();
  const previsualizar = marca(page).getByRole('button', { name: 'Previsualizar' });
  await marca(page).getByLabel('Color secundario', { exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(previsualizar).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(vista(page).getByText(/Contraste bajo/)).toBeVisible();
  await expect(vista(page).getByText(/URL del logo fuera de/)).toBeVisible();
  await expect(vista(page).getByText('Color primario', { exact: true })).toHaveCSS('color', 'rgb(0, 0, 0)');
  await expect(page.locator('header.marca-acento')).toHaveCSS('border-top-color', 'rgb(2, 132, 199)');
  expect(await leer(page)).toMatchObject({ id: 1, logo_url: '', color_primario: '#0284C7' });

  const guardar = () => marca(page).getByRole('button', { name: 'Guardar marca', exact: true });
  const rechazo = page.waitForResponse(r => r.url() === `${a}/api/configuracion` && r.request().method() === 'PATCH');
  await guardar().press('Enter');
  expect((await rechazo).status()).toBe(400);
  await expect(marca(page).getByRole('alert')).toContainText('HTTPS');
  expect(await leer(page)).toMatchObject({ logo_url: '', color_primario: '#0284C7' });

  await marca(page).getByLabel('URL del logo (opcional)').fill(logoA);
  let continuarLogo;
  const esperaLogo = new Promise(resolve => { continuarLogo = resolve; });
  await page.route(logoA, async ruta => {
    await esperaLogo;
    await responderLogo(ruta);
  }, { times: 1 });
  try {
    await previsualizar.press('Enter');
    await expect(vista(page).getByText('Cargando logo…')).toBeVisible();
  } finally {
    continuarLogo();
  }
  await expect(vista(page).locator('[data-marca-logo="imagen"]')).toBeVisible();
  await guardar().press('Enter');
  await expect(marca(page).getByText('Marca guardada.')).toBeVisible();
  await expect(page.locator('header.marca-acento')).toHaveCSS('border-top-color', 'rgb(255, 254, 254)');
  await cabeEnPantalla(page);

  await iniciarAdmin(vecina, 'admin', `${b}${rutaConfig}`);
  await expect(marca(vecina)).toHaveCount(0);
  const denegado = await enviar(vecina, '/api/configuracion', 'PATCH', { color_primario: '#123456' });
  expect(denegado.status).toBe(403);
  expect(await leer(vecina)).toMatchObject({ id: 1, color_primario: '#0284C7' });
  expect((await enviar(vecina, '/api/auth', 'POST', { accion: 'logout' })).status).toBe(200);
  await configurar(vecina, b, logoB, '#21452a', '#1f2937');
  await marca(vecina).getByRole('button', { name: 'Previsualizar' }).click();
  await expect(vista(vecina).getByText(/No se pudo cargar el logo/)).toBeVisible();
  await marca(vecina).getByRole('button', { name: 'Guardar marca', exact: true }).click();
  await expect(marca(vecina).getByText('Marca guardada.')).toBeVisible();
  await expect(vecina.locator('header.marca-acento')).toHaveCSS('border-top-color', 'rgb(33, 69, 42)');
  await page.bringToFront();
  await page.reload();
  await expect(marca(page).getByLabel('URL del logo (opcional)')).toHaveValue(logoA);
  expect(await leer(vecina)).toMatchObject({ logo_url: logoB, color_primario: '#21452A', color_secundario: '#1F2937' });

  for (const [pestana, destino, color] of [[page, a, 'rgb(255, 254, 254)'], [vecina, b, 'rgb(33, 69, 42)']]) {
    await pestana.bringToFront();
    await pestana.goto(destino);
    await expect(portalCaja(pestana)).toHaveCSS('background-color', color);
    const caja = await browser.newContext({ baseURL: destino, viewport: { width: 360, height: 780 } });
    try {
      await caja.route('https://media.example.test/**', responderLogo);
      const pos = await caja.newPage();
      await iniciarCajero(pos, playwright, destino);
      await expect(pos.locator('header.marca-acento')).toHaveCSS('border-top-color', color);
      await expect(pos.locator('header .marca-secundaria')).toHaveCSS(
        'background-color', destino === a ? 'rgb(254, 254, 254)' : 'rgb(31, 41, 55)'
      );
      await pos.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).press('Enter');
      const menu = pos.getByRole('complementary', { name: 'Menú principal de caja' });
      await expect(menu.locator(`[data-marca-logo="${destino === a ? 'imagen' : 'alternativo'}"]`)).toBeVisible();
    } finally {
      await caja.close();
    }
  }
  await expect(vecina.locator('main [data-marca-logo="alternativo"]')).toBeVisible();
  await expect(vecina.getByRole('link', { name: 'Panel de Administración' })).toHaveCSS('color', 'rgb(255, 255, 255)');

  const peticionesPanel = [];
  panel.on('request', peticion => peticionesPanel.push(new URL(peticion.url()).pathname));
  const central = await panel.goto(`http://panel.localhost:${process.env.POS_E2E_BOUND_PORT}`);
  await expect(panel.getByText('AdmiCash', { exact: true }).first()).toBeVisible();
  expect(central.headers()['x-e2e-operativa']).toBeUndefined();
  expect(peticionesPanel).not.toContain('/api/caja');
  expect(peticionesPanel).not.toContain('/api/configuracion');
  await expect(panel.locator('.marca-acento, [data-marca-logo]')).toHaveCount(0);

  await page.bringToFront();
  await page.goto(`${a}${rutaConfig}`);
  await marca(page).getByRole('button', { name: 'Restablecer valores' }).press('Enter');
  await expect(vista(page).getByText('Sin logo configurado.')).toBeVisible();
  expect(await leer(page)).toMatchObject({ logo_url: logoA, color_primario: '#FFFEFE' });
  await guardar().press('Enter');
  await expect(marca(page).getByText('Marca guardada.')).toBeVisible();
  await page.goto(a);
  await expect(portalCaja(page)).toHaveCSS('background-color', 'rgb(2, 132, 199)');
  await expect(page.locator('main [data-marca-logo="alternativo"]')).toBeVisible();
  await vecina.bringToFront();
  await vecina.reload();
  await expect(portalCaja(vecina)).toHaveCSS('background-color', 'rgb(33, 69, 42)');
  await expect(vecina.locator('main [data-marca-logo="alternativo"]')).toBeVisible();
});
