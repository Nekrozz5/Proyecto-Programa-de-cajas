const { test, expect, conBaseComercial, estacion, iniciarAdmin, iniciarCajero } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { contextoOperativo } = require('../postgres-fixture');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { abrirCaja, cerrarCaja, reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { desplazarDia, hoyBolivia } = require('../../app/admin/_lib/comparacion');

test.use({ escenario: 'diferencias' });

function prepararNegocio(escenario, principal) {
  return conBaseComercial(escenario, async pool => {
    const { rows: usuarios } = await pool.query('SELECT id, rol, tenant_id FROM usuarios');
    const { user, propietario, admin } = Object.fromEntries(usuarios.map(usuario => [usuario.rol, usuario]));
    const { rows: [caja] } = await pool.query('SELECT id FROM cajas_fisicas WHERE nombre = $1', [estacion]);
    const contexto = contextoOperativo(pool, escenarios[escenario], user.tenant_id);
    return ejecutarConContextoTenant(contexto, async () => {
      if (!principal) {
        const primero = await abrirCaja(user.id, 100, caja.id);
        await cerrarCaja(primero, 109, admin.id, null, 'Sobrante del segundo negocio');
        return { operador: user.id, caja: caja.id, primero: String(primero) };
      }

      const { rows: [barra] } = await pool.query("INSERT INTO cajas_fisicas (nombre) VALUES ('Barra E2E') RETURNING id");
      // Cierre heredado con una fracción de centavo, previo al registro de actores.
      const { rows: [{ id: primero }] } = await pool.query(`
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial, estado, fecha_apertura, fecha_cierre,
            efectivo_esperado, efectivo_real, diferencia_efectivo)
        VALUES ($1, $2, 100, 'cerrada', now() - interval '24 hours', now() - interval '24 hours', 100, 99.999, -0.001)
        RETURNING id
      `, [user.id, caja.id]);
      await reabrirCajaConPermiso(propietario.id, primero, 'Recuento del cierre previo');
      await cerrarCaja(primero, 97, admin.id, null, 'Faltante en el recuento');
      const segundo = await abrirCaja(user.id, 100, barra.id);
      await cerrarCaja(segundo, 102, user.id, 0, 'Sobrante contado');
      return { operador: user.id, caja: caja.id, primero };
    });
  }, { soloLectura: false });
}

function esConsultaDiferencias(request) {
  return Boolean(request.headers()['next-action'] && request.postData()?.includes('"operadorId"'));
}

test('diferencias vigentes, detalle, filtros y reintento con aislamiento de sesión y negocio', async ({
  page, paginaAdmin, playwright, baseURL,
}) => {
  test.setTimeout(90_000);
  const local = await prepararNegocio('diferencias', true);
  expect(await prepararNegocio('diferenciasOtro', false)).toEqual(local);

  await paginaAdmin.setViewportSize({ width: 360, height: 800 });
  await iniciarAdmin(paginaAdmin);
  const informe = paginaAdmin.getByRole('region', { name: 'Diferencias por operador' });
  const filas = informe.getByRole('list', { name: 'Resultados por operador' }).locator(':scope > li');
  const fechas = { desde: informe.getByLabel('Desde', { exact: true }), hasta: informe.getByLabel('Hasta', { exact: true }) };
  const consultar = informe.getByRole('button', { name: 'Consultar', exact: true });
  const restablecer = informe.getByRole('button', { name: 'Restablecer filtros' });
  const hoy = hoyBolivia();
  const ayer = desplazarDia(hoy, -1);

  const [accion] = await Promise.all([
    paginaAdmin.waitForRequest(esConsultaDiferencias, { timeout: 10_000 }),
    informe.getByRole('button', { name: 'Ver diferencias' }).press('Enter'),
  ]);
  await test.step('periodo local, resumen de ambos medios y versiones del turno', async () => {
    await expect(fechas.desde).toHaveValue(desplazarDia(hoy, -29));
    await expect(fechas.hasta).toHaveValue(hoy);
    await expect(filas).toHaveCount(1);
    await expect(filas.first()).toContainText('Turnos con diferencias 2 / 2');
    await expect(filas.first()).toContainText('Neto−Bs 1,00');
    await expect(filas.first()).toContainText('Valor absolutoBs 5,00');
    await expect(filas.first()).toContainText('Faltantes1');
    await expect(filas.first()).toContainText('Sobrantes1');
    await expect(filas.first()).toContainText('Sin declarar1');
    expect(await informe.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    await informe.getByText('Ver cierres de Cajero E2E (3)', { exact: true }).press('Enter');
    const cierres = informe.getByRole('list', { name: 'Cierres de Cajero E2E' }).getByRole('listitem');
    const vigente = cierres.filter({ hasText: `Turno #${local.primero} · Versión 2 · Vigente` });
    const historico = cierres.filter({ hasText: 'Versión 1 · Histórico' });
    await expect(vigente).toContainText(estacion);
    await expect(vigente).toContainText('OperadorCajero E2E');
    await expect(vigente).toContainText('Cerrado porAdministrador E2E');
    await expect(vigente).toContainText('Reabierto antes porPropietario E2E');
    await expect(vigente).toContainText('Efectivo−Bs 3,00');
    await expect(vigente).toContainText('QRSin declarar');
    await expect(vigente.locator('time')).toHaveAttribute('datetime', new RegExp(`^${hoy}T`));
    await expect(historico).toContainText('Reabierto después porPropietario E2E');
    await expect(historico).toContainText('Fuera de escala (-0.001 Bs)');
    const segundo = cierres.filter({ hasText: 'Barra E2E' });
    await expect(segundo).toContainText('EfectivoBs 2,00');
    await expect(segundo).toContainText('QRBs 0,00');
  });

  await test.step('filtros de operador, estación, medio, signo y fechas', async () => {
    const operador = informe.getByLabel('Operador', { exact: true });
    const caja = informe.getByLabel('Caja física');
    const signo = informe.getByLabel('Signo');
    const medio = informe.getByLabel('Medio');
    await operador.selectOption({ label: 'Administrador E2E' });
    await consultar.click();
    await expect(informe.getByText('No hay cierres para estos filtros.')).toBeVisible();
    await operador.selectOption({ label: 'Cajero E2E' });
    await caja.selectOption({ label: estacion });
    await signo.selectOption('faltante');
    await medio.selectOption('efectivo');
    await consultar.click();
    await expect(filas.first()).toContainText('Neto−Bs 3,00');
    await expect(filas.first().getByRole('heading', { name: 'QR', exact: true })).toHaveCount(0);

    await medio.selectOption('qr');
    await consultar.click();
    await expect(informe.getByText('No hay cierres para estos filtros.')).toBeVisible();
    await signo.selectOption('todos');
    await consultar.click();
    await expect(filas.first()).toContainText('Neto—');
    await expect(filas.first()).toContainText('Sin declarar1');
    await caja.selectOption({ label: 'Barra E2E' });
    await consultar.click();
    await expect(filas.first()).toContainText('NetoBs 0,00');
    await restablecer.click();
    await expect(filas.first()).toContainText('Neto−Bs 1,00');

    await fechas.hasta.fill(ayer);
    await fechas.desde.fill(ayer);
    await consultar.click();
    await expect(filas.first()).toContainText('Solo cierres históricos en esta consulta.');
    await expect(filas.first()).toContainText('Ver cierres de Cajero E2E (1)');
  });

  await test.step('error de red, reintento y descarte de una respuesta anterior', async () => {
    const ruta = '**/admin/arqueos';
    const cortar = route => esConsultaDiferencias(route.request()) ? route.abort('internetdisconnected') : route.continue();
    await paginaAdmin.route(ruta, cortar);
    await restablecer.click();
    await expect(informe.getByRole('alert')).toHaveText('No se pudieron consultar las diferencias de caja.');
    await expect(filas).toHaveCount(0);
    await paginaAdmin.unroute(ruta, cortar);
    await informe.getByRole('button', { name: 'Reintentar consulta' }).click();
    await expect(filas).toHaveCount(1);
    await expect(filas.first()).toContainText('Ver cierres de Cajero E2E (3)');

    const entregar = Promise.withResolvers();
    const retrasar = async route => {
      if (esConsultaDiferencias(route.request())) await entregar.promise;
      await route.continue();
    };
    await paginaAdmin.route(ruta, retrasar);
    try {
      await Promise.all([
        paginaAdmin.waitForRequest(esConsultaDiferencias, { timeout: 10_000 }),
        consultar.click(),
      ]);
      await expect(informe.getByText('Consultando diferencias…')).toBeVisible();
      await informe.getByLabel('Signo').selectOption('sobrante');
      const llegada = paginaAdmin.waitForResponse(respuesta => esConsultaDiferencias(respuesta.request()));
      entregar.resolve();
      expect(await (await llegada).finished()).toBeNull();
      await expect(informe.getByText('Consulta para aplicar los filtros.')).toBeVisible();
      await expect(filas).toHaveCount(0);
    } finally {
      entregar.resolve();
      await paginaAdmin.unroute(ruta, retrasar);
    }
    await consultar.click();
    await expect(filas.first()).toContainText('NetoBs 2,00');
    await expect(filas).toHaveCount(1);
    await expect(filas.first()).toContainText('Ver cierres de Cajero E2E (1)');
  });

  await test.step('cambio de sesión, negocio con los mismos IDs y prohibición al cajero', async () => {
    await paginaAdmin.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).click();
    await paginaAdmin.getByRole('button', { name: 'Cerrar Sesión', exact: true }).click();
    await expect(paginaAdmin.getByRole('heading', { name: 'Acceso Administrativo' })).toBeVisible();
    await expect(informe).toHaveCount(0);
    await iniciarAdmin(paginaAdmin, 'propietario');
    await expect(informe.getByRole('button', { name: 'Ver diferencias' })).toBeVisible();
    await expect(filas).toHaveCount(0);

    const urlOtro = new URL(baseURL);
    urlOtro.hostname = `${escenarios.diferenciasOtro}.localhost`;
    await iniciarAdmin(paginaAdmin, 'admin', new URL('/admin/arqueos', urlOtro).href);
    await informe.getByRole('button', { name: 'Ver diferencias' }).click();
    await expect(filas.first()).toContainText('NetoBs 9,00');
    await expect(filas.first()).toContainText('Ver cierres de Cajero E2E (1)');

    await iniciarCajero(page, playwright, baseURL);
    const cuerpo = await page.evaluate(async ({ headers, body }) => {
      const denegada = await fetch('/admin/arqueos', { method: 'POST', headers, body });
      return denegada.text();
    }, {
      headers: {
        'next-action': accion.headers()['next-action'],
        'content-type': accion.headers()['content-type'],
        accept: 'text/x-component',
      },
      body: accion.postData(),
    });
    expect(cuerpo).toMatch(/"data":null.*"status":403/);
    expect(cuerpo).not.toMatch(/diferenciaEfectivo|efectivoEsperado|efectivo_esperado/);
    await page.goto('/admin/arqueos');
    await expect(page.getByRole('heading', { name: 'Acceso Administrativo' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Diferencias por operador' })).toHaveCount(0);
  });
});
