const { randomUUID, generateKeyPairSync } = require('node:crypto');
const { Pool } = require('pg');
const { test, expect, iniciarAdmin, apiNavegador, vender, productos, estacion } = require('./helpers/ciclo-comercial');
const { panel } = require('./helpers/plataforma');
const { escenarios, consultarEstadoComercial } = require('./helpers/datos-comerciales');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { aleatorio, resumen, opcionesCookie } = require('../../server/lib/sesion-plataforma');

test.use({ escenario: 'BY', viewport: { width: 360, height: 800 }, trace: 'off', screenshot: 'off', video: 'off' });
const boton = (pagina, name) => pagina.getByRole('button', { name, exact: true });
const plazas = pagina => pagina.getByRole('region', { name: 'Plazas de este negocio' });
const ficha = id => panel + '/plataforma?vista=ficha&id=' + id;

async function comprobarAncho(pagina) {
  expect(await pagina.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

function controlTemporal() {
  const url = process.env.CONTROL_DATABASE_URL;
  if (!/^\/pos_f3_[a-f0-9]{20}_0$/.test(new URL(url).pathname)) throw new Error('Se requiere el control temporal.');
  return url;
}

// El ingreso con segundo factor se prueba en M47. Aquí se crea una sesión
// sintética del control desechable y se elimina al terminar.
async function conPanel(pagina, ejecutar) {
  const control = new Pool({ connectionString: controlTemporal(), max: 1 });
  const token = aleatorio();
  const previo = process.env.NODE_ENV;
  let huella;
  try {
    process.env.NODE_ENV = 'development';
    huella = resumen(panel, 'sesion', token);
  } finally {
    if (previo === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previo;
  }
  const actor = randomUUID();
  try {
    await ejecutarMigracionesPlataforma({ planes: true });
    await control.query(`INSERT INTO plataforma_identidad
      (id, usuario, password_hash, estado, permisos, factor, ultimo_paso)
      VALUES ($1, 'cupos', '-', 'activa', '{sesion,negocios.leer,planes.leer,planes.asignar}', '-', 1)`, [actor]);
    await control.query(`INSERT INTO plataforma_sesiones (resumen, actor, mfa_en, actividad_en)
      VALUES ($1, $2, now(), now())`, [huella, actor]);
    await pagina.context().addCookies([{
      url: panel, name: opcionesCookie(panel, 'sesion').name, value: token, httpOnly: true, sameSite: 'Strict',
    }]);
    const { rows } = await control.query('SELECT slug, tenant_id FROM control_tenants WHERE slug = ANY($1)',
      [[escenarios.BY, escenarios.BZ]]);
    const id = escenario => rows.find(r => r.slug === escenarios[escenario]).tenant_id;
    await ejecutar(control, id('BY'), id('BZ'));
  } finally {
    await control.query('DELETE FROM plataforma_sesiones WHERE actor = $1', [actor]);
    await control.query('DELETE FROM plataforma_identidad WHERE id = $1', [actor]);
    await control.end();
  }
}

async function asignar(pagina, id, codigo) {
  await pagina.goto(ficha(id));
  await pagina.getByRole('link', { name: 'Gestionar planes' }).click();
  await pagina.getByLabel('Plan y versión').selectOption(codigo + ':1');
  await boton(pagina, 'Revisar cambio').click();
  await boton(pagina, 'Confirmar asignación').click();
  await expect(pagina.getByText(/Asignación registrada el/)).toBeVisible();
}

async function prepararAlta(pagina, nombre) {
  await pagina.getByPlaceholder('Nombre completo o usuario').fill(nombre);
  await pagina.getByPlaceholder('PIN o Contraseña inicial').fill(process.env.POS_E2E_PIN);
}

async function activar(pagina, nombre) {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { datos } = await apiNavegador(pagina, '/api/auth/device', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accion: 'crear-desafio' }),
  });
  const body = JSON.stringify({
    accion: 'emparejar', codigo: datos.desafio.codigo, nombre, operacionId: randomUUID(),
    clavePublica: publicKey.export({ type: 'spki', format: 'pem' }).trim(),
  });
  return () => apiNavegador(pagina, '/api/auth/device', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
}

test('PLAN-004 · dos pestañas, canje recuperable y reducción sin expulsiones', async ({
  page, paginaAdmin: local, consultar,
}) => {
  test.setTimeout(180_000);
  await conPanel(page, async (control, uno, dos) => {
    await page.goto(ficha(uno));
    const enlace = page.getByRole('link', { name: 'Consultar cupos' });
    await enlace.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Sin límite asignado')).toHaveCount(2);
    await expect(page.locator('main time')).toHaveAttribute('datetime', /^\d{4}-\d\d-\d\dT/);
    await comprobarAncho(page);
    await control.query("UPDATE control_tenants SET estado = 'migrando' WHERE tenant_id = $1", [uno]);
    await boton(page, 'Actualizar cupos').click();
    await expect(page.getByText('Consumo no disponible.')).toBeVisible();
    await expect(page.locator('main time')).toHaveCount(0);
    await control.query("UPDATE control_tenants SET estado = 'activo' WHERE tenant_id = $1", [uno]);
    let liberar;
    const pausa = new Promise(resolve => { liberar = resolve; });
    const detener = async ruta => {
      if (ruta.request().headers()['next-action']) await pausa;
      await ruta.continue();
    };
    await page.route('**/plataforma*', detener);
    await boton(page, 'Reintentar consulta de cupos').press('Enter');
    try {
      await expect(page.getByText('Cargando cupos…')).toBeVisible();
    } finally {
      liberar();
    }
    await expect(page.getByText('Sin límite asignado')).toHaveCount(2);
    await page.unroute('**/plataforma*', detener);
    await asignar(page, uno, 'basico');
    await asignar(page, dos, 'premium');
    await local.setViewportSize({ width: 360, height: 800 });
    await iniciarAdmin(local, 'propietario', '/admin/usuarios');
    await expect(plazas(local)).toContainText('3 de 3');
    await expect(plazas(local)).toContainText('0 de 1');
    await expect(local.getByText('Todavía no hay terminales emparejadas.')).toBeVisible();
    await comprobarAncho(local);
    // La actualización también consulta terminales y puede haber lecturas en cola.
    // Mantener el corte hasta que falle la de plazas, sin depender del orden.
    const interrumpir = ruta => ruta.request().headers()['next-action'] ? ruta.abort() : ruta.continue();
    await local.route('**/admin/usuarios*', interrumpir);
    try {
      await boton(local, 'Actualizar plazas').press('Enter');
      await expect(plazas(local)).toContainText('Consumo no disponible');
    } finally {
      await local.unroute('**/admin/usuarios*', interrumpir);
    }
    await boton(local, 'Reintentar consulta de plazas').press('Enter');
    await expect(plazas(local)).toContainText('3 de 3');
    local.on('dialog', dialogo => dialogo.accept());
    const baja = nombre => local.getByRole('listitem').filter({ hasText: nombre })
      .getByRole('button', { name: 'Dar de baja' }).click();
    await baja('Cajero E2E');
    await expect(plazas(local)).toContainText('2 de 3');
    const otra = await local.context().newPage();
    await otra.goto(local.url());
    await expect(plazas(otra)).toContainText('2 de 3');
    const paginas = [local, otra];
    await Promise.all(paginas.map((p, i) => prepararAlta(p, 'Operador privado ' + i)));
    await Promise.all(paginas.map(p => boton(p, 'Crear Usuario').click()));
    for (const p of paginas) await expect(plazas(p)).toContainText('3 de 3');
    const altas = await consultar("SELECT nombre FROM usuarios WHERE nombre LIKE 'Operador privado %'");
    expect(altas).toHaveLength(1);
    const perdedora = altas[0].nombre.endsWith('0') ? otra : local;
    await expect(perdedora.getByText(/No hay plazas de usuarios/).first()).toBeVisible();
    await otra.close();
    await local.reload();
    await boton(local, 'Reactivar a Cajero E2E').click();
    await expect(local.getByText(/No hay plazas de usuarios/).first()).toBeVisible();
    await baja(altas[0].nombre);
    await expect(plazas(local)).toContainText('2 de 3');
    await boton(local, 'Reactivar a Cajero E2E').click();
    await expect(plazas(local)).toContainText('3 de 3');

    const primera = await activar(local, 'Terminal privada A');
    const segunda = await activar(local, 'Terminal privada B');
    await local.reload();
    await expect(plazas(local)).toContainText('0 de 1');
    expect((await primera()).status).toBe(200);
    expect((await segunda()).status).toBe(409);
    await boton(local, 'Actualizar plazas').press('Enter');
    await expect(plazas(local)).toContainText('1 de 1');
    await boton(local, 'Revocar').click();
    await expect(plazas(local)).toContainText('0 de 1');
    expect((await segunda()).status).toBe(200);
    await asignar(page, uno, 'estandar');
    await local.reload();
    await expect(plazas(local)).toContainText('1 de 3');
    await prepararAlta(local, 'Alta recuperada');
    const operaciones = [];
    const perderConfirmacion = async ruta => {
      const peticion = ruta.request();
      if (!peticion.headers()['next-action'] || !peticion.postData()?.includes('Alta recuperada')) {
        return ruta.continue();
      }
      operaciones.push(JSON.parse(peticion.postData())[0].operacionId);
      if (operaciones.length === 1) {
        // El cliente HTTP de Playwright no resuelve *.localhost como Chromium.
        const url = new URL(peticion.url());
        const host = url.host;
        url.hostname = '127.0.0.1';
        const respuesta = await ruta.fetch({
          url: url.href, headers: { ...await peticion.allHeaders(), host },
        }).catch(() => null);
        expect(respuesta?.ok()).toBe(true);
        expect(await consultar('SELECT tipo FROM cupos_operaciones WHERE operacion_id = $1', [operaciones[0]]))
          .toEqual([{ tipo: 'alta' }]);
        return ruta.abort();
      }
      return ruta.continue();
    };
    await local.route('**/admin/usuarios*', perderConfirmacion);
    await boton(local, 'Crear Usuario').click();
    await boton(local, 'Reintentar operación').press('Enter');
    await expect(boton(local, 'Reintentar operación')).toHaveCount(0);
    await local.unroute('**/admin/usuarios*', perderConfirmacion);
    expect(operaciones[0]).toMatch(/^[a-f0-9-]{36}$/);
    expect(operaciones).toEqual([operaciones[0], operaciones[0]]);
    expect(await consultar('SELECT tipo FROM cupos_operaciones WHERE operacion_id = $1', [operaciones[0]]))
      .toEqual([{ tipo: 'alta' }]);
    await expect(plazas(local)).toContainText('4 de 10');
    const tercera = await activar(local, 'Terminal privada C');
    expect((await tercera()).status).toBe(200);
    await asignar(page, uno, 'basico');
    await local.reload();
    await expect(plazas(local)).toContainText('4 de 3');
    await expect(plazas(local)).toContainText('2 de 1');
    await expect(plazas(local).getByText(/Exceso de 1/)).toHaveCount(2);
    await expect(plazas(local)).not.toContainText(/Premium|Básico|plataforma|e2e-cupos-otro/i);
    await comprobarAncho(local);
    for (const [id, usuarios, terminales] of [[uno, '4 de 3', '2 de 1'], [dos, '3 de 30', '0 de 10']]) {
      await page.goto(ficha(id));
      await page.getByRole('link', { name: 'Consultar cupos' }).click();
      const vista = page.getByRole('main');
      await expect(vista).toHaveCount(1);
      await expect(vista).toContainText(usuarios);
      await expect(vista).toContainText(terminales);
      // Incluye en el control de privacidad la vista oculta durante la transición.
      await expect.poll(async () => (await page.locator('main').allTextContents()).join('\n'))
        .not.toMatch(/Terminal privada|Operador privado|Cajero E2E|Alta recuperada|PIN|ID #/);
      await comprobarAncho(page);
    }
    expect((await control.query(`SELECT motivo FROM plataforma_eventos WHERE operacion = 'cupos.leer'
        AND destino = $1 ORDER BY instante`, [uno])).rows.map(e => e.motivo)).toEqual(['ok', 'servicio', 'ok', 'ok']);
    expect((await consultar("SELECT count(*)::int AS n FROM dispositivos_pos WHERE estado = 'activo'"))[0].n).toBe(2);
    expect((await consultar('SELECT count(*)::int AS n FROM usuarios WHERE activo = 1'))[0].n).toBe(4);
  });
});

test.describe('Sesión del cajero', () => {
  test.use({ escenario: 'BZ' });

  test('AUTH-001 · la baja exige un ingreso nuevo en la misma terminal y conserva el turno', async ({
    page, paginaAdmin, consultar, turno,
  }) => {
    test.setTimeout(120_000);
    controlTemporal();
    await ejecutarMigracionesPlataforma({ planes: true });
    const sesion = async () => {
      const { status, datos } = await apiNavegador(page, '/api/auth');
      expect(status).toBe(200);
      return datos.usuarioSesion;
    };
    const credencial = async () => (await page.context().cookies()).find(c => c.name === 'pos_session')?.value;
    const original = await credencial();
    expect(Boolean(original)).toBe(true);
    const cajero = await sesion();
    expect(cajero.rol).toBe('user');

    // Tomar una venta real como modelo y cambiar su clave en cada intento.
    // Chromium conserva la sesión original sin grabar el estado del navegador.
    const [respuesta] = await Promise.all([
      page.waitForResponse(r => r.request().headers()['next-action'] && r.request().postData()?.includes('metodoPago')),
      vender(page, productos.efectivo, 'efectivo'),
    ]);
    const peticion = respuesta.request();
    const [venta] = JSON.parse(peticion.postData());
    const accion = peticion.headers()['next-action'];
    const estado = async () => {
      const { movimientos, pagos, detalle, stock, kardex, turnos } = await consultarEstadoComercial(consultar);
      return { movimientos, pagos, detalle, stock, kardex, turnos };
    };
    const inicial = await estado();
    async function comprobarRechazo() {
      expect(await credencial() === original).toBe(true);
      const usuario = await sesion();
      const rechazado = await page.evaluate(async ({ accion, venta }) => {
        const respuesta = await fetch('/caja/pos', {
          method: 'POST',
          headers: { 'next-action': accion, 'Content-Type': 'text/plain;charset=UTF-8', Accept: 'text/x-component' },
          body: JSON.stringify([venta]),
        });
        return respuesta.ok && (await respuesta.text()).includes('"status":401');
      }, { accion, venta: { ...venta, claveVenta: randomUUID() } });
      expect(usuario).toBeNull();
      expect(rechazado).toBe(true);
      expect(await estado()).toEqual(inicial);
    }

    await iniciarAdmin(paginaAdmin, 'propietario', '/admin/usuarios');
    paginaAdmin.on('dialog', dialogo => dialogo.accept());
    await paginaAdmin.getByRole('listitem').filter({ hasText: 'Cajero E2E' })
      .getByRole('button', { name: 'Dar de baja' }).click();
    const reactivar = boton(paginaAdmin, 'Reactivar a Cajero E2E');
    await expect(reactivar).toBeVisible();
    await comprobarRechazo();
    await reactivar.click();
    await expect(reactivar).toHaveCount(0);
    expect(await consultar('SELECT activo FROM usuarios WHERE id = $1', [cajero.id])).toEqual([{ activo: 1 }]);
    await comprobarRechazo();

    // Salir retira la sesión sin cerrar el turno ni desemparejar la terminal.
    await boton(page, 'Abrir menú de navegación').click();
    page.on('dialog', dialogo => dialogo.accept());
    await boton(page, 'Salir').click();
    await expect(page.getByText('Iniciar Sesión en Caja', { exact: true })).toBeVisible();
    await page.getByLabel('Selecciona tu Usuario').selectOption({ label: 'Cajero E2E' }, { timeout: 5000 });
    await page.getByLabel('PIN / Contraseña').fill(process.env.POS_E2E_PIN);
    await boton(page, 'Ingresar a Caja').click();
    await expect(page.getByText(`Turno #${turno.id} (${estacion})`)).toBeVisible();
    expect(await sesion()).toEqual(cajero);
    expect(await credencial() !== original).toBe(true);
    expect(await consultar("SELECT id FROM cajas WHERE estado = 'abierta'")).toEqual([{ id: turno.id }]);
    expect(await consultar("SELECT id FROM dispositivos_pos WHERE estado = 'activo'")).toEqual([{ id: String(cajero.deviceId) }]);
    expect(await estado()).toEqual(inicial);
  });
});
