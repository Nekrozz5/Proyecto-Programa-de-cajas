const {
  test, expect, estacion, productos, iniciarCajero, elegirProducto, abrirCobro, confirmarVenta,
  consultarStock, consultarPagos, prepararEnBaseComercial, abrirArqueo, cerrarTurno, consultarArqueo, apiNavegador,
} = require('./helpers/ciclo-comercial');
const { escenarios } = require('./helpers/datos-comerciales');
const { escenariosOffline } = require('../postgres-fixture');
const { crearUsuarioEnTenant } = require('../../server/repositories/auth.repo');

// El negocio contiene una estación e inventario propios para este recorrido.
escenarios.esperaPOS = escenariosOffline.Q;
test.use({ escenario: 'esperaPOS' });

async function prepararPedido(pool, sufijo) {
  const producto = { nombre: `Café en espera ${sufijo}`, insumo: `Insumo en espera ${sufijo}`, precio: 25 };
  const operador = `Cajero Espera ${sufijo}`;
  const terminal = `Terminal Espera ${sufijo}`;
  const estacion = `Estación Espera ${sufijo}`;
  let productoId;
  let insumoId;
  await prepararEnBaseComercial(pool, async cliente => {
    const { rows: [{ tenant_id }] } = await cliente.query("SELECT tenant_id FROM usuarios WHERE rol = 'propietario'");
    await crearUsuarioEnTenant(cliente, tenant_id, operador, operador.toLowerCase(), process.env.POS_E2E_PIN, 'user');
    await cliente.query('INSERT INTO cajas_fisicas (nombre) VALUES ($1)', [estacion]);
    const { rows: [insumo] } = await cliente.query(`
      INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad)
      VALUES ($1, 'unidades', 10, 2) RETURNING id
    `, [producto.insumo]);
    insumoId = insumo.id;
    const { rows: [cafe] } = await cliente.query(`
      INSERT INTO productos (nombre, precio, costo, tipo_inventario)
      VALUES ($1, 25, 2, 'receta') RETURNING id
    `, [producto.nombre]);
    productoId = cafe.id;
    await cliente.query('INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES ($1, $2, 1)',
      [productoId, insumoId]);
    const { rows: [grupo] } = await cliente.query(`
      INSERT INTO grupos_modificadores (nombre, tipo_seleccion, es_obligatorio)
      VALUES ('Variante', 'unica', 1) RETURNING id
    `);
    await cliente.query(`
      INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional, es_default)
      VALUES ($1, 'Con canela', 1, 1), ($1, 'Sin canela', 0, 0)
    `, [grupo.id]);
    await cliente.query('INSERT INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES ($1, $2)',
      [productoId, grupo.id]);
  });
  return { producto, productoId, insumoId, operador, terminal, estacion };
}

async function personalizar(page, producto, opcion) {
  await elegirProducto(page, producto);
  await page.getByRole('button', { name: new RegExp(`^${opcion}`) }).click();
  await page.getByRole('button', { name: 'Agregar al Pedido' }).click();
}

