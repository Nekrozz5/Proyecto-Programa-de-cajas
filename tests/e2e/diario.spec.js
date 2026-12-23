const {
  test, expect, productos, iniciarAdmin, conBaseComercial, prepararEnBaseComercial,
} = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { cerrarPoolsPostgres } = require('../../database/postgres');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { obtenerTenantPorSlug } = require('../../server/tenancy/tenant-registry');
const { configurarTransporterPrueba } = require('../../server/lib/mailer');
const { procesarDiario, iniciarProcesadorReporteDiario } = require('../../server/lib/procesador-reporte-diario');

const fechaReporte = '2026-01-01';
const horaEnvio = Date.parse('2026-01-02T07:00:00-04:00');
const rutaConfiguracion = '/admin/configuracion';

test.use({ escenario: 'BR' });

test.afterEach(async () => {
  await cerrarPoolsPostgres();
});

async function ventaHistorica(cliente, { titular, turno, producto, efectivo, qr }) {
  const total = efectivo + qr;
  const { rows: [venta] } = await cliente.query(`
    INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, monto, metodo_pago,
      fecha_hora, monto_efectivo, monto_qr, estado)
    VALUES ($1, $2, 'ingreso', 'venta', $3, $4, '2026-01-01 16:00:00Z', $5, $6, 'completado')
    RETURNING id
  `, [turno, titular, total, efectivo ? 'mixto' : 'qr', efectivo, qr]);
  await cliente.query(`
    INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
    VALUES ($1, $2, 1, $3, 0, $3)
  `, [venta.id, producto, total]);
  await cliente.query(`
    INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
    SELECT $1, p.metodo, p.monto FROM (VALUES ('efectivo', $2::numeric), ('qr', $3::numeric)) p(metodo, monto)
    WHERE p.monto > 0
  `, [venta.id, efectivo, qr]);
}

