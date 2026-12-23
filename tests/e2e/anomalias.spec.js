const { test, expect, iniciarAdmin, conBaseComercial, prepararEnBaseComercial } = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { cerrarPoolsPostgres } = require('../../database/postgres');
const { obtenerTenantPorSlug } = require('../../server/tenancy/tenant-registry');
const { procesarAnomaliasPendientes } = require('../../server/lib/procesador-anomalias');
const { recalcularAnomalias } = require('../../server/repositories/anomalias.repo');
const { contarAvisos, resolverAvisoAnomalia } = require('../../server/repositories/avisos.repo');

const desde = '2025-06-02T10:00:00.000Z';
const hasta = '2025-06-02T11:00:00.000Z';
const durante = '2025-06-02T10:05:00.000Z';
const anterior = '2025-06-02T09:55:00.000Z';
const reglas = { anulacionesMinimas: 3, ventasMinimasDescuento: 4, descuentoMinimoPuntosBase: 2000 };

async function escenarioEnServidor(escenario, tarea) {
  return conBaseComercial(escenario, pool => prepararEnBaseComercial(pool, async cliente => {
    const { rows } = await cliente.query('SELECT id, rol, tenant_id AS "tenantId" FROM usuarios WHERE activo = 1');
    const { admin, propietario, user: cajero } = Object.fromEntries(rows.map(usuario => [usuario.rol, usuario]));
    const tenantId = admin.tenantId;
    const tenant = { tenant_id: tenantId, slug: escenarios[escenario] };
    return ejecutarConContextoTenant({ tenantId, tenant, pool, client: cliente }, () =>
      tarea({ cliente, admin, propietario, cajero }));
  }));
}

async function venta(cliente, { cajaId, vendedor, descuento = '0', fecha = durante, anuladaPor, fechaAnulacion = durante }) {
  const { rows: [{ id }] } = await cliente.query(`
    INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, subtotal_bruto, descuento_total,
        monto, metodo_pago, fecha_hora, estado)
    VALUES ($1, $2, 'ingreso', 'venta', 10, $3, 10 - $3::numeric, 'efectivo', $4, 'completado')
    RETURNING id`, [cajaId, vendedor, descuento, fecha]);
  if (anuladaPor) {
    await cliente.query(`UPDATE movimientos SET estado = 'anulado', fecha_anulacion = $1, anulado_por = $2,
      motivo_anulacion = 'Anulación sintética de aceptación' WHERE id = $3`, [fechaAnulacion, anuladaPor, id]);
  }
  return id;
}

async function prepararMuestra(escenario) {
  return escenarioEnServidor(escenario, async ({ cliente, admin, propietario, cajero }) => {
    const { rows: [{ id: cajaId }] } = await cliente.query(
      'INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, NULL, 0) RETURNING id', [cajero.id]
    );
    const crear = datos => venta(cliente, { cajaId, vendedor: cajero.id, ...datos });
    const primera = await crear({ descuento: '1.99', anuladaPor: propietario.id });
    const supervisada = await crear({ descuento: '2.00' });
    await crear({ descuento: '2.01', anuladaPor: propietario.id });
    const { rows: [{ id: dispositivo }] } = await cliente.query(`
      INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
      VALUES ($1, 'Terminal sintética', 'sintetica', 'activo', $2) RETURNING id`, [admin.tenantId, admin.id]);
    await cliente.query(`
      INSERT INTO autorizaciones_descuento (id, tenant_id, operador_id, aprobador_id, version_pin,
        caja_id, reapertura, dispositivo_id, clave_venta, huella_solicitud, huella_catalogo, bruto_centavos,
        descuento_centavos, motivo, emitida_en, expira_en, consumida_en, movimiento_id)
      VALUES ('17200f95-8cf6-470a-83f8-ccf9077fabaa', $1, $2, $3, '21ebd590-aeb1-433a-9154-7479eb278043',
        $4, 0, $5, '0132d790-b91b-4f07-a600-ed64d57f3e96', 'sintetica1', 'sintetica2', 1000, 200,
        'Aprobación sintética', $6::timestamptz - interval '10 seconds', $6::timestamptz + interval '10 seconds', $6, $7)`,
    [admin.tenantId, cajero.id, propietario.id, cajaId, dispositivo, durante, supervisada]);
    return { cajaId, primera, supervisada, vendedor: cajero.id, aprobador: propietario.id, revisor: admin.id };
  });
}