function leerBorradores(page, cola = false) {
  return page.evaluate(offline => new Promise((resolve, reject) => {
    const solicitud = indexedDB.open(offline ? 'pos-offline-v1' : 'pos-espera-v1', 1);
    solicitud.onerror = () => reject(solicitud.error);
    solicitud.onsuccess = () => {
      const db = solicitud.result;
      const almacen = offline ? 'ventas_pendientes' : 'borradores';
      const tx = db.transaction(almacen);
      const consulta = tx.objectStore(almacen).getAll();
      tx.oncomplete = () => { db.close(); resolve(consulta.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), cola);
}

function escribirFilaSintetica(page, fila) {
  return page.evaluate(registro => new Promise((resolve, reject) => {
    const solicitud = indexedDB.open('pos-espera-v1', 1);
    solicitud.onerror = () => reject(solicitud.error);
    solicitud.onsuccess = () => {
      const db = solicitud.result;
      const tx = db.transaction('borradores', 'readwrite');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.objectStore('borradores').add(registro);
    };
  }), fila);
}

async function abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, sufijo) {
  test.setTimeout(120_000);
  const datos = await prepararPedido(poolComercial, `${sufijo}-${Date.now()}`);
  await iniciarCajero(page, playwright, baseURL, datos);
  await abrirTurnoEnEstacion(page, datos.estacion);
  const [turno] = await consultar('SELECT id FROM cajas WHERE caja_fisica_id = (SELECT id FROM cajas_fisicas WHERE nombre = $1)', [datos.estacion]);
  return { ...datos, turno };
}

async function abrirTurnoEnEstacion(page, nombre) {
  const estacionDisponible = `${nombre} (Disponible)`;
  await page.getByRole('combobox').filter({ has: page.getByRole('option', { name: estacionDisponible, exact: true }) })
    .selectOption({ label: estacionDisponible });
  await page.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('100');
  await page.getByRole('button', { name: 'Abrir Turno de Caja' }).click();
  await expect(page.getByText('Catálogo de Productos', { exact: true })).toBeVisible();
}

test('pausa A, cobra B, recupera y cobra A, descarta C y cierra con dos ventas', async ({
  page, playwright, baseURL, poolComercial, consultar,
}, info) => {
  const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, info.retry);
  const { producto, turno } = datos;
  const productoB = productos.qr;
  const productoC = productos.mixto;
  const ventas = () => consultar(`
    SELECT id, clave_venta, estado, subtotal_bruto::numeric(12,2)::text AS bruto,
      descuento_total::numeric(12,2)::text AS descuento, monto::numeric(12,2)::text AS total, motivo_descuento
    FROM movimientos WHERE caja_id = $1 ORDER BY id
  `, [turno.id]);
  const consumos = () => consultar(`
    SELECT k.movimiento_id, i.nombre AS insumo, k.cantidad, k.stock_resultante AS saldo
    FROM movimientos_insumos k JOIN insumos i ON i.id = k.insumo_id
    JOIN movimientos m ON m.id = k.movimiento_id
    WHERE m.caja_id = $1 AND k.tipo = 'consumo_venta' ORDER BY m.id, i.id
  `, [turno.id]);
  const pausar = page.getByRole('button', { name: 'Poner en espera', exact: true });
  const cantidad = page.getByRole('spinbutton').first();
  const guardar = page.getByRole('dialog', { name: 'Poner pedido en espera' });
  const listado = page.getByRole('dialog', { name: 'Ventas en espera' });
  const revision = page.getByRole('dialog', { name: 'Revisar pedido' });
  let original;
  let ventaB;

  await test.step('un fallo por cuota conserva A y el reintento guarda una sola copia', async () => {
    await expect(pausar).toBeDisabled();
    await personalizar(page, producto, 'Con canela');
    await personalizar(page, producto, 'Sin canela');
    const cobro = await abrirCobro(page, 51);
    await cobro.getByLabel(/Descuento Ticket/).fill('2');
    await cobro.getByPlaceholder('Motivo del descuento').fill('Motivo de borrador');
    await expect(pausar).toBeDisabled();
    await cobro.getByRole('button', { name: 'Cerrar modal' }).click();
    await expect(pausar).toBeEnabled();

    // Retenemos la devolución del debounce para simular un callback tardío con la misma variante en B.
    await cantidad.evaluate(input => {
      input.addEventListener('input', () => {
        const original = window.setTimeout;
        window.setTimeout = function (callback, delay, ...args) {
          if (delay === 500) window.cantidadTardiaEspera = () => callback(...args);
          return original.call(this, callback, delay, ...args);
        };
        // React procesa el evento en la raíz antes de que llegue a window.
        window.addEventListener('input', () => { window.setTimeout = original; }, { once: true });
      }, { once: true });
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        if (this.name !== 'borradores') return add.apply(this, args);
        IDBObjectStore.prototype.add = add;
        throw new DOMException('Cuota sintética', 'QuotaExceededError');
      };
    });
    await cantidad.fill('3');
    expect(await page.evaluate(() => typeof window.cantidadTardiaEspera)).toBe('function');
    await pausar.evaluate(boton => boton.click());
    await guardar.getByLabel('Alias (opcional)').selectOption('Mesa 3');
    await guardar.getByRole('button', { name: 'Guardar en espera' }).click();
    await expect(guardar.getByRole('alert')).toContainText('agotó el espacio');
    expect(await leerBorradores(page)).toEqual([]);
    await expect(cantidad).toHaveValue('3');
    await expect(page.getByText('Descuento aplicado:')).toBeVisible();
    await guardar.getByRole('button', { name: 'Guardar en espera' }).click();
    await expect(guardar).toBeHidden();
    await expect(page.getByText('El carrito está vacío')).toBeVisible();
    [original] = await leerBorradores(page);
    expect(original.contenido).toMatchObject({
      descuentoPropuesto: 2,
      lineas: [
        { cantidad: 3, modificadores: [{ precio_adicional: 1 }] },
        { cantidad: 1, modificadores: [{ precio_adicional: 0 }] },
      ],
    });
    expect(original.contenido.lineas[0].modificadores[0].id)
      .not.toBe(original.contenido.lineas[1].modificadores[0].id);
    expect(await ventas()).toEqual([]);
    expect(await consumos()).toEqual([]);
    expect(await consultarStock(consultar, producto)).toBe(10);
  });

  await test.step('cancelar con el carrito ocupado y cancelar descarte preservan A y B', async () => {
    await personalizar(page, producto, 'Con canela');
    await page.evaluate(() => window.cantidadTardiaEspera());
    await expect(cantidad).toHaveValue('1');
    await expect(page.getByText('Descuento aplicado:')).toHaveCount(0);
    const contador = page.getByRole('button', { name: 'Ventas en espera (1)', exact: true });
    await contador.focus();
    await page.keyboard.press('Enter');
    await expect(listado.getByText('Mesa 3')).toBeVisible();
    await expect(listado.getByText('Total estimado · Bs 101.00')).toBeVisible();
    await listado.getByRole('button', { name: 'Recuperar' }).click();
    const ocupado = page.getByRole('dialog', { name: 'El carrito tiene otro pedido' });
    await expect(ocupado.getByRole('button', { name: 'Guardar actual y continuar' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ocupado).toBeHidden();
    await expect(contador).toBeFocused();

    await contador.click();
    await listado.getByRole('button', { name: 'Descartar', exact: true }).click();
    await page.getByRole('dialog', { name: 'Descartar borrador' }).getByRole('button', { name: 'Cancelar' }).click();
    expect(await leerBorradores(page)).toEqual([original]);
    await expect(cantidad).toHaveValue('1');
  });

  await test.step('un cobro en curso impide cambiar de cliente y B se registra una vez', async () => {
    await page.getByRole('button', { name: 'Vaciar pedido' }).click();
    await elegirProducto(page, productoB);
    const cobro = await abrirCobro(page, 20);
    await expect(cobro.getByLabel(/Descuento Ticket/)).toHaveValue('');
    let liberar;
    const esperarEnvio = new Promise(resolve => { liberar = resolve; });
    const retenerCobro = async ruta => {
      if (ruta.request().headers()['next-action']) await esperarEnvio;
      await ruta.continue();
    };
    await page.route('**/caja/pos', retenerCobro);
    try {
      await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
      await expect(cobro.getByText('Procesando...')).toBeVisible();
      await cobro.getByRole('button', { name: 'Cerrar modal' }).click();
      await expect(cobro).toBeVisible();
      await expect(pausar).toBeDisabled();
    } finally {
      liberar();
    }
    await expect(cobro).toBeHidden();
    await page.unroute('**/caja/pos', retenerCobro);
    const filas = await ventas();
    expect(filas).toEqual([{
      id: expect.any(String), clave_venta: expect.any(String), estado: 'completado',
      bruto: '20.00', descuento: '0.00', total: '20.00', motivo_descuento: null,
    }]);
    [ventaB] = filas;
    expect(await consumos()).toEqual([{ movimiento_id: ventaB.id, insumo: productoB.insumo, cantidad: 1, saldo: 0 }]);
    expect(await consultarStock(consultar, producto)).toBe(10);
    expect(await consultarStock(consultar, productoB)).toBe(0);
    expect(await leerBorradores(page)).toEqual([original]);
  });

  await test.step('tras recargar, la falta de stock conserva A y el precio nuevo requiere aceptación', async () => {
    await page.reload();
    await expect(page.getByText('Catálogo de Productos', { exact: true })).toBeVisible();
    await elegirProducto(page, productoC);
    await prepararEnBaseComercial(poolComercial, async cliente => {
      await cliente.query('UPDATE insumos SET stock_actual = 2 WHERE id = $1', [datos.insumoId]);
      await cliente.query('UPDATE productos SET precio = 27 WHERE id = $1', [datos.productoId]);
    });
    await page.getByRole('button', { name: 'Ventas en espera (1)', exact: true }).click();
    await listado.getByRole('button', { name: 'Recuperar' }).click();
    const ocupado = page.getByRole('dialog', { name: 'El carrito tiene otro pedido' });
    await ocupado.getByLabel('Alias (opcional)').selectOption('Mesa 4');
    await ocupado.getByRole('button', { name: 'Guardar actual y continuar' }).click();
    await expect(revision.getByRole('alert')).toContainText('4 solicitados y 2 disponibles');
    await expect(revision.getByRole('button', { name: 'Aceptar y recuperar' })).toBeDisabled();
    const filas = await leerBorradores(page);
    expect(filas).toHaveLength(2);
    expect(filas.find(fila => fila.id === original.id)).toEqual(original);
    const otro = filas.find(fila => fila.id !== original.id);
    expect(otro.contenido).toMatchObject({
      descuentoPropuesto: 0, lineas: [{ cantidad: 1, precioBase: 30, modificadores: [] }],
    });
    await prepararEnBaseComercial(poolComercial, cliente =>
      cliente.query('UPDATE insumos SET stock_actual = 10 WHERE id = $1', [datos.insumoId]));
    await revision.getByRole('button', { name: 'Volver a verificar' }).click();
    await expect(revision.getByText('Total anterior · Bs 101.00')).toBeVisible();
    await expect(revision.getByText('Total vigente · Bs 109.00')).toBeVisible();
    await revision.getByRole('button', { name: 'Aceptar y recuperar' }).click();
    await expect(revision).toBeHidden();
    await expect(page.getByRole('spinbutton').first()).toHaveValue('3');
    await expect(page.getByRole('spinbutton').nth(1)).toHaveValue('1');
    await expect(page.getByText('Con canela (+Bs 1.00)', { exact: true })).toBeVisible();
    await expect(page.getByText('Sin canela', { exact: true })).toBeVisible();
    await expect(page.getByText('-Bs 2.00', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Proceder al Cobro (Bs 109.00)' })).toBeEnabled();
    expect((await leerBorradores(page)).find(fila => fila.id === original.id)).toMatchObject({ estado: 'reanudado' });
  });

  await test.step('A conserva el descuento, C se descarta y el arqueo solo cuenta A y B', async () => {
    const cobro = await abrirCobro(page, 109);
    await expect(cobro.getByPlaceholder('Motivo del descuento')).toHaveValue('');
    await cobro.getByPlaceholder('Motivo del descuento').fill('Descuento confirmado de A');
    const ventaA = await confirmarVenta(page, cobro, 'efectivo', 109);
    const [aConfirmado] = (await leerBorradores(page)).filter(fila => fila.id === original.id);
    expect(aConfirmado).toMatchObject({ estado: 'confirmado', contenido: null, movimientoId: ventaA });

    await page.getByRole('button', { name: 'Ventas en espera (1)', exact: true }).click();
    const descartarC = listado.getByRole('listitem').filter({ hasText: 'Mesa 4' })
      .getByRole('button', { name: 'Descartar', exact: true });
    const confirmacion = page.getByRole('dialog', { name: 'Descartar borrador' });
    const [cGuardado] = (await leerBorradores(page)).filter(fila => fila.estado === 'en_espera');
    await descartarC.click();
    await confirmacion.getByRole('button', { name: 'Cancelar' }).click();
    await expect(confirmacion).toBeHidden();
    expect((await leerBorradores(page)).find(fila => fila.id === cGuardado.id)).toEqual(cGuardado);
    await page.getByRole('button', { name: 'Ventas en espera (1)', exact: true }).click();
    await descartarC.click();
    await confirmacion.getByRole('button', { name: 'Confirmar descarte' }).click();
    await expect(listado.getByText('Mesa 4')).toHaveCount(0);
    await listado.getByRole('button', { name: 'Cerrar', exact: true }).click();
    expect((await leerBorradores(page)).find(fila => fila.id === cGuardado.id))
      .toMatchObject({ estado: 'descartado', contenido: null });
    const registroA = {
      id: ventaA, clave_venta: aConfirmado.intento.claveVenta, estado: 'completado',
      bruto: '111.00', descuento: '2.00', total: '109.00', motivo_descuento: 'Descuento confirmado de A',
    };
    expect(registroA.clave_venta).not.toBe(ventaB.clave_venta);
    expect(await ventas()).toEqual([ventaB, registroA]);
    expect(await consultarPagos(consultar, ventaB.id)).toEqual([{ metodo_pago: 'efectivo', monto: '20.00' }]);
    expect(await consultarPagos(consultar, ventaA)).toEqual([{ metodo_pago: 'efectivo', monto: '109.00' }]);
    expect(await consultar(`
      SELECT d.movimiento_id, p.nombre, d.cantidad FROM detalle_movimientos d
      JOIN productos p ON p.id = d.producto_id JOIN movimientos m ON m.id = d.movimiento_id
      WHERE m.caja_id = $1 ORDER BY m.id, d.cantidad DESC
    `, [turno.id])).toEqual([
      { movimiento_id: ventaB.id, nombre: productoB.nombre, cantidad: 1 },
      { movimiento_id: ventaA, nombre: producto.nombre, cantidad: 3 },
      { movimiento_id: ventaA, nombre: producto.nombre, cantidad: 1 },
    ]);
    expect(await consumos()).toEqual([
      { movimiento_id: ventaB.id, insumo: productoB.insumo, cantidad: 1, saldo: 0 },
      { movimiento_id: ventaA, insumo: producto.insumo, cantidad: 4, saldo: 6 },
    ]);
    expect(await consultarStock(consultar, producto)).toBe(6);
    expect(await consultarStock(consultar, productoB)).toBe(0);
    expect(await consultarStock(consultar, productoC)).toBe(10);
    expect(await leerBorradores(page, true)).toEqual([]);

    await cerrarTurno(page, turno, 229);
    expect(await consultarArqueo(consultar, turno)).toEqual({
      estado: 'cerrada', efectivo_esperado: '229.00', efectivo_real: '229.00',
      diferencia_efectivo: '0.00', qr_esperado: '0.00',
    });
    expect(await ventas()).toEqual([ventaB, registroA]);
  });
});

async function pausarCafe(page, datos) {
  await personalizar(page, datos.producto, 'Con canela');
  await page.getByRole('button', { name: 'Poner en espera', exact: true }).click();
  const guardar = page.getByRole('dialog', { name: 'Poner pedido en espera' });
  await guardar.getByLabel('Alias (opcional)').selectOption('Mesa 6');
  await guardar.getByRole('button', { name: 'Guardar en espera' }).click();
  await expect(guardar).toBeHidden();
  await expect(page.getByText('El carrito está vacío')).toBeVisible();
}

async function revisarCafe(page) {
  await page.getByRole('button', { name: 'Ventas en espera (1)', exact: true }).click();
  const listado = page.getByRole('dialog', { name: 'Ventas en espera' });
  await listado.getByRole('button', { name: 'Recuperar' }).click();
  const revision = page.getByRole('dialog', { name: 'Revisar pedido' });
  await expect(revision).toBeVisible();
  return revision.getByRole('button', { name: 'Aceptar y recuperar' });
}

async function comprobarEfectos(consultar, datos, claveVenta = null) {
  const filas = await consultar(`
    SELECT m.clave_venta, m.tipo_comprobante,
      (SELECT count(*)::int FROM movimientos_pagos p WHERE p.movimiento_id = m.id) AS pagos,
      (SELECT sum(p.monto)::numeric(12,2)::text FROM movimientos_pagos p WHERE p.movimiento_id = m.id) AS pago,
      (SELECT count(*)::int FROM solicitudes_fiscales s WHERE s.movimiento_id = m.id) AS solicitudes
    FROM movimientos m WHERE m.caja_id = $1
  `, [datos.turno.id]);
  expect(filas).toEqual(claveVenta ? [{
    clave_venta: claveVenta, tipo_comprobante: 'recibo', pagos: 1, pago: '26.00', solicitudes: 0,
  }] : []);
  expect(await consultar(`
    SELECT tipo, cantidad FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'consumo_venta'
  `, [datos.insumoId])).toEqual(claveVenta ? [{ tipo: 'consumo_venta', cantidad: 1 }] : []);
  expect(await consultarStock(consultar, datos.producto)).toBe(claveVenta ? 9 : 10);
}

test('dos pestañas con la misma revisión solo pueden enviar un cobro en línea', async ({
  page, context, playwright, baseURL, poolComercial, consultar,
}) => {
  const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, 'dos');
  await pausarCafe(page, datos);
  const otra = await context.newPage();
  await otra.goto('/caja/pos');
  const aceptar = await revisarCafe(page);
  const obsoleta = await revisarCafe(otra);
  await aceptar.click();
  const cobro = await abrirCobro(page, 26);
  const envios = [];
  context.on('request', r => { if (r.headers()['next-action']) envios.push(r); });
  const barrera = Promise.withResolvers();
  await page.route('**/caja/pos', async ruta => {
    if (ruta.request().headers()['next-action']) await barrera.promise;
    await ruta.continue();
  });
  let claveVenta;
  try {
    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect.poll(() => envios.length).toBe(1);
    const [fila] = await leerBorradores(page);
    expect(fila).toMatchObject({ estado: 'en_revision', control: null, intento: { via: 'linea' } });
    claveVenta = fila.intento.claveVenta;
    expect(claveVenta).not.toBe(fila.id);
    await obsoleta.click();
    await expect(otra.getByRole('dialog', { name: 'Revisar pedido' }).getByRole('alert'))
      .toContainText(/no admite cambios|revisión cambió/);
    expect(await leerBorradores(otra)).toEqual([fila]);
    await comprobarEfectos(consultar, datos);
  } finally {
    barrera.resolve();
  }
  await expect(cobro).toBeHidden();
  await expect.poll(async () => (await leerBorradores(page))[0].estado).toBe('confirmado');
  expect(envios).toHaveLength(1);
  await comprobarEfectos(consultar, datos, claveVenta);
});

for (const registrada of [false, true]) {
  test(`recarga tras perder la respuesta ${registrada ? 'después' : 'antes'} del registro en línea`, async ({
    page, playwright, baseURL, poolComercial, consultar,
  }) => {
    const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, registrada ? 'ok' : 'duda');
    await pausarCafe(page, datos);
    await (await revisarCafe(page)).click();
    const cobro = await abrirCobro(page, 26);
    await page.evaluate(enviar => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        if (!new Headers(args[1]?.headers).has('Next-Action')) return original(...args);
        if (enviar) await (await original(...args)).arrayBuffer();
        throw new TypeError('Respuesta perdida');
      };
    }, registrada);
    await cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' }).click();
    await expect(cobro.getByText(/Cobro en revisión/)).toBeVisible();
    await expect(cobro.getByRole('button', { name: /Confirmar Cobro/ })).toHaveCount(0);
    const [fila] = await leerBorradores(page);
    expect(fila.estado).toBe('en_revision');
    const envios = [];
    page.on('request', r => { if (r.headers()['next-action']) envios.push(r); });
    await page.reload();
    await expect(page.getByText('Catálogo de Productos', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Ventas en espera (0)', exact: true })).toBeVisible();
    if (registrada) {
      await expect.poll(async () => (await leerBorradores(page))[0]).toMatchObject({
        estado: 'confirmado', contenido: null, intento: fila.intento, movimientoId: expect.anything(),
      });
      await comprobarEfectos(consultar, datos, fila.intento.claveVenta);
    } else {
      const arqueo = await abrirArqueo(page, datos.turno);
      await expect(arqueo.getByText(/Cobro en revisión/)).toContainText(fila.intento.claveVenta);
      await arqueo.getByLabel(/Efectivo Físico Real Contado/).fill('100');
      await arqueo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
      await expect(page.getByText(/Concilia la clave original/)).toBeVisible();
      expect(await leerBorradores(page)).toEqual([fila]);
      await comprobarEfectos(consultar, datos);
    }
    expect(envios).toHaveLength(0);
  });
}

test('el ticket durable sobrevive al corte entre escrituras y sincroniza una vez tras reiniciar', async ({
  page, context, playwright, baseURL, poolComercial, consultar,
}) => {
  const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, 'cola');
  await pausarCafe(page, datos);
  await (await revisarCafe(page)).click();
  const cobro = await abrirCobro(page, 26);
  await context.setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await page.evaluate(() => {
    const agregar = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (venta) {
      if (this.name !== 'ventas_pendientes') return agregar.apply(this, arguments);
      IDBObjectStore.prototype.add = agregar;
      window.solicitudOriginal = venta.payload;
      throw new DOMException('Sin cuota para el ticket', 'QuotaExceededError');
    };
    const poner = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (fila) {
      if (this.name === 'borradores' && fila.estado === 'en_revision' && !window.claveOriginal) {
        window.claveOriginal = fila.intento.claveVenta;
        throw new Error('Vínculo interrumpido');
      }
      const solicitud = poner.apply(this, arguments);
      if (this.name === 'borradores' && fila.estado === 'transferido') {
        solicitud.addEventListener('success', () => this.transaction.abort());
      }
      return solicitud;
    };
  });
  const confirmar = cobro.getByRole('button', { name: 'Confirmar Cobro (EFECTIVO)' });
  await confirmar.click();
  await expect(cobro.getByText(/Vínculo interrumpido/)).toBeVisible();
  expect((await leerBorradores(page))[0].estado).toBe('reanudado');
  expect(await leerBorradores(page, true)).toEqual([]);
  expect(await page.evaluate(() => window.solicitudOriginal)).toBeUndefined();
  await confirmar.click();
  await expect(cobro.getByText(/Sin cuota para el ticket/)).toBeVisible();
  await expect(cobro.getByLabel(/Descuento Ticket/)).toBeDisabled();
  const original = await page.evaluate(() => window.solicitudOriginal);
  expect(original.claveVenta).toBe(await page.evaluate(() => window.claveOriginal));
  expect((await leerBorradores(page))[0].intento.claveVenta).toBe(original.claveVenta);
  expect(await leerBorradores(page, true)).toEqual([]);
  await page.evaluate(() => {
    const agregar = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (venta) {
      if (this.name !== 'ventas_pendientes') return agregar.apply(this, arguments);
      IDBObjectStore.prototype.add = agregar;
      agregar.call(this, venta);
      throw new Error('Confirmación local perdida');
    };
  });
  await cobro.getByRole('button', { name: 'Reintentar guardado local' }).click();
  await expect(cobro.getByText(/Confirmación local perdida/)).toBeVisible();
  const [sinRespuesta] = await leerBorradores(page, true);
  expect(sinRespuesta).toMatchObject({ claveVenta: original.claveVenta, payload: original, estado: 'pendiente' });
  await comprobarEfectos(consultar, datos);
  await cobro.getByRole('button', { name: 'Reintentar guardado local' }).click();
  await expect(cobro).toBeHidden();
  const ticket = sinRespuesta;
  expect(await leerBorradores(page, true)).toEqual([ticket]);
  expect(ticket).toMatchObject({ estado: 'pendiente', payload: { montoEfectivo: 26, origen_offline: true } });
  expect(await leerBorradores(page)).toMatchObject([{
    estado: 'en_revision', intento: { via: 'cola', claveVenta: ticket.claveVenta },
  }]);
  await comprobarEfectos(consultar, datos);
  const nueva = await context.newPage();
  await page.close();
  const barrera = Promise.withResolvers();
  const envios = [];
  await nueva.route('**/caja/pos', async ruta => {
    if (ruta.request().headers()['next-action']) {
      envios.push(ruta.request());
      await barrera.promise;
    }
    await ruta.continue();
  });
  try {
    await context.setOffline(false);
    await nueva.goto('/caja/pos');
    await expect.poll(async () => (await leerBorradores(nueva))[0]).toMatchObject({
      estado: 'transferido', contenido: null, intento: { claveVenta: ticket.claveVenta },
    });
    expect(await leerBorradores(nueva, true)).toEqual([ticket]);
    await expect(nueva.getByRole('button', { name: 'Ventas en espera (0)', exact: true })).toBeEnabled();
    await nueva.getByText('Ver tickets locales', { exact: true }).click();
    await expect(nueva.getByText(`${ticket.claveVenta.slice(0, 8)} · Turno #${datos.turno.id} · Pendiente`,
      { exact: true })).toBeVisible();
    const arqueo = await abrirArqueo(nueva, datos.turno);
    await expect(arqueo.getByText(/ventas locales sin confirmar/)).toBeVisible();
    await expect(arqueo.getByText(/Cobro en revisión|Pedidos en espera/)).toHaveCount(0);
    await arqueo.getByLabel(/Efectivo Físico Real Contado/).fill('126');
    await arqueo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
    await expect(arqueo.getByRole('button', { name: 'Cerrar modal' })).toBeEnabled();
    expect(await consultar('SELECT estado FROM cajas WHERE id = $1', [datos.turno.id])).toEqual([{ estado: 'abierta' }]);
    await arqueo.getByRole('button', { name: 'Cerrar modal' }).click();
  } finally {
    barrera.resolve();
  }
  await expect.poll(async () => (await leerBorradores(nueva, true))[0]).toMatchObject({
    ...ticket, estado: 'sincronizada', movimientoId: expect.anything(),
  });
  expect(envios).toHaveLength(1);
  await comprobarEfectos(consultar, datos, ticket.claveVenta);
});

test('un pedido bloquea el arqueo ciego hasta su descarte individual, sin efectos de venta', async ({
  page, playwright, baseURL, poolComercial, consultar,
}) => {
  const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, 'cierre');
  await pausarCafe(page, datos);
  const [original] = await leerBorradores(page);
  const arqueo = await abrirArqueo(page, datos.turno);
  const efectivo = arqueo.getByLabel(/Efectivo Físico Real Contado/);
  await expect(efectivo).toHaveValue('');
  await expect(arqueo.getByText(/Pedidos en espera \(1\)/)).toBeVisible();
  await expect(arqueo.getByText(/Mesa 6|efectivo esperado|Bs\s*(26|100)[.,]00/i)).toHaveCount(0);
  const envios = [];
  page.on('request', r => { if (r.headers()['next-action']) envios.push(r); });
  await efectivo.fill('100');
  await arqueo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
  await expect(page.getByText(/Hay pedidos en espera/)).toBeVisible();
  expect(envios).toHaveLength(0);
  expect(await leerBorradores(page)).toEqual([original]);
  await arqueo.getByRole('button', { name: 'Cerrar modal' }).click();
  await page.getByRole('button', { name: 'Ventas en espera (1)', exact: true }).click();
  await page.getByRole('dialog', { name: 'Ventas en espera' }).getByRole('button', { name: 'Descartar', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar descarte' }).click();
  await expect.poll(async () => (await leerBorradores(page))[0].estado).toBe('descartado');
  await page.getByRole('dialog', { name: 'Ventas en espera' }).getByRole('button', { name: 'Cerrar', exact: true }).click();
  await comprobarEfectos(consultar, datos);
  expect(await leerBorradores(page, true)).toEqual([]);
  const cierre = await abrirArqueo(page, datos.turno);
  await cierre.getByLabel(/Efectivo Físico Real Contado/).fill('100');
  await cierre.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
  await expect.poll(() => consultar('SELECT estado FROM cajas WHERE id = $1', [datos.turno.id]))
    .toEqual([{ estado: 'cerrada' }]);
  expect(envios).toHaveLength(1);
  await comprobarEfectos(consultar, datos);
});

test('un cambio de apertura con el mismo ID invalida el pedido y una sesión ajena no puede retomarlo', async ({
  page, context, playwright, baseURL, poolComercial, consultar,
}) => {
  const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, 'sesion');
  await pausarCafe(page, datos);
  await (await revisarCafe(page)).click();
  const cobro = await abrirCobro(page, 26);
  const [antes] = await leerBorradores(page);
  // Simular únicamente la respuesta posterior a la reapertura autorizada
  // de 02.02. No se altera el turno ni se otorgan permisos en la base.
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const respuesta = await original(...args);
      if (args[0] !== '/api/caja' || !respuesta.ok) return respuesta;
      const datos = await respuesta.json();
      datos.cajaAbierta.veces_reabierta++;
      return Response.json(datos);
    };
    window.dispatchEvent(new Event('focus'));
  });
  await expect(cobro).toBeHidden();
  await expect(page.getByText('El carrito está vacío')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ventas en espera (0)', exact: true })).toBeEnabled();
  await expect(page.getByText('Mesa 6')).toHaveCount(0);
  expect(await leerBorradores(page)).toEqual([antes]);

  await context.clearCookies({ name: 'pos_session' });
  await page.reload();
  await page.getByLabel('Selecciona tu Usuario').selectOption({ label: 'Cajero E2E' });
  await page.getByLabel('PIN / Contraseña').fill(process.env.POS_E2E_PIN);
  await page.getByRole('button', { name: 'Ingresar a Caja' }).click();
  await abrirTurnoEnEstacion(page, estacion);
  await page.getByRole('button', { name: 'Ventas en espera (0)', exact: true }).click();
  const lista = page.getByRole('dialog', { name: 'Ventas en espera' });
  await expect(lista.getByText('Todavía no hay borradores en espera.')).toBeVisible();
  await expect(lista.getByRole('button', { name: 'Recuperar' })).toHaveCount(0);
  await expect(lista.getByText('Mesa 6')).toHaveCount(0);
  expect(await leerBorradores(page)).toEqual([antes]);
  await comprobarEfectos(consultar, datos);
});

