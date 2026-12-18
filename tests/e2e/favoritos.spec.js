const {
  test, expect, productos, iniciarCajero, vender, apiNavegador, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');

test.use({ escenario: 'Y' });

const operadorAlterno = 'Cajero Alterno E2E';
const prefijoFavoritos = 'pos:favoritos:v1:';
const filtro = page => page.getByRole('button', { name: 'Favoritos', exact: true });
const tarjeta = (page, producto) => page.getByRole('button', { name: producto.nombre, exact: true });
const estrella = (page, producto) => page.getByRole('button', { name: `Favorito: ${producto.nombre}`, exact: true });

async function iniciarEnTerminalEmparejada(page, operador) {
  await page.getByLabel('Selecciona tu Usuario').selectOption({ label: operador });
  await page.getByLabel('PIN / Contraseña').fill(process.env.POS_E2E_PIN);
  await page.getByRole('button', { name: 'Ingresar a Caja' }).click();
  await expect(filtro(page)).toBeEnabled();
}

test('Favoritos del POS · recarga, rechazo de guardado, recuperación y cambio de ámbito', async ({
  page, turno, consultar, fijarPrecio, poolComercial, playwright, browser,
}) => {
  test.setTimeout(120_000);
  const { efectivo: cafe, qr: jugo, mixto: sandwich } = productos;
  const [productoCafe] = await consultar('SELECT id FROM productos WHERE nombre = $1', [cafe.nombre]);
  const { datos: { usuarioSesion } } = await apiNavegador(page, '/api/caja');
  const clave = `${prefijoFavoritos}${usuarioSesion.tenantId}:${usuarioSesion.id}`;
  expect(turno.estado).toBe('abierta');
  await page.setViewportSize({ width: 360, height: 800 });

  await expect(filtro(page)).toBeEnabled();
  await filtro(page).press('Space');
  await expect(page.getByText('Aún no tienes productos favoritos.')).toBeVisible();
  await filtro(page).press('Enter');
  await tarjeta(page, cafe).focus();
  await page.keyboard.press('Tab');
  await expect(estrella(page, cafe)).toBeFocused();
  await page.keyboard.press('Space');
  await expect(estrella(page, cafe)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('El carrito está vacío')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Proceder al Cobro (Bs 0.00)' })).toBeDisabled();
  const guardado = JSON.stringify([String(productoCafe.id)]);
  expect(await page.evaluate(clave => localStorage.getItem(clave), clave)).toBe(guardado);

  await fijarPrecio(cafe, 31.40);
  await prepararEnBaseComercial(poolComercial, cliente => cliente.query(
    'UPDATE productos SET categoria = $1 WHERE nombre = $2', ['Bebidas E2E', jugo.nombre]
  ));
  await page.addInitScript(prefijo => {
    const { getItem, setItem } = Storage.prototype;
    Storage.prototype.getItem = function (clave) {
      if (clave.startsWith(prefijo) && sessionStorage.getItem('e2e-favoritos-sin-lectura')) {
        throw new DOMException('Lectura rechazada para la prueba', 'SecurityError');
      }
      return getItem.call(this, clave);
    };
    Storage.prototype.setItem = function (clave, valor) {
      if (clave.startsWith(prefijo) && window.e2eFavoritosSinEscritura) {
        throw new DOMException('Cuota agotada para la prueba', 'QuotaExceededError');
      }
      return setItem.call(this, clave, valor);
    };
  }, prefijoFavoritos);
  await page.evaluate(() => sessionStorage.setItem('e2e-favoritos-sin-lectura', '1'));
  await page.reload();
  await expect(page.getByText(/No se pudieron cargar tus favoritos/)).toBeVisible();
  await expect(filtro(page)).toBeDisabled();
  await expect(tarjeta(page, cafe)).toContainText('Bs 31.40');
  await page.evaluate(() => sessionStorage.removeItem('e2e-favoritos-sin-lectura'));
  const reintentar = page.getByRole('button', { name: 'Reintentar favoritos' });
  await reintentar.press('Enter');
  await expect(estrella(page, cafe)).toHaveAttribute('aria-pressed', 'true');

  await filtro(page).press('Enter');
  await expect(tarjeta(page, sandwich)).toBeHidden();
  await page.getByRole('button', { name: 'Bebidas E2E 1', exact: true }).click();
  await expect(page.getByText('No hay favoritos que coincidan con los filtros actuales.')).toBeVisible();
  await page.getByRole('button', { name: 'Restablecer a todas' }).click();
  const buscar = page.getByPlaceholder('Buscar producto...');
  await buscar.fill(sandwich.nombre);
  await expect(page.getByText('No hay favoritos que coincidan con los filtros actuales.')).toBeVisible();
  await filtro(page).press('Enter');
  await expect(buscar).toHaveValue(sandwich.nombre);
  await expect(tarjeta(page, sandwich)).toBeVisible();
  await buscar.clear();

  await page.evaluate(() => { window.e2eFavoritosSinEscritura = true; });
  await estrella(page, jugo).press('Enter');
  await expect(page.getByText(/No se guardaron tus favoritos/)).toBeVisible();
  await expect(estrella(page, jugo)).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(clave => localStorage.getItem(clave), clave)).toBe(guardado);
  await vender(page, sandwich, 'efectivo');
  await expect(reintentar).toBeVisible();
  await expect(estrella(page, jugo)).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => { window.e2eFavoritosSinEscritura = false; });
  await reintentar.press('Enter');
  await expect(reintentar).toBeHidden();
  await page.reload();
  await expect(filtro(page)).toBeEnabled();
  await filtro(page).press('Enter');
  await expect(estrella(page, jugo)).toHaveAttribute('aria-pressed', 'true');
  await tarjeta(page, jugo).press('Enter');
  await expect(tarjeta(page, jugo)).toBeDisabled();
  await tarjeta(page, jugo).press('Enter');
  await expect(page.getByRole('button', { name: 'Proceder al Cobro (Bs 20.00)' })).toBeVisible();
  await estrella(page, jugo).press('Space');
  await expect(filtro(page)).toBeFocused();
  await expect(tarjeta(page, jugo)).toBeHidden();
  await expect(page.getByRole('button', { name: 'Proceder al Cobro (Bs 20.00)' })).toBeVisible();

  await prepararEnBaseComercial(poolComercial, async cliente => {
    const { rows: [operador] } = await cliente.query(`
      INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
      SELECT tenant_id, $2, $3, pin_o_password, rol FROM usuarios WHERE id = $1
      RETURNING id
    `, [usuarioSesion.id, operadorAlterno, operadorAlterno.toLowerCase()]);
    const { rows: [estacion] } = await cliente.query(
      'INSERT INTO cajas_fisicas (nombre) VALUES ($1) RETURNING id', ['Estacion Alterna E2E']
    );
    await cliente.query('INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, $2, 100)',
      [operador.id, estacion.id]);
  });

  const urlOtroNegocio = `http://${escenarios.Z}.localhost:${process.env.POS_E2E_BOUND_PORT}`;
  const otroContexto = await browser.newContext({ baseURL: urlOtroNegocio });
  try {
    const otro = await otroContexto.newPage();
    // Precarga la entrada de A en el origen de B para comprobar también la clave, además del aislamiento por origen.
    await otro.addInitScript(({ clave, guardado }) => { localStorage.setItem(clave, guardado); }, { clave, guardado });
    await iniciarCajero(otro, playwright, urlOtroNegocio);
    await otro.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100');
    await otro.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
    await expect(filtro(otro)).toBeEnabled();
    const { datos } = await apiNavegador(otro, '/api/caja');
    expect(datos.usuarioSesion.tenantId).not.toBe(usuarioSesion.tenantId);
    expect(String(datos.usuarioSesion.id)).toBe(String(usuarioSesion.id));
    expect(String(datos.productos.find(p => p.nombre === cafe.nombre).id)).toBe(String(productoCafe.id));
    await filtro(otro).click();
    await expect(otro.getByText('Aún no tienes productos favoritos.')).toBeVisible();
  } finally {
    await otroContexto.close();
  }

  async function volverALogin() {
    const salida = await apiNavegador(page, '/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accion: 'logout' }),
    });
    expect(salida.status).toBe(200);
    await page.reload();
  }

  await volverALogin();
  await iniciarEnTerminalEmparejada(page, operadorAlterno);
  await filtro(page).press('Enter');
  await expect(page.getByText('Aún no tienes productos favoritos.')).toBeVisible();
  await volverALogin();
  await iniciarEnTerminalEmparejada(page, usuarioSesion.nombre);
  await expect(estrella(page, cafe)).toHaveAttribute('aria-pressed', 'true');

  await prepararEnBaseComercial(poolComercial, cliente => cliente.query(
    'UPDATE productos SET activo = 0 WHERE id = $1', [productoCafe.id]
  ));
  await page.reload();
  await expect(filtro(page)).toBeEnabled();
  await filtro(page).press('Enter');
  await expect(page.getByText('Aún no tienes productos favoritos.')).toBeVisible();
  await expect.poll(() => page.evaluate(clave => localStorage.getItem(clave), clave)).toBe('[]');
});