test('BR · recibe el diario con el panel cerrado y comprueba su entrega al volver', async ({
  paginaAdmin, poolComercial, consultar,
}) => {
  const [propietario] = await consultar("SELECT id, tenant_id FROM usuarios WHERE rol = 'propietario'");
  const [producto] = await consultar('SELECT id FROM productos WHERE nombre = $1', [productos.mixto.nombre]);
  const direccionUno = 'primero@example.test';
  const direccionDos = 'segundo@example.test';
  const datosVenta = await prepararEnBaseComercial(poolComercial, async cliente => {
    const { rows: [turno] } = await cliente.query(`
      INSERT INTO cajas (usuario_id, monto_inicial, estado, fecha_apertura, fecha_cierre)
      VALUES ($1, 0, 'cerrada', '2026-01-01 12:00:00Z', '2026-01-02 05:00:00Z') RETURNING id
    `, [propietario.id]);
    const datos = { titular: propietario.id, turno: turno.id, producto: producto.id };
    await ventaHistorica(cliente, { ...datos, efectivo: 12, qr: 18 });
    await cliente.query(`
      INSERT INTO notificacion_destinatarios (nombre, email, activo, verificado)
      VALUES ('Primer buzón', $1, 1, 1), ('Segundo buzón', $2, 1, 1),
             ('Sin verificar', 'pendiente@example.test', 1, 0)
    `, [direccionUno, direccionDos]);
    return datos;
  });

  const admin = paginaAdmin;
  await iniciarAdmin(admin, 'propietario', rutaConfiguracion);
  await admin.setViewportSize({ width: 360, height: 780 });
  await admin.getByRole('tab', { name: 'Servidor SMTP y Notificaciones' }).click();
  const panel = admin.getByRole('region', { name: 'Reporte diario por correo' });
  const fecha = panel.getByLabel('Fecha del día cerrado');
  const hora = panel.getByLabel('Hora local de envío');
  const activar = panel.getByRole('checkbox', { name: 'Activar reporte diario automático' });
  const consultarResumen = panel.getByRole('button', { name: 'Consultar resumen', exact: true });
  const guardar = panel.getByRole('button', { name: 'Guardar programación', exact: true });
  await expect(panel.getByText('Todavía no se ha generado un reporte para este día.')).toBeVisible();
  await expect(activar).not.toBeChecked();
  await expect(hora).toHaveValue('07:00');
  await fecha.fill('2025-12-31');
  await consultarResumen.click();
  await expect(panel.getByText(/Día sin actividad comercial/)).toBeVisible();
  await expect(panel.getByRole('list', { name: 'Envíos por destinatario' })).toHaveCount(0);

  await fecha.fill('2099-12-31');
  await consultarResumen.click();
  await expect(panel.getByRole('alert')).toHaveText('El día local aún no ha terminado.');
  await expect(panel.getByRole('table')).toHaveCount(0);
  expect(await consultar('SELECT version FROM reportes_diarios')).toEqual([]);

  await fecha.fill(fechaReporte);
  const ruta = '**/admin/configuracion*';
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  const cortarConsulta = async peticion => {
    if (peticion.request().method() !== 'POST' || !peticion.request().postData()?.includes(fechaReporte)) {
      return peticion.continue();
    }
    await espera;
    return peticion.abort();
  };
  await admin.route(ruta, cortarConsulta);
  try {
    await consultarResumen.focus();
    await admin.keyboard.press('Shift+Tab');
    await expect(fecha).toBeFocused();
    await admin.keyboard.press('Tab');
    await expect(consultarResumen).toBeFocused();
    await admin.keyboard.press('Enter');
    await expect(panel.getByRole('status')).toHaveText('Cargando reporte diario…');
    await expect(panel.getByRole('table')).toHaveCount(0);
  } finally {
    liberar();
  }
  await expect(panel.getByRole('alert')).toHaveText('No se pudo consultar el reporte diario.');
  await admin.unroute(ruta, cortarConsulta);
  await panel.getByRole('button', { name: 'Reintentar consulta' }).press('Enter');
  await expect(panel.getByRole('heading', { name: `Vista previa del ${fechaReporte}` })).toBeVisible();
  await expect(panel.getByText('Todas las cajas y canales · America/La_Paz')).toBeVisible();
  await expect(panel.getByText(/Destinatarios activos y verificados: 2/)).toBeVisible();
  const previa = panel.getByRole('region', { name: 'Importes de la vista previa' });
  const filaImportes = (region, name) => region.getByRole('row').filter({
    has: admin.getByRole('rowheader', { name, exact: true }),
  });
  const total = filaImportes(previa, 'Total');
  await expect(total.getByRole('cell')).toHaveText(['Bs 30,00', 'Bs 0,00', 'Bs 30,00']);
  await expect(filaImportes(previa, 'Efectivo')).toContainText('Bs 12,00');
  await expect(filaImportes(previa, 'QR')).toContainText('Bs 18,00');
  await expect(panel.getByText('Tickets: 1 · Turnos con actividad: 1')).toBeVisible();
  expect(await panel.evaluate(elemento => elemento.scrollWidth <= elemento.clientWidth)).toBe(true);

  await activar.press('Space');
  await expect(activar).toBeChecked();
  await guardar.press('Enter');
  await expect(panel.getByRole('status')).toHaveText('Programación guardada.');
  expect(await consultar('SELECT activo, hora FROM programacion_diario')).toEqual([{ activo: true, hora: '07:00' }]);
  expect(await consultar('SELECT version FROM reportes_diarios')).toEqual([]);
  await admin.goto('about:blank');

  // El programador abre su propia conexión y verifica la base registrada del negocio.
  const tenant = await obtenerTenantPorSlug(escenarios.BR);
  const tenantId = propietario.tenant_id;
  expect(tenant.tenant_id).toBe(tenantId);
  const ciclo = (segundos, { automatico = false, comprobar = false, fecha: dia } = {}) => (
    conBaseComercial('BR', async pool => {
      const mensajes = [];
      const buzon = [];
      configurarTransporterPrueba({ async sendMail({ to, messageId, text, subject }) {
        mensajes.push({ to, messageId, text, subject });
        if (automatico && to === direccionDos) return { rejected: [to] };
        buzon.push({ to, messageId, text, subject });
        return { accepted: [to] };
      } });
      try {
        let instante = horaEnvio + segundos * 1000;
        const reloj = () => new Date(instante);
        if (automatico) {
          let siguiente;
          iniciarProcesadorReporteDiario({
            modo: 'interno', reloj, listar: async () => [tenant],
            programar(fn, ms) {
              siguiente = { fn, ms };
              return { unref() {} };
            },
          });
          expect(siguiente.ms).toBe(0);
          await siguiente.fn();
          expect(mensajes).toEqual([]);
          expect(await consultar('SELECT version FROM reportes_diarios')).toEqual([]);
          expect(siguiente.ms).toBe(60_000);
          instante += siguiente.ms;
          await siguiente.fn();
          expect(siguiente.ms).toBe(300_000);
          return { mensajes, buzon };
        }
        const resultado = await ejecutarConContextoTenant({ tenantId, tenant, pool },
          () => procesarDiario({ reloj, comprobar, fecha: dia }));
        return { resultado, mensajes };
      } finally {
        configurarTransporterPrueba();
      }
    }, { soloLectura: false })
  );
  expect((await ciclo(-1)).resultado.resultado).toBe('temprano');
  const comprobacion = await ciclo(0, { comprobar: true });
  expect(comprobacion.resultado).toMatchObject({ vencido: true, version: 0, envios: [] });
  expect(comprobacion.mensajes).toEqual([]);
  const inicial = await ciclo(-60, { automatico: true });
  expect(inicial.mensajes.map(mensaje => mensaje.to)).toEqual([direccionUno, direccionDos]);
  expect(inicial.buzon).toEqual([inicial.mensajes[0]]);
  expect(inicial.buzon[0].subject).toContain(fechaReporte);
  expect(inicial.mensajes.every(mensaje => mensaje.text.includes('Total: 30,00 / 0,00 / 30,00'))).toBe(true);
  await admin.goto(rutaConfiguracion);
  await admin.getByRole('tab', { name: 'Servidor SMTP y Notificaciones' }).click();
  await expect(hora).toHaveValue('07:00');
  await fecha.fill(fechaReporte);
  await consultarResumen.click();
  await expect(panel.getByRole('heading', { name: `Vista previa del ${fechaReporte}` })).toBeVisible();
  await expect(panel.getByText(/^Versión 1 · Generada/)).toBeVisible();
  await expect(total.getByRole('cell')).toHaveText(['Bs 30,00', 'Bs 0,00', 'Bs 30,00']);
  const envios = panel.getByRole('list', { name: 'Envíos por destinatario' });
  const primerBuzon = envios.getByRole('listitem').filter({ hasText: 'Primer buzón' });
  const segundoBuzon = envios.getByRole('listitem').filter({ hasText: 'Segundo buzón' });
  await expect(primerBuzon).toContainText('Aceptado por SMTP · Intentos: 1');
  await expect(segundoBuzon).toContainText('Fallo seguro · reintento pendiente · Intentos: 1');
  await expect(segundoBuzon).toContainText('Reintento a partir de:');

  expect((await ciclo(29)).mensajes).toEqual([]);
  expect((await ciclo(30)).mensajes).toEqual([inicial.mensajes[1]]);
  await consultarResumen.click();
  await expect(segundoBuzon).toContainText('Aceptado por SMTP · Intentos: 2');
  await expect(primerBuzon).toContainText('Aceptado por SMTP · Intentos: 1');

  await prepararEnBaseComercial(poolComercial, cliente => ventaHistorica(cliente, { ...datosVenta, efectivo: 0, qr: 5 }));
  await consultarResumen.click();
  await expect(panel.getByText(/La vista previa difiere del resumen generado/)).toBeVisible();
  await expect(total.getByRole('cell')).toHaveText(['Bs 35,00', 'Bs 0,00', 'Bs 35,00']);
  await panel.getByText('Ver resumen generado', { exact: true }).press('Enter');
  const generado = panel.getByRole('region', { name: 'Importes del resumen generado' });
  await expect(filaImportes(generado, 'Total')).toContainText('Bs 30,00');
  const correccion = await ciclo(60, { fecha: fechaReporte });
  expect(correccion.mensajes).toHaveLength(2);
  expect(correccion.mensajes.every(mensaje => mensaje.subject.startsWith('Corrección v2'))).toBe(true);
  await consultarResumen.click();
  await expect(panel.getByText(/^Corrección v2 · Generada/)).toBeVisible();
  await expect(envios.getByRole('listitem')).toHaveCount(4);
  await expect(panel.getByText(/La vista previa difiere/)).toHaveCount(0);

  await activar.press('Space');
  await hora.fill('00:01');
  await guardar.press('Enter');
  await expect(panel.getByRole('status')).toHaveText('Programación guardada.');
  await expect(hora).toHaveValue('00:01');
  expect(await consultar('SELECT activo, hora FROM programacion_diario')).toEqual([{ activo: false, hora: '00:01' }]);
  expect((await ciclo(120)).resultado.resultado).toBe('inactivo');
});