test('el origen y el negocio aíslan borradores aunque coincidan los demás datos del ámbito', async ({
  page, context, playwright, baseURL, poolComercial, consultar,
}) => {
  const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, 'negocio');
  await pausarCafe(page, datos);
  const [propio] = await leerBorradores(page);
  const otroNegocio = new URL(baseURL);
  otroNegocio.hostname = 'cafeteria.localhost';
  const otra = await context.newPage();
  const respuesta = await otra.goto(new URL('/caja/pos', otroNegocio).href);
  expect(respuesta.ok()).toBe(true);
  expect(new URL(otra.url()).origin).toBe(otroNegocio.origin);
  const login = await apiNavegador(otra, '/api/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accion: 'login', nombreUsuario: 'propietario e2e', pin: process.env.POS_E2E_CLAVE }),
  });
  expect(login.status).toBe(200);
  const tenantAjeno = login.datos.usuario.tenantId;
  expect(tenantAjeno).toBe(process.env.POS_E2E_TENANT_ID);
  expect(tenantAjeno).not.toBe(propio.ambito.tenantId);
  await otra.reload();
  await expect(otra.getByText('Mesa 6')).toHaveCount(0);
  expect(await otra.evaluate(async () => (await indexedDB.databases()).map(db => db.name)))
    .not.toContain('pos-espera-v1');

  // Una fila ajena dentro del origen actual también debe quedar excluida.
  const ajeno = {
    ...propio, id: await page.evaluate(() => crypto.randomUUID()),
    ambito: { ...propio.ambito, tenantId: tenantAjeno },
  };
  await escribirFilaSintetica(page, ajeno);
  await page.reload();
  await page.getByRole('button', { name: 'Ventas en espera (1)', exact: true }).click();
  const lista = page.getByRole('dialog', { name: 'Ventas en espera' });
  await expect(lista.getByText('Mesa 6')).toBeVisible();
  await expect(lista.getByText(`Pedido ${ajeno.id.slice(0, 8)}`)).toHaveCount(0);
  await expect(lista.getByRole('button', { name: 'Recuperar' })).toHaveCount(1);
  await expect(lista.getByRole('button', { name: 'Descartar', exact: true })).toHaveCount(1);
  expect(await leerBorradores(page)).toEqual(expect.arrayContaining([propio, ajeno]));
  await comprobarEfectos(consultar, datos);
});

