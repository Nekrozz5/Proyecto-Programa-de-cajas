const {
  test, expect, productos, iniciarAdmin, prepararEnBaseComercial, vender, consultarStock,
} = require('./helpers/ciclo-comercial');

const cafe = productos.efectivo;
const jugo = productos.qr;
const omitido = productos.mixto;
const harina = 'Harina fraccionaria E2E';
const seccion = page => page.getByRole('region', { name: /Inventario físico desde el celular|Revisión de diferencias/ });
const accionConteo = peticion => peticion.method() === 'POST' && peticion.headers()['next-action'];

test.beforeEach(async ({ poolComercial }) => {
  await prepararEnBaseComercial(poolComercial, async cliente => {
    const { rows: [{ id }] } = await cliente.query(
      'UPDATE insumos SET stock_actual = 20 WHERE nombre = $1 RETURNING id', [cafe.insumo]
    );
    await cliente.query(
      "UPDATE movimientos_insumos SET cantidad = 20, stock_resultante = 20 WHERE insumo_id = $1 AND tipo = 'inventario_inicial'",
      [id]
    );
  });
});

async function abrirConteo(page) {
  await page.getByRole('button', { name: 'Inventario físico desde el celular' }).click();
  await expect(seccion(page).getByText('No hay un conteo abierto.')).toBeVisible();
  await seccion(page).getByRole('button', { name: 'Iniciar conteo' }).click();
}

async function guardarCantidad(linea, cantidad) {
  await linea.getByRole('button', { name: 'Capturar', exact: true }).click();
  await linea.getByLabel('Cantidad suelta (unidades)').fill(cantidad);
  await linea.getByRole('button', { name: 'Guardar captura' }).click();
  await expect(linea.getByText(`Conteo · ${cantidad} unidades`, { exact: true })).toBeVisible();
}

async function comprobarAncho(page) {
  expect(await page.evaluate(() => ({
    ancho: document.documentElement.clientWidth,
    contenido: document.documentElement.scrollWidth,
    cuerpo: document.body.scrollWidth,
  }))).toEqual({ ancho: 360, contenido: 360, cuerpo: 360 });
}

function ajustes(consultar) {
  return consultar(`
    SELECT i.nombre, i.stock_actual, k.id::text, k.cantidad, k.stock_resultante,
           k.motivo, k.fecha_hora IS NOT NULL AS fechado, u.nombre AS actor,
           k.id = l.ajuste_id AS vinculado, k.conteo_envases_cerrados AS envases,
           k.conteo_sueltos_base::float8 AS sueltos, k.conteo_factor_base_snapshot::float8 AS factor
    FROM movimientos_insumos k JOIN insumos i ON i.id = k.insumo_id
    LEFT JOIN usuarios u ON u.id = k.usuario_id
    LEFT JOIN conteos_lineas l ON l.ajuste_id = k.id
    WHERE k.tipo = 'ajuste' ORDER BY k.id
  `);
}

