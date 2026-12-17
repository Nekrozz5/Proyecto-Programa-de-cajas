const { test, expect, estacion, productos, iniciarCajero, iniciarAdmin, vender, cerrarTurno, apiNavegador } =
  require('./helpers/ciclo-comercial');
const { centavos, comprobarImportes } = require('../helpers/validaciones-simulador');

test.use({ escenario: 'W' });

async function abrirTurno(page, consultar, estacion, operador, fondo) {
  await page.getByRole('combobox').selectOption({ label: `${estacion} (Disponible)` });
  await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill(String(fondo));
  await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
  await expect(page.getByText('Catálogo de Productos', { exact: true })).toBeVisible();
  const [turno] = await consultar(`
    SELECT c.id, c.usuario_id, c.caja_fisica_id, c.monto_inicial
    FROM cajas c JOIN cajas_fisicas cf ON cf.id = c.caja_fisica_id JOIN usuarios u ON u.id = c.usuario_id
    WHERE c.estado = 'abierta' AND cf.nombre = $1 AND u.nombre = $2
  `, [estacion, operador]);
  expect(turno).toBeDefined();
  comprobarImportes(turno, { monto_inicial: fondo });
  await expect(page.getByText(`Turno #${turno.id} (${estacion})`)).toBeVisible();
  return turno;
}

function comprobarArqueo(arqueo, esperado) {
  const importes = Object.entries(esperado).filter(([, valor]) => typeof valor === 'number');
  const otrosCampos = Object.entries(esperado).filter(([, valor]) => typeof valor !== 'number');
  comprobarImportes(arqueo, Object.fromEntries(importes));
  expect(arqueo).toMatchObject(Object.fromEntries(otrosCampos));
}

function filaTurno(page, turno) {
  return page.getByRole('row').filter({ has: page.getByRole('cell', { name: `Turno #${turno.id}`, exact: true }) });
}

async function prepararReapertura(page, turno, motivo) {
  const fila = filaTurno(page, turno);
  await expect(fila.getByText('CERRADA', { exact: true })).toBeVisible();
  await fila.getByRole('button', { name: 'Reabrir este Turno' }).click();
  await fila.getByPlaceholder('Motivo de reapertura...').fill(motivo);
  return fila.getByRole('button', { name: 'Confirmar', exact: true });
}

