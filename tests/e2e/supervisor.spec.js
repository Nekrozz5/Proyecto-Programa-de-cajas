const { randomInt } = require('node:crypto');
const { contextoOperativo } = require('../postgres-fixture');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { configurarPinSupervisor, revocarPinSupervisor } = require('../../server/repositories/supervisor.repo');
const {
  test, expect, productos, elegirProducto, abrirCobro, cerrarTurno, consultarArqueo,
  iniciarAdmin, prepararEnBaseComercial, consultarPagos, consultarStock,
} = require('./helpers/ciclo-comercial');

test.describe('PIN personal', () => {
  test.use({ escenario: 'AC' });
  test('AC · AUTH-004 el administrador configura y revoca su PIN sin cobrar', async ({ paginaAdmin: page, consultar }) => {
    test.setTimeout(90_000);
    await iniciarAdmin(page);
    await page.goto('/caja/pos');
    await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100', { timeout: 10000 });
    await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
    await elegirProducto(page, productos.efectivo);
    const cobro = await abrirCobro(page, 25);
    await cobro.getByText('Gestionar mi PIN de aprobación').click();
    const password = cobro.getByLabel('Contraseña actual');
    await password.fill(process.env.POS_E2E_CLAVE);
    await cobro.getByLabel(/Nuevo PIN de aprobación/).fill(String(randomInt(100000, 1000000)));
    await cobro.getByRole('button', { name: 'Guardar PIN' }).click();
    await expect(cobro.getByText('PIN guardado por 90 días.')).toBeVisible();
    await expect(password).toHaveValue('');
    await cobro.getByLabel('Revocar mi PIN').check();
    await password.fill(process.env.POS_E2E_CLAVE);
    await cobro.getByRole('button', { name: 'Confirmar revocación' }).click();
    await expect(cobro.getByText('PIN revocado.')).toBeVisible();
    expect(await consultar(`SELECT u.rol, p.revocado_en IS NOT NULL AND p.pin_hash IS NULL AS revocado
      FROM pines_supervisor p JOIN usuarios u ON p.usuario_id = u.id`)).toEqual([{ rol: 'admin', revocado: true }]);
    expect(await consultar('SELECT id FROM movimientos')).toEqual([]);
  });
});