test('una fila local corrupta se oculta, preserva el borrador sano y bloquea el cierre', async ({
  page, playwright, baseURL, poolComercial, consultar,
}) => {
  const datos = await abrirEstacion({ page, playwright, baseURL, poolComercial, consultar }, 'corrupto');
  await pausarCafe(page, datos);
  const [sano] = await leerBorradores(page);
  const corrupto = {
    ...sano, id: await page.evaluate(() => crypto.randomUUID()),
    contenido: { ...sano.contenido, lineas: [{ ...sano.contenido.lineas[0], cantidad: 0 }] },
  };
  await escribirFilaSintetica(page, corrupto);
  await page.reload();
  await page.getByRole('button', { name: 'Ventas en espera (1)', exact: true }).click();
  const lista = page.getByRole('dialog', { name: 'Ventas en espera' });
  await expect(lista.getByText('Mesa 6')).toBeVisible();
  await expect(lista.getByText(`Pedido ${corrupto.id.slice(0, 8)}`)).toHaveCount(0);
  await expect(lista.getByRole('button', { name: 'Recuperar' })).toHaveCount(1);
  expect(await leerBorradores(page)).toEqual(expect.arrayContaining([sano, corrupto]));
  await lista.getByRole('button', { name: 'Descartar', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar descarte' }).click();
  await expect(lista.getByText('Mesa 6')).toHaveCount(0);
  await lista.getByRole('button', { name: 'Cerrar', exact: true }).click();

  const arqueo = await abrirArqueo(page, datos.turno);
  const envios = [];
  page.on('request', r => { if (r.headers()['next-action']) envios.push(r); });
  await arqueo.getByLabel(/Efectivo Físico Real Contado/).fill('100');
  await arqueo.getByRole('button', { name: 'Declarar Efectivo y Cerrar Caja' }).click();
  await expect(page.getByText(/Hay datos de espera sin verificar/)).toBeVisible();
  expect(envios).toHaveLength(0);
  expect(await consultar('SELECT estado FROM cajas WHERE id = $1', [datos.turno.id])).toEqual([{ estado: 'abierta' }]);
  expect((await leerBorradores(page)).find(fila => fila.id === corrupto.id)).toEqual(corrupto);
  await comprobarEfectos(consultar, datos);
});
