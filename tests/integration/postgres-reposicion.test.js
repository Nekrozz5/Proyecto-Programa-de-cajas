const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant, enTransaccion, getQuery, allQuery, runQuery } = require('../../server/repositories/db');
const inventario = require('../../server/repositories/inventario.repo');
const catalogo = require('../../server/repositories/catalogo.repo');
const cajas = require('../../server/repositories/cajas.repo');
const ventas = require('../../server/repositories/ventas.repo');
const { obtenerSemaforoReposicion } = require('../../server/repositories/analiticas.repo');
const { contarAvisos, detalleAviso, reconciliarAlertasStock } = require('../../server/repositories/avisos.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL temporal', timeout: 60_000 };

async function preparar(pool, slug, tenantId) {
    await ejecutarMigracionesEnPool(pool);
    const contexto = contextoOperativo(pool, slug, tenantId);
    const { rows: [admin] } = await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Administración', 'admin', '', 'admin')
        RETURNING id, rol, tenant_id AS "tenantId"`, [contexto.tenantId]);
    return { contexto, admin, vista: `${admin.tenantId}:${admin.id}` };
}

function prueba(nombre, ejecutar) {
    test(nombre, opciones, () => conBasesPostgres(['local'], async ({ local }) => {
        const datos = await preparar(local, 'local');
        return ejecutarConContextoTenant(datos.contexto, () => ejecutar(datos));
    }));
}

const episodios = id => allQuery(`
    SELECT id, abierto_en, resuelto_en FROM avisos
    WHERE origen = 'stock' AND insumo_id = $1 ORDER BY id`, [id]);
const saldo = async id => (await getQuery('SELECT stock_actual FROM insumos WHERE id = $1', [id])).stock_actual;

async function prepararReventa(admin, insumoId) {
    const { id: productoId } = await catalogo.crearProductoConInsumos({
        nombre: 'Reventa', precio: 8, tipoComposicion: 'unitario', insumoUnitarioId: insumoId
    });
    const cajaFisica = await cajas.crearCajaFisica('Caja para reposición', admin.id);
    const cajaId = await cajas.abrirCaja(admin.id, 0, cajaFisica);
    return (cantidad, claveVenta, opcionesExtra = {}) => ventas.registrarVentaCompleta({
        cajaId, usuarioId: admin.id, metodoPago: 'qr', items: [{ productoId, cantidad }],
        opcionesExtra: { ...opcionesExtra, claveVenta }
    });
}

prueba('8, 5, 4, 3, 9, 2 producen dos episodios, una recuperación y una sola existencia de reventa', async ({ admin, vista }) => {
    const id = await inventario.crearInsumo('Agua física', 'unidades', 8, 2, 5);
    const vender = await prepararReventa(admin, id);
    assert.equal(await saldo(id), 8);
    assert.deepEqual(await episodios(id), []);
    assert.equal((await obtenerSemaforoReposicion()).totalItems, 0);

    const clavePrimera = randomUUID();
    const primera = await vender(3, clavePrimera);
    assert.equal(await saldo(id), 5);
    assert.deepEqual((await obtenerSemaforoReposicion()).items.map(i => [i.insumo_id, i.stock_actual]), [[Number(id), 5]]);
    const [ep1] = await episodios(id);
    assert.equal(ep1.resuelto_en, null);

    await inventario.registrarMermaInsumo(id, 1, 'Envase roto', admin.id);
    assert.equal(await saldo(id), 4);
    await inventario.ajustarStockPorConteo(id, { sueltosBase: 3, motivo: 'Conteo físico' }, admin.id);
    assert.equal(await saldo(id), 3);
    assert.deepEqual(await episodios(id), [ep1]);
    assert.deepEqual((await detalleAviso(admin, { vista, id: ep1.id })).aviso.stock, {
        nombre: 'Agua física', existencia: 3, unidad: 'unidades', minimo: 5,
        enMinimo: true, negativo: false, causa: 'venta'
    });

    await inventario.registrarCompraInsumo(id, 6, 12);
    assert.equal(await saldo(id), 9);
    const [resuelto] = await episodios(id);
    assert.equal(resuelto.id, ep1.id);
    assert.ok(resuelto.resuelto_en instanceof Date);
    assert.equal((await contarAvisos(admin)).activos, 0);

    const claveSegunda = randomUUID();
    const segunda = await vender(7, claveSegunda);
    assert.equal(await saldo(id), 2);
    const historial = await episodios(id);
    assert.equal(historial.length, 2);
    assert.deepEqual(historial[0], resuelto);
    assert.equal(historial[1].resuelto_en, null);
    assert.deepEqual(await contarAvisos(admin), { vista, activos: 1, pendientes: 1 });

    for (let intento = 0; intento < 2; intento++) {
        assert.equal((await vender(3, clavePrimera)).movimientoId, primera.movimientoId);
        assert.equal((await vender(7, claveSegunda)).movimientoId, segunda.movimientoId);
        assert.deepEqual(await reconciliarAlertasStock(admin, { vista }),
            { vista, revisados: 1, abiertos: 0, resueltos: 0, siguiente: null });
    }
    assert.equal(await saldo(id), 2);
    assert.deepEqual(await episodios(id), historial);
    assert.deepEqual(await allQuery("SELECT cantidad FROM movimientos_insumos WHERE insumo_id = $1 AND tipo = 'consumo_venta' ORDER BY id", [id]),
        [{ cantidad: 3 }, { cantidad: 7 }]);

    await ventas.anularMovimientoConPermiso(admin.id, segunda.movimientoId, 'Anulación de prueba');
    assert.equal(await saldo(id), 9);
    await assert.rejects(ventas.anularMovimientoConPermiso(admin.id, segunda.movimientoId, 'Anulación repetida'), /ya fue anulado/);
    assert.equal(await saldo(id), 9);
    assert.equal((await contarAvisos(admin)).activos, 0);
    assert.equal((await episodios(id)).length, 2);
});

prueba('la corrección de compra usa el saldo final y una merma concurrente conserva la apertura', async ({ admin, vista }) => {
    const id = await inventario.crearInsumo('Harina', 'kg', 2, 2, 5);
    const compra = await inventario.registrarCompraInsumo(id, 6, 12);
    const entrada = { insumoId: id, compraId: compra.compraId, cantidadNueva: 3, costoNuevo: 6, motivo: 'Cantidad correcta' };
    const corregida = await inventario.corregirCompraInsumo(entrada);
    assert.equal(await saldo(id), 5);
    const [abierto] = await episodios(id);
    assert.equal((await detalleAviso(admin, { vista, id: abierto.id })).aviso.stock.causa, 'correccion');
    await assert.rejects(inventario.corregirCompraInsumo(entrada), /ya fue corregida/);
    await inventario.corregirCompraInsumo({ ...entrada, compraId: corregida.compraReemplazoId, cantidadNueva: 2 });
    assert.equal(await saldo(id), 4);
    assert.deepEqual(await episodios(id), [abierto]);

    await inventario.registrarCompraInsumo(id, 2, 4);
    assert.equal(await saldo(id), 6);
    const mermas = await Promise.all([
        inventario.registrarMermaInsumo(id, 2, 'Primera pérdida', admin.id),
        inventario.registrarMermaInsumo(id, 2, 'Segunda pérdida', admin.id)
    ]);
    assert.deepEqual(mermas.map(m => m.stockRestante).sort((a, b) => a - b), [2, 4]);
    const historial = await episodios(id);
    assert.equal(historial.length, 2);
    assert.ok(historial[0].resuelto_en instanceof Date);
    assert.equal(historial[1].resuelto_en, null);
    assert.equal((await detalleAviso(admin, { vista, id: historial[1].id })).aviso.stock.causa, 'merma');
});

prueba('el fallo al guardar el aviso revierte saldo, Kardex y ticket; una venta offline puede abrir con déficit', async ({ admin, vista }) => {
    const id = await inventario.crearInsumo('Botella', 'unidades', 1, 2, 0);
    const vender = await prepararReventa(admin, id);
    const clave = randomUUID();
    const offline = { origen_offline: true, created_at: new Date().toISOString() };
    await assert.rejects(enTransaccion(async () => {
        await runQuery(`ALTER TABLE avisos ADD CONSTRAINT fallo_aviso_prueba CHECK (origen <> 'stock') NOT VALID`);
        await vender(3, clave, offline);
    }), { code: '23514', constraint: 'fallo_aviso_prueba' });
    assert.equal(await saldo(id), 1);
    assert.deepEqual(await episodios(id), []);
    assert.deepEqual(await allQuery('SELECT id FROM movimientos'), []);
    assert.deepEqual(await allQuery("SELECT tipo FROM movimientos_insumos WHERE insumo_id = $1", [id]),
        [{ tipo: 'inventario_inicial' }]);

    const venta = await vender(3, clave, offline);
    assert.equal((await vender(3, clave, offline)).movimientoId, venta.movimientoId);
    assert.equal(await saldo(id), -2);
    const historial = await episodios(id);
    assert.equal(historial.length, 1);
    assert.deepEqual((await detalleAviso(admin, { vista, id: historial[0].id })).aviso.stock, {
        nombre: 'Botella', existencia: -2, unidad: 'unidades', minimo: 0,
        enMinimo: true, negativo: true, causa: 'venta'
    });
    assert.deepEqual(await allQuery(`
        SELECT tipo, cantidad FROM movimientos_insumos WHERE movimiento_id = $1 ORDER BY id`, [venta.movimientoId]),
    [{ tipo: 'consumo_venta', cantidad: 3 }, { tipo: 'ajuste_offline', cantidad: 0 }]);
});

prueba('la reconciliación concurrente recupera un déficit previo y cierra una recuperación omitida', async ({ admin, vista }) => {
    const { id } = await getQuery(`
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, stock_seguridad)
        VALUES ('Café', 'kg', -0.0001, 0) RETURNING id`);
    const resultados = await Promise.all([
        reconciliarAlertasStock(admin, { vista }),
        reconciliarAlertasStock(admin, { vista })
    ]);
    assert.deepEqual(resultados.map(r => r.abiertos).sort(), [0, 1]);
    const [abierto] = await episodios(id);
    assert.deepEqual((await detalleAviso(admin, { vista, id: abierto.id })).aviso.stock, {
        nombre: 'Café', existencia: -0.0001, unidad: 'kg', minimo: 0,
        enMinimo: true, negativo: true, causa: 'reconciliacion'
    });

    await runQuery('UPDATE insumos SET stock_actual = 1 WHERE id = $1', [id]);
    assert.deepEqual(await reconciliarAlertasStock(admin, { vista }),
        { vista, revisados: 1, abiertos: 0, resueltos: 1, siguiente: null });
    assert.deepEqual(await reconciliarAlertasStock(admin, { vista }),
        { vista, revisados: 0, abiertos: 0, resueltos: 0, siguiente: null });
    const [resuelto] = await episodios(id);
    assert.ok(resuelto.resuelto_en instanceof Date);
    assert.equal(resuelto.id, abierto.id);
    await inventario.actualizarInsumo(id, { stockSeguridad: 1 }, admin.id);
    const [, nuevo] = await episodios(id);
    assert.equal((await detalleAviso(admin, { vista, id: nuevo.id })).aviso.stock.causa, 'minimo');
    await inventario.eliminarInsumo(id, 'Fin de catálogo', admin.id);
    assert.ok((await episodios(id))[1].resuelto_en instanceof Date);
    await assert.rejects(detalleAviso(admin, { vista, id: nuevo.id }), { status: 404 });
});

prueba('la reconciliación pagina en orden, reintenta páginas y revierte el lote ante un fallo', async ({ admin, vista }) => {
    await runQuery(`
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, stock_seguridad)
        SELECT 'Insumo ' || n, 'kg', 5, 5 FROM generate_series(1, 51) n`);
    await assert.rejects(enTransaccion(async () => {
        await runQuery('ALTER TABLE avisos ADD CONSTRAINT fallo_lote_prueba CHECK (insumo_id <> 2) NOT VALID');
        await reconciliarAlertasStock(admin, { vista });
    }), { code: '23514', constraint: 'fallo_lote_prueba' });
    assert.equal((await contarAvisos(admin)).activos, 0);
    assert.deepEqual(await reconciliarAlertasStock(admin, { vista }),
        { vista, revisados: 50, abiertos: 50, resueltos: 0, siguiente: '50' });
    assert.deepEqual(await reconciliarAlertasStock(admin, { vista, despuesDe: '50' }),
        { vista, revisados: 1, abiertos: 1, resueltos: 0, siguiente: null });
    assert.deepEqual(await reconciliarAlertasStock(admin, { vista, despuesDe: '50' }),
        { vista, revisados: 1, abiertos: 0, resueltos: 0, siguiente: null });
    assert.equal((await contarAvisos(admin)).activos, 51);
});

test('la acción de reposición verifica la sesión, el rol y la vista del negocio', opciones, async t => {
    const { reconciliarAlertasStockAction } = await import('../../server/actions/reposicion.actions.js');
    const { contarAvisosAction, detalleAvisoAction } = await import('../../server/actions/avisos.actions.js');
    const anteriores = ['SESSION_SECRET', 'TENANCY_MODE'].map(k => [k, process.env[k]]);
    t.after(() => {
        for (const [k, valor] of anteriores) {
            if (valor === undefined) delete process.env[k];
            else process.env[k] = valor;
        }
    });
    process.env.SESSION_SECRET = randomUUID();
    process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
    let token;
    t.mock.method(require('next/headers'), 'cookies', async () => ({
        get: nombre => nombre === 'pos_session' && token ? { value: token } : undefined
    }));
    await conBasesPostgres(['control', 'norte', 'sur'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ norte: plan.norte.url, sur: plan.sur.url });
        await ejecutarMigracionesControl();
        const admins = {};
        for (const slug of ['norte', 'sur']) {
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: plan[slug].base });
            admins[slug] = (await preparar(pools[slug], slug, tenant.tenant_id)).admin;
            const creado = await pools[slug].query(`
                INSERT INTO insumos (nombre, unidad_medida, stock_actual, stock_seguridad)
                VALUES ($1, 'kg', $2, 5) RETURNING id`, [slug, slug === 'norte' ? 4 : -2]);
            assert.equal(creado.rows[0].id, '1');
        }

        assert.equal((await reconciliarAlertasStockAction({})).status, 401);
        const { rows: [cajero] } = await pools.norte.query(`
            INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, 'Caja', 'caja', '', 'user') RETURNING id, rol, tenant_id AS "tenantId"`, [admins.norte.tenantId]);
        await pools.norte.query(`
            INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
            VALUES ($1, 'Caja', 'prueba', 'activo', $2)`, [admins.norte.tenantId, admins.norte.id]);
        token = await crearTokenSesion({ ...cajero, nombre: 'Caja', deviceId: 1 });
        assert.equal((await reconciliarAlertasStockAction({})).status, 403);

        token = await crearTokenSesion({ ...admins.norte, nombre: 'Administración' });
        const { vista: norte } = (await contarAvisosAction()).data;
        assert.equal((await reconciliarAlertasStockAction({ vista: norte, despuesDe: '-1' })).status, 400);
        assert.equal((await reconciliarAlertasStockAction({ vista: norte, tenantId: admins.sur.tenantId })).status, 400);
        assert.equal((await contarAvisosAction()).data.activos, 0);
        assert.equal((await reconciliarAlertasStockAction({ vista: norte })).data.abiertos, 1);

        token = await crearTokenSesion({ ...admins.sur, nombre: 'Administración' });
        const { vista: sur } = (await contarAvisosAction()).data;
        assert.equal((await reconciliarAlertasStockAction({ vista: norte })).status, 409);
        assert.equal((await contarAvisosAction()).data.activos, 0);
        assert.equal((await reconciliarAlertasStockAction({ vista: sur })).data.abiertos, 1);
        assert.equal((await detalleAvisoAction({ vista: norte, id: '1' })).status, 409);
        const { aviso } = (await detalleAvisoAction({ vista: sur, id: '1' })).data;
        assert.deepEqual([aviso.objeto.id, aviso.stock.nombre, aviso.stock.existencia], ['1', 'sur', -2]);
    });
});
