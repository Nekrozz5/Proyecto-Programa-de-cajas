const { execFile } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { Pool } = require('pg');
const { obtenerSslDesdeEntorno, cerrarPoolsPostgres } = require('../../database/postgres');
const { autorizarRecuperacion } = require('../../scripts/autorizar-recuperacion');
const { ejecutarPgDump, prepararConexion } = require('../../scripts/backup-postgres');
const { copiarAlCorte, cotejarInventario } = require('../../scripts/recovery-snapshot');
const { escenarios } = require('./helpers/datos-comerciales');
const { test, expect, productos, vender, consultarStock } = require('./helpers/ciclo-comercial');

test.use({ escenario: 'recuperacion' });

let incidente;
let antiguedad;
let origen;

test.beforeAll(async ({ playwright }) => {
  const origenUrl = process.env.POS_E2E_ORIGEN_RECUPERACION;
  const destinoUrl = JSON.parse(process.env.TENANT_DATABASE_URLS_JSON)[escenarios.recuperacion];
  const nombres = [origenUrl, destinoUrl].map(url => new URL(url).pathname);
  const prefijo = nombres[0].match(/^\/(pos_f3_[a-f0-9]{20}_)\d+$/)?.[1];
  if (!prefijo || nombres[0] === nombres[1] || !new RegExp('^/' + prefijo + '\\d+$').test(nombres[1])) {
    throw new Error('Este ensayo requiere dos bases distintas del mismo lote sintético.');
  }
  const pool = connectionString => new Pool({ connectionString, max: 2, ssl: obtenerSslDesdeEntorno() });
  origen = pool(origenUrl);
  const destino = pool(destinoUrl);
  const controlUrl = new URL(process.env.CONTROL_DATABASE_URL);
  expect(controlUrl.pathname).toBe('/' + prefijo + '0');
  const control = pool(controlUrl.href);
  const dir = await mkdtemp(join(tmpdir(), 'pos-e2e-restore-'));
  try {
    const archivo = join(dir, 'copia.dump');
    const salida = await prepararConexion(origenUrl, dir);
    expect('/' + salida.database).toBe(nombres[0]);
    const metadata = await copiarAlCorte(origen, false, async snapshot => {
      // Una segunda conexión confirma un cambio después del corte y ANTES de arrancar pg_dump.
      const cambio = await origen.query('UPDATE productos SET precio=precio+1 WHERE nombre=$1', [productos.efectivo.nombre]);
      expect(cambio.rowCount).toBe(1);
      await ejecutarPgDump(archivo, salida.env, salida.datosSensibles, snapshot);
    });
    const { rows: [reloj] } = await origen.query('SELECT clock_timestamp() AS ahora');
    antiguedad = reloj.ahora.getTime() - Date.parse(metadata.corte);
    incidente = Date.now();
    const entrada = await prepararConexion(destinoUrl, await mkdtemp(join(dir, 'destino-')));
    expect('/' + entrada.database).toBe(nombres[1]);
    const { rows: [base] } = await destino.query(`SELECT current_database() AS nombre,
      to_regclass('public.control_tenants') IS NULL AND to_regclass('public.usuarios') IS NULL AS vacia`);
    expect(base).toEqual({ nombre: entrada.database, vacia: true });
    await promisify(execFile)('pg_restore', ['--dbname', entrada.database, '--single-transaction',
      '--no-password', '--no-owner', '--no-privileges', '--exit-on-error', archivo], { env: entrada.env });
    const cliente = await destino.connect();
    try {
      await cliente.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await cotejarInventario(cliente, metadata, 'v30');
    } finally {
      await cliente.query('ROLLBACK');
      cliente.release();
    }
    const slug = escenarios.recuperacion;
    const host = slug + '.localhost:' + process.env.POS_E2E_BOUND_PORT;
    const api = await playwright.request.newContext({
      baseURL: 'http://127.0.0.1:' + process.env.POS_E2E_BOUND_PORT,
      extraHTTPHeaders: { host, origin: 'http://' + host },
    });
    try {
      const login = await api.post('/api/auth', {
        data: { accion: 'login', nombreUsuario: 'propietario e2e', pin: process.env.POS_E2E_CLAVE },
      });
      expect(login.status()).toBe(503);
      expect(login.headers()['set-cookie']).toBeUndefined();
    } finally {
      await api.dispose();
    }
    const pausa = await control.query(`UPDATE control_tenants SET estado='suspendido', schema_version=30
      WHERE slug=$1 AND database_name=$2 AND estado='activo'`, [slug, salida.database]);
    expect(pausa.rowCount).toBe(1);
    const aplicar = () => autorizarRecuperacion([slug, entrada.database, '--apply']);
    await expect(aplicar()).rejects.toThrow(/diferencias/);
    const { rows: [vigente] } = await origen.query('SELECT precio FROM productos WHERE nombre=$1', [productos.efectivo.nombre]);
    await destino.query('UPDATE productos SET precio=$1 WHERE nombre=$2', [vigente.precio, productos.efectivo.nombre]);
    expect(await aplicar()).toMatchObject({ aplicado: true, estado: 'suspendido' });
    const activar = await control.query(`UPDATE control_tenants SET estado='activo'
      WHERE slug=$1 AND database_name=$2 AND estado='suspendido'`, [slug, entrada.database]);
    expect(activar.rowCount).toBe(1);
    const anterior = await playwright.request.newContext({
      baseURL: 'http://127.0.0.1:' + process.env.POS_E2E_BOUND_PORT,
      extraHTTPHeaders: { host, cookie: 'pos_session=anterior' },
    });
    try {
      const arranque = await anterior.get('/api/caja');
      expect(arranque.status()).toBe(200);
      expect((await arranque.json()).usuarioSesion).toBeNull();
    } finally {
      await anterior.dispose();
    }
  } finally {
    await cerrarPoolsPostgres();
    await control.end();
    await destino.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test.afterAll(async () => { await origen?.end(); });

test('el POS reabre tras conciliar el cambio de precio y cobra solo en la copia', async ({ page, turno, consultar }) => {
  expect(turno.estado).toBe('abierta');
  const producto = { ...productos.efectivo, precio: productos.efectivo.precio + 1 };
  const id = await vender(page, producto, 'efectivo');
  const [pago] = await consultar('SELECT monto FROM movimientos_pagos WHERE movimiento_id=$1', [id]);
  expect(Number(pago.monto)).toBe(producto.precio);
  expect(Number(await consultarStock(consultar, producto))).toBe(producto.stock - 1);
  const { rows: [anterior] } = await origen.query(`SELECT precio, (SELECT count(*)::int FROM movimientos) AS ventas
    FROM productos WHERE nombre=$1`, [producto.nombre]);
  expect(Number(anterior.precio)).toBe(producto.precio);
  expect(anterior.ventas).toBe(0);
  const rto = Date.now() - incidente;
  const rpo = antiguedad;
  console.log(JSON.stringify({ evento: 'reapertura_pos', rto_ms: rto, rpo_ms: rpo, cambios_posteriores: 1 }));
  expect(rpo).toBeGreaterThanOrEqual(0);
  expect(rpo).toBeLessThanOrEqual(5 * 60_000);
  expect(rto).toBeLessThanOrEqual(15 * 60_000);
});