async function agregarVentas(escenario, muestra, incluirComparable = false) {
  return escenarioEnServidor(escenario, async ({ cliente }) => {
    const datos = { cajaId: muestra.cajaId, vendedor: muestra.vendedor };
    await venta(cliente, { ...datos, fecha: anterior, anuladaPor: muestra.aprobador });
    if (incluirComparable) await venta(cliente, datos);
  });
}

async function recalcular(escenario) {
  return escenarioEnServidor(escenario, async ({ admin }) => {
    const { vista } = await contarAvisos(admin);
    return recalcularAnomalias(admin, { vista, desde }, reglas);
  });
}

function indicador(page) {
  return page.getByRole('button', { name: /^Avisos(?: · \d+ pendientes?)?$/ });
}

function bandeja(page) {
  return page.getByRole('dialog', { name: 'Centro de notificaciones' });
}

function detalle(centro) {
  return centro.getByRole('region', { name: 'Detalle del aviso' });
}

const anulacion = /Ver detalle de Frecuencia de anulaciones/;
const descuento = /Ver detalle de Descuentos sobre el umbral/;

test.describe('Activación de las reglas horarias', () => {
  test.use({ escenario: 'anomaliasAutomaticas' });

  test('el servidor emite con el panel cerrado y conserva el motivo y el historial', async ({
    paginaAdmin, page, consultar, escenario
  }) => {
    await paginaAdmin.setViewportSize({ width: 360, height: 740 });
    await iniciarAdmin(paginaAdmin);
    await indicador(paginaAdmin).press('Enter');
    const panel = bandeja(paginaAdmin);
    await expect(panel.getByText('No hay avisos para estos filtros.')).toBeVisible();
    await panel.getByRole('button', { name: 'Reglas de avisos horarios' }).press('Enter');
    const ajustes = panel.getByRole('region', { name: 'Reglas de avisos horarios' });
    const anular = ajustes.getByLabel('Avisar por anulaciones');
    const descontar = ajustes.getByLabel('Avisar por descuentos');
    await expect(anular).not.toBeChecked();
    await expect(descontar).not.toBeChecked();
    await expect(ajustes.getByLabel('Anulaciones mínimas por hora')).toHaveValue('3');
    await expect(ajustes.getByLabel('Descuento mínimo (%)')).toHaveValue('20');
    await expect(ajustes.getByLabel('Ventas comparables mínimas')).toHaveValue('4');
    await anular.press('Space');
    await descontar.press('Space');
    await expect.poll(() => panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const guardar = ajustes.getByRole('button', { name: 'Guardar reglas' });
    const corteRed = route => route.request().headers()['next-action'] ? route.abort() : route.continue();
    await paginaAdmin.route('**/admin/arqueos', corteRed);
    await guardar.press('Enter');
    await expect(ajustes.getByRole('alert')).toContainText('reintentar');
    await expect(anular).toBeChecked();
    await expect(descontar).toBeChecked();
    await paginaAdmin.unroute('**/admin/arqueos', corteRed);
    const antesDeGuardar = Date.now();
    await guardar.press('Enter');
    await expect(ajustes.getByText('Reglas guardadas.')).toBeVisible();
    await paginaAdmin.close();

    // La acción usa la hora del servidor. Congelar el ciclo en el límite que
    // acaba de cerrar permite repetir el recorrido incluso al cruzar de hora.
    const [{ inicios }] = await consultar(`
      SELECT despues->'inicios' AS inicios FROM eventos_auditoria
      WHERE entidad = 'reglas_anomalias' ORDER BY id DESC LIMIT 1`);
    expect(inicios.anulacion).toBe(inicios.descuento);
    const cierre = Date.parse(inicios.anulacion) + 3_600_000;
    expect(cierre).toBeGreaterThanOrEqual(Math.floor(antesDeGuardar / 3_600_000) * 3_600_000);
    expect(cierre).toBeLessThanOrEqual(Date.now());
    const fecha = new Date(cierre - 60_000).toISOString();
    const muestra = await escenarioEnServidor(escenario, async ({ cliente, admin, cajero }) => {
      const { rows: [{ id: cajaId }] } = await cliente.query(
        'INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, NULL, 0) RETURNING id', [cajero.id]
      );
      const datos = { cajaId, vendedor: cajero.id, fecha, fechaAnulacion: fecha, anuladaPor: admin.id };
      const primera = await venta(cliente, datos);
      await venta(cliente, datos);
      await venta(cliente, datos);
      const rebaja = await venta(cliente, { cajaId, vendedor: cajero.id, fecha, descuento: '2.00' });
      return { primera, rebaja, tenantId: admin.tenantId, revisor: admin.id };
    });
    expect(await consultar('SELECT id FROM avisos')).toEqual([]);
    try {
      const tenant = await obtenerTenantPorSlug(escenarios[escenario]);
      expect(tenant.tenant_id).toBe(muestra.tenantId);
      const ejecutar = () => procesarAnomaliasPendientes({ reloj: () => new Date(cierre), listar: async () => [tenant] });
      expect(await ejecutar()).toEqual({ horas: 1, creados: 2, fallidos: 0 });
      expect(await ejecutar()).toEqual({ horas: 0, creados: 0, fallidos: 0 });
    } finally {
      await cerrarPoolsPostgres();
    }
    expect(await consultar('SELECT origen FROM avisos ORDER BY id')).toEqual([{ origen: 'anulacion' }, { origen: 'descuento' }]);

    await page.setViewportSize({ width: 360, height: 740 });
    await iniciarAdmin(page);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 2 pendientes');
    await indicador(page).press('Enter');
    const centro = bandeja(page);
    const evidencia = detalle(centro);
    await centro.getByRole('button', { name: descuento }).press('Enter');
    await expect(evidencia).toContainText('Aviso generado automáticamente');
    await expect(evidencia).toContainText('4 ventas comparables en la muestra');
    await evidencia.getByText('Operaciones observadas (1)').press('Enter');
    await expect(evidencia.getByRole('listitem')).toContainText(`Venta #${muestra.rebaja} ·`);
    await centro.getByRole('button', { name: anulacion }).press('Enter');
    await expect(evidencia).toContainText('Aviso generado automáticamente');
    await expect(evidencia.locator(`time[datetime="${inicios.anulacion}"]`)).toBeVisible();
    await evidencia.getByText('Operaciones observadas (3)').press('Enter');
    await expect(evidencia.getByRole('listitem')).toHaveCount(3);
    await evidencia.getByLabel('Motivo de revisión').fill('Verificado contra el turno');
    await evidencia.getByRole('button', { name: 'Resolver aviso' }).press('Enter');
    await expect(centro.getByRole('status')).toHaveText('1 pendiente · 1 activo');
    await centro.getByLabel('Estado', { exact: true }).selectOption('resueltos');
    await centro.getByRole('button', { name: anulacion }).press('Enter');
    await expect(evidencia).toContainText('Verificado contra el turno');
    await expect(evidencia).toContainText(`Revisado porUsuario #${muestra.revisor}`);
    await expect(evidencia).toContainText('3 anulaciones');
    await expect(evidencia.getByRole('button', { name: 'Resolver aviso' })).toHaveCount(0);
    await evidencia.getByRole('link', { name: 'Consultar historial en Arqueos' }).press('Enter');
    await expect(page.getByRole('list', { name: 'Acciones confirmadas' })).toContainText(`Movimiento #${muestra.primera}`);
  });
});

test.describe('Señales horarias de dos negocios', () => {
  test.use({ escenario: 'BO' });

  test('BO · base, límite 2/3/4, descuento y detalle autorizado en pantalla estrecha', async ({ page, baseURL }) => {
    const a = await prepararMuestra('BO');
    const b = await prepararMuestra('BP');
    expect(b.primera).toBe(a.primera);
    const dos = await recalcular('BO');
    expect(dos.indicadores.anulacion.valorObservado).toBe(2);
    expect(dos.indicadores.descuento).toMatchObject({ valorObservado: 2, base: { muestra: 3 }, cumple: false });
    expect(dos.avisos).toEqual([]);
    await page.setViewportSize({ width: 320, height: 700 });
    await iniciarAdmin(page);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 0 pendientes');
    await page.getByRole('button', { name: 'Abrir menú de navegación', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(indicador(page)).toBeFocused();
    await page.keyboard.press('Enter');
    const centro = bandeja(page);
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();

    await agregarVentas('BO', a, true);
    const tres = await recalcular('BO');
    expect(tres.indicadores.anulacion).toMatchObject({ valorObservado: 3, base: { muestra: 5 }, cumple: true });
    expect(tres.avisos.map(({ origen, creado }) => [origen, creado])).toEqual([['anulacion', true], ['descuento', true]]);
    await agregarVentas('BO', a);
    const cuatro = await recalcular('BO');
    expect(cuatro.indicadores.anulacion).toMatchObject({ valorObservado: 4, base: { muestra: 6 } });
    expect(cuatro.avisos).toEqual(tres.avisos.map(aviso => ({ ...aviso, creado: false })));
    await centro.getByRole('button', { name: 'Actualizar avisos' }).press('Enter');
    await expect(centro.getByRole('status')).toHaveText('2 pendientes · 2 activos');
    await centro.getByRole('button', { name: anulacion }).press('Enter');
    const evidencia = detalle(centro);
    await expect(evidencia.locator(`time[datetime="${desde}"]`)).toBeVisible();
    await expect(evidencia.locator(`time[datetime="${hasta}"]`)).toBeVisible();
    await expect(evidencia).toContainText('3 anulaciones (60');
    await expect(evidencia).toContainText('Al menos 3 anulaciones');
    await expect(evidencia).toContainText('5 ventas en la muestra');
    await expect(evidencia).toContainText('Anuladas con emisión fuera del periodo · 1');
    await evidencia.getByText('Operaciones observadas (3)', { exact: true }).press('Enter');
    const primera = evidencia.getByRole('listitem').filter({ hasText: `Venta #${a.primera} ·` });
    await expect(primera).toContainText(`VendedorUsuario #${a.vendedor}`);
    await expect(primera).toContainText(`EjecutorUsuario #${a.aprobador}`);
    await expect(primera).toContainText('AprobadorSin registro separado');
    await expect.poll(() => centro.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    await evidencia.getByRole('link', { name: 'Consultar historial en Arqueos' }).press('Enter');
    await expect(centro).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Historial de acciones' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Ocultar historial unificado' })).toBeFocused();
    await expect(page.getByRole('list', { name: 'Acciones confirmadas' })).toContainText(`Movimiento #${a.primera}`);
    await page.getByRole('button', { name: 'Ocultar historial unificado' }).press('Enter');
    await expect(page.getByRole('heading', { name: 'Historial de acciones' })).toHaveCount(0);

    await indicador(page).press('Enter');
    await centro.getByRole('button', { name: descuento }).press('Enter');
    await expect(evidencia).toContainText('2 ventas con descuento');
    await expect(evidencia).toContainText('4 ventas comparables en la muestra');
    await expect(evidencia).toContainText(/Descuento ≥ 20\s?%/);
    await evidencia.getByText('Operaciones observadas (2)', { exact: true }).press('Enter');
    const autorizada = evidencia.getByRole('listitem').filter({ hasText: `Venta #${a.supervisada} ·` });
    await expect(autorizada).toContainText(`VendedorUsuario #${a.vendedor}`);
    await expect(autorizada).toContainText(`EjecutorUsuario #${a.vendedor}`);
    await expect(autorizada).toContainText(`AprobadorUsuario #${a.aprobador}`);
    await expect(autorizada).toContainText('Bs 2,00 de Bs 10,00');
    await expect(evidencia.getByRole('listitem').filter({ hasText: `Venta #${a.primera} ·` })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(centro).toBeHidden();
    await expect(indicador(page)).toBeFocused();

    await agregarVentas('BP', b);
    const otro = await recalcular('BP');
    expect(otro.avisos).toEqual([tres.avisos[0]]);
    const url = new URL('/admin/arqueos', baseURL);
    url.hostname = `${escenarios.BP}.localhost`;
    await iniciarAdmin(page, 'admin', url.href);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 1 pendiente');
    await indicador(page).click();
    await expect(centro.getByRole('region', { name: 'Detalle del aviso' })).toHaveCount(0);
    await expect(centro.getByRole('button', { name: descuento })).toHaveCount(0);
    await centro.getByRole('button', { name: anulacion }).press('Enter');
    await expect(evidencia).toContainText('4 ventas en la muestra');
    await expect(evidencia).not.toContainText('5 ventas en la muestra');
  });
});

test.describe('Revisión de una señal horaria', () => {
  test.use({ escenario: 'BQ' });

  test('BQ · carga, fallo y reintento, rechazo de motivo y revisión conservada', async ({ page, consultar }) => {
    const muestra = await prepararMuestra('BQ');
    await agregarVentas('BQ', muestra);
    const calculo = await recalcular('BQ');
    const leerEstado = () => consultar(`SELECT resuelto_en,
      (SELECT count(*)::int FROM eventos_auditoria WHERE evento = 'anomalia_resuelta') AS revisiones
      FROM avisos WHERE id = $1`, [calculo.avisos[0].id]);
    await iniciarAdmin(page);
    await expect(indicador(page)).toHaveAccessibleName('Avisos · 1 pendiente');
    const retenida = Promise.withResolvers();
    const interrumpir = async route => {
      if (!route.request().headers()['next-action']) return route.continue();
      await retenida.promise;
      await route.abort();
    };
    await page.route('**/admin/arqueos', interrumpir);
    const centro = bandeja(page);
    try {
      await indicador(page).press('Enter');
      await expect(centro.getByRole('status')).toHaveText('Cargando avisos…');
    } finally {
      retenida.resolve();
    }
    await expect(centro.getByRole('alert')).toHaveText('No se pudieron cargar o actualizar los avisos.');
    await page.unroute('**/admin/arqueos', interrumpir);
    await centro.getByRole('button', { name: 'Reintentar', exact: true }).press('Enter');
    await centro.getByRole('button', { name: anulacion }).press('Enter');
    const evidencia = detalle(centro);
    const motivo = evidencia.getByRole('textbox', { name: 'Motivo de revisión' });
    const resolver = evidencia.getByRole('button', { name: 'Resolver aviso' });
    await motivo.fill('ab');
    await resolver.press('Enter');
    await expect(evidencia.getByRole('alert')).toHaveText('El motivo de revisión debe tener de 3 a 500 caracteres en una sola línea.');
    expect(await leerEstado()).toEqual([{ resuelto_en: null, revisiones: 0 }]);
    await motivo.fill('Cuadre sintético revisado');

    const abortarGuardado = route => route.request().headers()['next-action'] ? route.abort() : route.continue();
    await page.route('**/admin/arqueos', abortarGuardado);
    await resolver.press('Enter');
    await expect(evidencia.getByRole('alert')).toContainText('Vuelve a pulsar Resolver aviso para reintentar.');
    await expect(motivo).toHaveValue('Cuadre sintético revisado');
    await page.unroute('**/admin/arqueos', abortarGuardado);
    await resolver.press('Enter');
    await expect(centro.getByText('Aviso resuelto. Puedes consultar la revisión en Resueltos.')).toBeVisible();
    await expect(centro.getByRole('status')).toHaveText('0 pendientes · 0 activos');
    await expect(centro.getByText('No hay avisos para estos filtros.')).toBeVisible();
    expect(await leerEstado()).toEqual([{ resuelto_en: expect.any(Date), revisiones: 1 }]);
    expect((await recalcular('BQ')).avisos).toEqual(calculo.avisos.map(aviso => ({ ...aviso, creado: false })));
    await centro.getByLabel('Estado', { exact: true }).selectOption('resueltos');
    await centro.getByRole('button', { name: anulacion }).press('Enter');
    await expect(evidencia).toContainText('3 anulaciones');
    await expect(evidencia).toContainText(`Revisado porUsuario #${muestra.revisor}`);
    await expect(evidencia).toContainText('Cuadre sintético revisado');
    await expect(resolver).toHaveCount(0);

    await escenarioEnServidor('BQ', ({ cliente }) => venta(cliente, { cajaId: muestra.cajaId, vendedor: muestra.vendedor }));
    const nuevoCalculo = await recalcular('BQ');
    const seleccion = nuevoCalculo.avisos.find(aviso => aviso.origen === 'descuento');
    await centro.getByLabel('Estado', { exact: true }).selectOption('activos');
    await centro.getByRole('button', { name: descuento }).press('Enter');
    await expect(motivo).toBeVisible();
    await escenarioEnServidor('BQ', async ({ propietario }) => {
      const { vista } = await contarAvisos(propietario);
      await resolverAvisoAnomalia(propietario, { vista, id: seleccion.id, motivo: 'Revisión previa del propietario' });
    });
    await motivo.fill('Revisión posterior');
    await resolver.press('Enter');
    await expect(centro.getByText('El aviso ya estaba resuelto. La revisión registrada está disponible en Resueltos.')).toBeVisible();
    await expect(centro.getByRole('status')).toHaveText('0 pendientes · 0 activos');
    await centro.getByLabel('Estado', { exact: true }).selectOption('resueltos');
    await centro.getByRole('button', { name: descuento }).press('Enter');
    await expect(evidencia).toContainText('Revisión previa del propietario');
    await expect(evidencia).not.toContainText('Revisión posterior');
  });
});