test.describe('Descuento excepcional', () => {
  test.use({ escenario: 'AB' });
  test('AB · VENTA-004 y AUTH-004 rechazo, aprobación puntual, respuesta perdida y arqueo del cajero',
    async ({ page, turno, consultar, poolComercial, fijarPrecio }) => {
      test.setTimeout(120_000);
      const pin = String(randomInt(100000, 500000));
      const [admin] = await consultar("SELECT id, tenant_id FROM usuarios WHERE rol = 'admin'");
      const gestionar = accion => prepararEnBaseComercial(poolComercial, client =>
        ejecutarConContextoTenant({ ...contextoOperativo(poolComercial, 'e2e-supervisor', admin.tenant_id), client },
          () => accion(admin.id, process.env.POS_E2E_CLAVE, pin)));
      await gestionar(configurarPinSupervisor);
      await fijarPrecio(productos.efectivo, 10);
      await page.reload();
      const sesion = async () => (await page.context().cookies()).find(c => c.name === 'pos_session')?.value;
      const original = await sesion();
      expect(Boolean(original)).toBe(true);
      await elegirProducto(page, productos.efectivo);
      const cobro = await abrirCobro(page, 10);
      await page.setViewportSize({ width: 360, height: 640 });
      const descuento = cobro.getByLabel(/Descuento Ticket/);
      const motivo = cobro.getByLabel('Motivo del descuento');
      const supervisor = cobro.getByLabel('Usuario del supervisor');
      const clave = cobro.getByLabel(/PIN de aprobación/);
      const pedir = cobro.getByRole('button', { name: 'Solicitar aprobación' });
      const cobrar = cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' });
      const aprobada = cobro.getByText(/Descuento aprobado para este cobro/);
      const aprobar = async () => {
        await supervisor.fill('Administrador E2E');
        await clave.fill(pin);
        await clave.press('Enter');
        await expect(aprobada).toBeVisible();
        await expect(cobrar).toBeEnabled();
      };

      await descuento.fill('2');
      await expect(pedir).toBeDisabled();
      await expect(cobrar).toBeDisabled();
      await expect(cobro.getByText('Gestionar mi PIN de aprobación')).toHaveCount(0);
      await page.context().setOffline(true);
      await expect(page.getByRole('dialog', { name: 'Sin conexión' })).toBeVisible();
      await expect(page.locator('[data-pos-cobro-dialogo] button[type="submit"][form="venta-pos"]')).toBeDisabled();
      await page.context().setOffline(false);
      await expect(supervisor).toBeVisible();
      await motivo.fill('Atención comercial');
      await page.keyboard.press('Tab');
      await expect(supervisor).toBeFocused();
      await supervisor.fill('Administrador E2E');
      await page.keyboard.press('Tab');
      await expect(clave).toBeFocused();
      await expect(clave).toHaveAttribute('type', 'password');
      expect(await cobro.evaluate(el => [...el.querySelectorAll('input,button')].every(control =>
        control.getBoundingClientRect().right <= el.getBoundingClientRect().right))).toBe(true);
      await clave.fill(String(randomInt(500000, 1000000)));
      let liberar;
      const pausa = new Promise(resolve => { liberar = resolve; });
      await page.route('**/caja/pos', async route => {
        await pausa;
        await route.continue();
      }, { times: 1 });
      try {
        await pedir.click();
        await expect(cobro.getByRole('button', { name: 'Verificando…' })).toBeDisabled();
        await expect(cobrar).toBeDisabled();
      } finally {
        liberar();
      }
      await expect(cobro.getByText(/Credenciales de aprobación inválidas/)).toBeVisible();
      await expect(clave).toHaveValue('');
      await expect(clave).toBeFocused();
      expect(await consultar('SELECT id FROM autorizaciones_descuento')).toEqual([]);
      await aprobar();
      await descuento.fill('2.01');
      await expect(cobrar).toBeDisabled();
      await expect.poll(() => consultar('SELECT cancelada_en IS NOT NULL AS cancelada FROM autorizaciones_descuento'))
        .toEqual([{ cancelada: true }]);
      await descuento.fill('2');
      await expect(cobrar).toBeDisabled();
      await aprobar();
      await page.keyboard.press('Escape');
      await expect(cobro).toBeHidden();
      await expect.poll(() => consultar('SELECT id FROM autorizaciones_descuento WHERE cancelada_en IS NULL')).toEqual([]);
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.getByRole('button', { name: /Proceder al Cobro/ }).click();
      await descuento.fill('2');
      await motivo.fill('Atención comercial');
      await aprobar();
      await prepararEnBaseComercial(poolComercial, client => client.query(`
        UPDATE autorizaciones_descuento SET expira_en = NOW() - interval '1 second'
        WHERE caja_id = $1 AND cancelada_en IS NULL AND movimiento_id IS NULL
      `, [turno.id]));
      await cobrar.click();
      await expect(cobro.getByText(/La autorización no es válida/)).toBeVisible();
      await expect(cobrar).toBeDisabled();
      await aprobar();
      await gestionar(revocarPinSupervisor);
      await cobrar.click();
      await expect(cobro.getByText(/La autorización no es válida/)).toBeVisible();
      await expect(cobrar).toBeDisabled();
      expect(await consultar('SELECT id FROM movimientos')).toEqual([]);

      await gestionar(configurarPinSupervisor);
      await aprobar();
      // El servidor confirma la venta. Solo se pierde la respuesta al navegador.
      await page.evaluate(() => {
        const enviar = window.fetch;
        window.fetch = async (recurso, opciones) => {
          if (opciones?.method !== 'POST' || !new Headers(opciones.headers).has('next-action')) {
            return enviar(recurso, opciones);
          }
          window.fetch = enviar;
          const respuesta = await enviar(recurso, opciones);
          await respuesta.arrayBuffer();
          throw new TypeError('Respuesta de venta perdida');
        };
      });
      await cobrar.click();
      const recuperar = cobro.getByRole('button', { name: 'Recuperar resultado' });
      await expect(recuperar).toBeVisible();
      await expect(descuento).toBeDisabled();
      const ventas = await consultar('SELECT id, monto::int AS monto FROM movimientos');
      expect(ventas).toEqual([{ id: expect.anything(), monto: 8 }]);
      await gestionar(revocarPinSupervisor);
      await page.keyboard.press('Escape');
      await expect(cobro.getByText(/No se pudo cancelar/)).toBeVisible();
      await recuperar.click();
      await expect(cobro).toBeHidden();
      await expect(page.getByText(`Último Ticket #${ventas[0].id}: Cobrado Bs 8.00 (EFECTIVO)`)).toBeVisible();
      expect(await sesion() === original).toBe(true);
      expect(await consultar('SELECT id FROM movimientos')).toEqual([{ id: ventas[0].id }]);
      expect(await consultarPagos(consultar, ventas[0].id)).toEqual([{ metodo_pago: 'efectivo', monto: '8.00' }]);
      expect(Number(await consultarStock(consultar, productos.efectivo))).toBe(9);
      expect(await consultar(`
        SELECT u.nombre, a.aprobador_id, e.motivo, e.despues->>'aprobador_id' AS aprobador
        FROM autorizaciones_descuento a JOIN movimientos m ON m.id = a.movimiento_id
        JOIN usuarios u ON u.id = m.usuario_id AND u.id = a.operador_id
        JOIN cajas c ON c.id = m.caja_id AND c.usuario_id = u.id
        JOIN eventos_auditoria e ON e.entidad_id = m.id AND e.actor_id = u.id AND e.evento = 'descuento_supervisado'
        WHERE c.id = $1 AND a.consumida_en IS NOT NULL AND a.bruto_centavos = 1000 AND a.descuento_centavos = 200
      `, [turno.id])).toEqual([{ nombre: 'Cajero E2E', aprobador_id: admin.id, motivo: 'Atención comercial', aprobador: String(admin.id) }]);
      await cerrarTurno(page, turno, 108, 0);
      expect(await consultarArqueo(consultar, turno)).toEqual({
        estado: 'cerrada', efectivo_esperado: '108.00', efectivo_real: '108.00', diferencia_efectivo: '0.00', qr_esperado: '0.00',
      });
    });
});