test.describe('AR · conteo desde el celular', () => {
  test.use({ escenario: 'AR' });

  test('carga, búsqueda, avances persistentes, cero, omisión, fracción y confirmación recuperable a 360 px',
    async ({ page, poolComercial, consultar }) => {
      test.setTimeout(90_000);
      await prepararEnBaseComercial(poolComercial, async cliente => {
        const { rows: [{ id }] } = await cliente.query(
          "INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ($1, 'gramos', 10, 0.008) RETURNING id",
          [harina]
        );
        await cliente.query(`
          INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante)
          VALUES ($1, 'inventario_inicial', 10, 10, 0.008, 0.008)`, [id]);
        await cliente.query(
          "INSERT INTO presentaciones_stock (insumo_id, nombre, cantidad_base) VALUES ($1, 'Bolsa de harina', 4.625)",
          [id]
        );
      });

      await page.setViewportSize({ width: 360, height: 780 });
      await iniciarAdmin(page, 'admin', '/admin/insumos');
      const lanzar = page.getByRole('button', { name: 'Inventario físico desde el celular' });
      const panel = seccion(page);
      const lineaCafe = panel.getByRole('article', { name: cafe.insumo });
      const lineaJugo = panel.getByRole('article', { name: jugo.insumo });
      const lineaOmitida = panel.getByRole('article', { name: omitido.insumo });
      const lineaHarina = panel.getByRole('article', { name: harina });

      let liberar;
      const espera = new Promise(resolve => { liberar = resolve; });
      const perderConsulta = async ruta => {
        if (!accionConteo(ruta.request())) return ruta.continue();
        await espera;
        return ruta.abort('internetdisconnected');
      };
      await page.route('**/admin/insumos', perderConsulta);
      await lanzar.focus();
      await page.keyboard.press('Enter');
      try {
        await expect(panel.getByRole('heading', { name: 'Inventario físico desde el celular' })).toBeFocused();
        await expect(panel.getByRole('status')).toHaveText('Cargando conteo…');
        await comprobarAncho(page);
      } finally {
        liberar();
      }
      await expect(panel.getByRole('alert')).toContainText('Se interrumpió la consulta.');
      await page.unroute('**/admin/insumos', perderConsulta);
      await panel.getByRole('button', { name: 'Reintentar consulta' }).click();
      await expect(panel.getByText('No hay un conteo abierto.')).toBeVisible();
      await panel.getByRole('button', { name: 'Iniciar conteo' }).click();
      await expect(panel.getByText('0 de 4 insumos contados')).toBeVisible();

      const buscar = panel.getByRole('searchbox', { name: 'Buscar insumo o unidad' });
      await buscar.fill('sin coincidencias');
      await expect(panel.getByText('No hay insumos que coincidan con la búsqueda.')).toBeVisible();
      await buscar.fill('Cafe');
      await expect(panel.getByRole('article')).toHaveCount(1);
      const capturar = lineaCafe.getByRole('button', { name: 'Capturar' });
      await buscar.focus();
      await page.keyboard.press('Tab');
      await expect(panel.getByRole('button', { name: 'Revisar diferencias' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(capturar).toBeFocused();
      await page.keyboard.press('Enter');
      const sueltosCafe = lineaCafe.getByLabel('Cantidad suelta (unidades)');
      await expect(sueltosCafe).toBeFocused();
      await expect(sueltosCafe).toHaveValue('');
      await sueltosCafe.fill('18');
      await sueltosCafe.press('Enter');
      await expect(lineaCafe.getByText('Diferencia · −2 unidades')).toBeVisible();
      expect(await consultarStock(consultar, cafe)).toBe(20);

      await page.reload();
      await lanzar.click();
      await expect(panel.getByText('1 de 4 insumos contados')).toBeVisible();
      await expect(lineaCafe.getByText('Conteo · 18 unidades')).toBeVisible();
      await guardarCantidad(lineaJugo, '0');
      await expect(lineaOmitida.getByText('Sin contar')).toBeVisible();

      await lineaHarina.getByRole('button', { name: 'Capturar' }).click();
      await lineaHarina.getByLabel('Presentación').selectOption({ label: 'Bolsa de harina (4.6250 gramos)' });
      await lineaHarina.getByLabel('Envases cerrados').fill('2');
      await lineaHarina.getByLabel('Cantidad suelta (gramos)').fill('0,125');
      await comprobarAncho(page);
      await lineaHarina.getByRole('button', { name: 'Guardar captura' }).click();
      await expect(lineaHarina.getByText('Conteo · 9,375 gramos')).toBeVisible();
      await panel.getByRole('button', { name: 'Revisar diferencias' }).click();
      await expect(panel.getByRole('heading', { name: 'Revisión de diferencias' })).toBeFocused();
      await expect(lineaHarina.getByText('Diferencia · −0,625 gramos')).toBeVisible();
      await comprobarAncho(page);

      const motivo = 'Conteo físico de cierre E2E';
      await panel.getByLabel('Motivo del cierre').fill(motivo);
      let envios = 0;
      const perderConfirmacion = async ruta => {
        if (!accionConteo(ruta.request())) return ruta.continue();
        envios += 1;
        if (envios > 1) return ruta.continue();
        const destino = new URL(ruta.request().url());
        const host = destino.host;
        destino.hostname = '127.0.0.1';
        try {
          const respuesta = await ruta.fetch({ url: destino.href, headers: { ...await ruta.request().allHeaders(), host } });
          expect(respuesta.ok()).toBe(true);
        } finally {
          await ruta.abort('internetdisconnected');
        }
      };
      await page.route('**/admin/insumos', perderConfirmacion);
      await panel.getByRole('button', { name: 'Confirmar y aplicar ajustes' }).evaluate(boton => {
        boton.click();
        boton.click();
      });
      await expect(panel.getByRole('alert')).toContainText('No llegó la respuesta.');
      const antesDelReintento = await ajustes(consultar);
      expect(antesDelReintento).toHaveLength(3);
      expect(envios).toBe(1);
      await panel.getByRole('button', { name: 'Reintentar la misma operación' }).click();
      await expect(panel.getByText('Conteo confirmado', { exact: true })).toBeVisible();
      expect(envios).toBe(2);
      expect(await ajustes(consultar)).toEqual(antesDelReintento);
      for (const ajuste of antesDelReintento) {
        expect(ajuste).toMatchObject({ motivo, fechado: true, actor: 'Administrador E2E', vinculado: true });
        await expect(panel.getByText(`Ajuste de Kardex #${ajuste.id}`, { exact: true })).toBeVisible();
      }
      expect(antesDelReintento).toMatchObject([
        { nombre: cafe.insumo, cantidad: -2, stock_actual: 18, stock_resultante: 18 },
        { nombre: jugo.insumo, cantidad: -1, stock_actual: 0, stock_resultante: 0 },
        { nombre: harina, cantidad: -0.625, stock_actual: 9.375, stock_resultante: 9.375, envases: 2, sueltos: 0.125, factor: 4.625 },
      ]);
      expect(await consultarStock(consultar, omitido)).toBe(10);
      await comprobarAncho(page);

      await page.unroute('**/admin/insumos', perderConfirmacion);
      await panel.getByRole('button', { name: 'Volver a Insumos' }).click();
      await page.getByRole('button', { name: /Desplegar Kardex/ }).click();
      const filaCafe = page.getByRole('row').filter({ has: page.getByRole('cell', { name: `#${antesDelReintento[0].id}`, exact: true }) });
      await expect(filaCafe.getByText(motivo, { exact: true })).toBeVisible();
      await expect(filaCafe.getByText('Responsable · Administrador E2E')).toBeVisible();
    });
});

test.describe('AS · venta durante el conteo', () => {
  test.use({ escenario: 'AS' });

  test('rechaza el corte desactualizado y exige capturar otra vez', async ({ page, paginaAdmin, turno, consultar }) => {
    test.setTimeout(90_000);
    expect(turno.estado).toBe('abierta');
    const panel = seccion(paginaAdmin);
    const lineaCafe = panel.getByRole('article', { name: cafe.insumo });
    const confirmar = panel.getByRole('button', { name: 'Confirmar y aplicar ajustes' });
    await iniciarAdmin(paginaAdmin, 'propietario', '/admin/insumos');
    await abrirConteo(paginaAdmin);
    await guardarCantidad(lineaCafe, '18');
    await panel.getByRole('button', { name: 'Revisar diferencias' }).click();
    await expect(lineaCafe.getByText('Diferencia · −2 unidades')).toBeVisible();
    await panel.getByLabel('Motivo del cierre').fill('Revisión tras venta E2E');

    await vender(page, cafe, 'efectivo');
    expect(await consultarStock(consultar, cafe)).toBe(19);
    await confirmar.click();
    await expect(panel.getByRole('alert')).toContainText('Hay cambios desde el corte.');
    expect(await ajustes(consultar)).toEqual([]);
    expect(await consultarStock(consultar, cafe)).toBe(19);

    await panel.getByRole('button', { name: 'Actualizar revisión' }).click();
    await expect(lineaCafe.getByText('Hay movimientos desde el corte. Saldo actual · 19 unidades')).toBeVisible();
    await expect(confirmar).toBeDisabled();
    await lineaCafe.getByRole('button', { name: 'Recontar y borrar captura' }).click();
    await expect(lineaCafe.getByText('Recuento pendiente')).toBeVisible();
    await expect(lineaCafe.getByText('Saldo al corte · 19 unidades')).toBeVisible();
    await expect(confirmar).toBeDisabled();
    await panel.getByRole('button', { name: 'Volver a capturas' }).click();
    await guardarCantidad(lineaCafe, '17');
    await panel.getByRole('button', { name: 'Revisar diferencias' }).click();
    await confirmar.click();
    await expect(panel.getByText('Conteo confirmado', { exact: true })).toBeVisible();
    expect(await ajustes(consultar)).toMatchObject([
      { nombre: cafe.insumo, cantidad: -2, stock_actual: 17, stock_resultante: 17, actor: 'Propietario E2E', vinculado: true },
    ]);
  });
});