test('CAJA-002 y CAJA-006 · dos cajas concilian por separado y una sola reapertura se confirma', async ({
  page, paginaAdmin, browser, playwright, baseURL, consultar,
}) => {
  test.setTimeout(120_000);
  const operadorBarra = 'Cajero Barra E2E';
  const barra = 'Caja 2 - Barra';
  await iniciarAdmin(paginaAdmin, 'admin', '/admin/usuarios');
  await paginaAdmin.getByPlaceholder('Nombre completo o usuario').fill(operadorBarra);
  await paginaAdmin.getByPlaceholder('PIN o Contraseña inicial').fill(process.env.POS_E2E_PIN);
  await paginaAdmin.getByRole('button', { name: 'Crear Usuario' }).click();
  await expect(paginaAdmin.getByText(`Usuario "${operadorBarra}" creado correctamente.`)).toBeVisible();
  await paginaAdmin.getByPlaceholder('ej. Caja 2 - Barra').fill(barra);
  await paginaAdmin.getByRole('button', { name: 'Crear Caja' }).click();
  await expect(paginaAdmin.getByText(`Estación de caja "${barra}" creada exitosamente.`)).toBeVisible();

  const contextoBarra = await browser.newContext({ baseURL });
  try {
    const paginaBarra = await contextoBarra.newPage();
    await iniciarCajero(page, playwright, baseURL);
    const principal = await abrirTurno(page, consultar, estacion, 'Cajero E2E', 100);
    const ventaPrincipal = await vender(page, productos.mixto, 'mixto', { efectivo: 10 });
    await iniciarCajero(paginaBarra, playwright, baseURL, { operador: operadorBarra, terminal: 'Terminal Barra E2E' });
    const sinTurno = await apiNavegador(paginaBarra, '/api/caja');
    expect(sinTurno.status).toBe(200);
    expect(sinTurno.datos).toMatchObject({
      cajaAbierta: null, cajaAuditada: null, cajasAbiertas: [], movimientos: [],
    });
    const turnoBarra = await abrirTurno(paginaBarra, consultar, barra, operadorBarra, 40);
    expect(turnoBarra.usuario_id).not.toBe(principal.usuario_id);
    expect(turnoBarra.caja_fisica_id).not.toBe(principal.caja_fisica_id);

    const primeraBarra = await vender(paginaBarra, productos.efectivo, 'efectivo');
    const leerArqueo = async ({ id }) => (await consultar(`
      SELECT estado, efectivo_esperado, efectivo_real, diferencia_efectivo,
        qr_esperado, qr_real, diferencia_qr, observaciones_cierre
      FROM cajas WHERE id = $1
    `, [id]))[0];
    await cerrarTurno(page, principal, 109.99, undefined, 'Falta un centavo');
    const primerArqueo = {
      estado: 'cerrada', efectivo_esperado: 110, efectivo_real: 109.99, diferencia_efectivo: -0.01,
      qr_esperado: 20, qr_real: null, diferencia_qr: null, observaciones_cierre: 'Falta un centavo',
    };
    comprobarArqueo(await leerArqueo(principal), primerArqueo);
    expect(await leerArqueo(turnoBarra)).toMatchObject({ estado: 'abierta', efectivo_esperado: null });

    const segundaBarra = await vender(paginaBarra, productos.mixto, 'efectivo');
    await cerrarTurno(paginaBarra, turnoBarra, 95, 0);
    const arqueoBarra = {
      estado: 'cerrada', efectivo_esperado: 95, efectivo_real: 95, diferencia_efectivo: 0,
      qr_esperado: 0, qr_real: 0, diferencia_qr: 0, observaciones_cierre: '',
    };
    comprobarArqueo(await leerArqueo(turnoBarra), arqueoBarra);
    comprobarArqueo(await leerArqueo(principal), primerArqueo);
    const movimientos = await consultar(`
      SELECT id, caja_id, usuario_id, monto FROM movimientos WHERE caja_id IN ($1, $2) ORDER BY id
    `, [principal.id, turnoBarra.id]);
    expect(movimientos.map(({ monto, ...movimiento }) => ({ ...movimiento, monto: centavos(monto) }))).toEqual([
      { id: ventaPrincipal, caja_id: principal.id, usuario_id: principal.usuario_id, monto: 3000 },
      { id: primeraBarra, caja_id: turnoBarra.id, usuario_id: turnoBarra.usuario_id, monto: 2500 },
      { id: segundaBarra, caja_id: turnoBarra.id, usuario_id: turnoBarra.usuario_id, monto: 3000 },
    ]);

    const contextoPropietario = await browser.newContext({ baseURL });
    try {
      const propietario = await contextoPropietario.newPage();
      await Promise.all([paginaAdmin.goto('/admin/arqueos'), iniciarAdmin(propietario, 'propietario')]);
      const intentos = [
        { pagina: paginaAdmin, actor: 'Administrador E2E', motivo: 'Reconteo de administración' },
        { pagina: propietario, actor: 'Propietario E2E', motivo: 'Revisión de propietario' },
      ];
      const botones = await Promise.all(intentos.map(({ pagina, motivo }) => prepararReapertura(pagina, principal, motivo)));

      // Los dos POST salen después de que ambos contextos hayan confirmado su formulario.
      let solicitudes = 0;
      let liberar;
      const ambasSolicitudes = new Promise(resolve => { liberar = resolve; });
      await Promise.all(intentos.map(({ pagina, motivo }) => pagina.route('**/admin/arqueos', async ruta => {
        const solicitud = ruta.request();
        if (solicitud.method() === 'POST' && solicitud.headers()['next-action']
          && solicitud.postData()?.includes(JSON.stringify(motivo))) {
          solicitudes++;
          if (solicitudes === 2) liberar();
          await ambasSolicitudes;
        }
        await ruta.continue();
      })));
      await Promise.all(botones.map(boton => boton.click()));

      const confirmacion = 'Reabierto (1 vez)';
      const rechazo = `Error: El Turno #${principal.id} ya se encuentra abierto.`;
      const resultados = await Promise.all(intentos.map(async ({ pagina }) => {
        const estado = filaTurno(pagina, principal).getByText(confirmacion, { exact: true });
        const mensaje = estado.or(pagina.getByText(rechazo, { exact: true }));
        await expect(mensaje).toBeVisible({ timeout: 20_000 });
        return mensaje.textContent();
      }));
      expect(solicitudes).toBe(2);
      expect(resultados.toSorted()).toEqual([confirmacion, rechazo].toSorted());
      const ganador = intentos[resultados.indexOf(confirmacion)];
      await expect(filaTurno(ganador.pagina, principal).getByText('ABIERTA', { exact: true })).toBeVisible();
      expect(await consultar(`
        SELECT c.estado, c.veces_reabierta, u.nombre AS actor, e.motivo, e.antes, e.despues
        FROM cajas c JOIN eventos_auditoria e ON e.entidad = 'cajas' AND e.entidad_id = c.id
        JOIN usuarios u ON u.id = e.actor_id WHERE c.id = $1 AND e.evento = 'reapertura'
      `, [principal.id])).toEqual([expect.objectContaining({
        estado: 'abierta', veces_reabierta: 1, actor: ganador.actor, motivo: ganador.motivo,
        antes: expect.objectContaining(primerArqueo),
        despues: expect.objectContaining({
          estado: 'abierta', veces_reabierta: 1,
          historial_reaperturas: `Reapertura #1 por ${ganador.actor} (${ganador.motivo}) — Arqueo previo: Esperado Bs 110.00, Real Bs 109.99, Dif: Bs -0.01`,
        }),
      })]);
    } finally {
      await contextoPropietario.close();
    }

    const leerCorreos = () => consultar('SELECT veces_reabierta FROM correos_cierre WHERE caja_id = $1 ORDER BY veces_reabierta', [principal.id]);
    expect(await leerCorreos()).toEqual([{ veces_reabierta: 0 }]);
    await page.reload();
    await expect(page.getByText(`Turno #${principal.id} (${estacion})`)).toBeVisible();
    await cerrarTurno(page, principal, 110, 20.01, 'Sobra un centavo en QR');
    const segundoArqueo = {
      estado: 'cerrada', efectivo_esperado: 110, efectivo_real: 110, diferencia_efectivo: 0,
      qr_esperado: 20, qr_real: 20.01, diferencia_qr: 0.01, observaciones_cierre: 'Sobra un centavo en QR',
    };
    comprobarArqueo(await leerArqueo(principal), segundoArqueo);
    comprobarArqueo(await leerArqueo(turnoBarra), arqueoBarra);
    expect(await consultar(`
      SELECT (despues->>'veces_reabierta')::int AS veces_reabierta, despues FROM eventos_auditoria
      WHERE entidad = 'cajas' AND entidad_id = $1 AND evento = 'cierre' ORDER BY id
    `, [principal.id])).toEqual([
      { veces_reabierta: 0, despues: expect.objectContaining(primerArqueo) },
      { veces_reabierta: 1, despues: expect.objectContaining(segundoArqueo) },
    ]);
    expect(await leerCorreos()).toEqual([{ veces_reabierta: 0 }, { veces_reabierta: 1 }]);
  } finally {
    await contextoBarra.close();
  }
});
