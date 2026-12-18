const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { VERSION_VIGENTE, prepararVersion, verificarHistorial, insertarCompra } = require('../fixtures/migrations');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery, allQuery, runQuery } = require('../../server/repositories/db');
const {
    crearOrden, listarOrdenes, obtenerOrden, emitirOrden, recibirOrden, cancelarOrden
} = require('../../server/repositories/ordenes.repo');

async function preparar(pool) {
    await ejecutarMigracionesEnPool(pool);
    const contexto = contextoOperativo(pool);
    const actor = { tenantId: contexto.tenantId };
    await ejecutarConContextoTenant(contexto, async () => {
        actor.id = (await runQuery(`
            INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, 'Compras', 'compras', '', 'admin') RETURNING id`, [actor.tenantId])).lastID;
        await runQuery(`INSERT INTO insumos (nombre, unidad_medida) VALUES ('Té', 'gramos'), ('Leche', 'ml')`);
        await runQuery(`INSERT INTO presentaciones_stock (insumo_id, nombre, cantidad_base)
                        VALUES (1, 'Caja', 12), (2, 'Botella', 500)`);
    });
    return { contexto, actor };
}

function pedido() {
    return {
        referencia: randomUUID(), proveedorNombre: 'Distribuidora', proveedorNit: '00123',
        lineas: [{ insumoId: 1, presentacionId: 1, cantidad: 10, precioAcordado: '24.00' }]
    };
}

function entrega(referencia, cantidad, costoTotal) {
    return { referencia, clave: randomUUID(), linea: 1, presentacionId: 1, cantidad, costoTotal };
}

function saldos(orden) {
    return orden.lineas.map(l => [l.pedido, l.recibido, l.pendiente, l.cancelado]);
}

function fisico() {
    return getQuery(`SELECT stock_actual, costo_por_unidad,
        (SELECT count(*)::int FROM movimientos_insumos WHERE tipo = 'compra') AS compras,
        (SELECT count(*)::int FROM movimientos) AS caja
        FROM insumos WHERE id = 1`);
}

function prueba(nombre, ejecutar) {
    test(nombre, () => conBasesPostgres(['operativa'], async ({ operativa }) => {
        const { contexto, actor } = await preparar(operativa);
        return ejecutarConContextoTenant(contexto, () => ejecutar(actor));
    }));
}

test(`v20 a v${VERSION_VIGENTE} conserva compra e historial, revierte el DDL al fallar y admite reaplicación`, () =>
    conBasesPostgres(['base'], async ({ base }) => {
        const historial = await prepararVersion(base, 20);
        const compra = await insertarCompra(base);
        await assert.rejects(ejecutarMigracionesEnPool(base, () => { throw new Error('Interrupción'); }), /Interrupción/);
        assert.deepEqual(await verificarHistorial(base, 20), historial);
        assert.equal((await base.query("SELECT to_regclass('ordenes_compra') AS tabla")).rows[0].tabla, null);
        assert.equal(await ejecutarMigracionesEnPool(base), VERSION_VIGENTE);
        const actualizado = await verificarHistorial(base);
        assert.deepEqual(actualizado.slice(0, 20), historial);
        await ejecutarMigracionesEnPool(base);
        assert.deepEqual(await verificarHistorial(base), actualizado);
        assert.deepEqual((await base.query('SELECT * FROM movimientos_insumos')).rows, [compra]);
        assert.deepEqual((await base.query('SELECT * FROM ordenes_compra')).rows, []);
    }));

prueba('10 cajas, entregas 4 + 6 y reintento dejan 120 gramos y exactamente dos compras', async actor => {
    const alta = pedido();
    const { referencia } = alta;
    const borrador = await crearOrden(actor, alta);
    assert.equal(borrador.estado, 'borrador');
    assert.equal(borrador.numero, '1');
    assert.deepEqual(saldos(borrador), [[10, 0, 10, 0]]);
    const [fila] = borrador.lineas;
    assert.deepEqual([fila.unidad, fila.unidadBase, fila.factorBase, fila.pedidoBase, fila.precioAcordado],
        ['Caja', 'gramos', 12, 120, 24]);
    const primera = entrega(referencia, 4, 96);
    await assert.rejects(recibirOrden(actor, primera), { status: 409 });
    const emitida = await emitirOrden(actor, referencia);
    assert.equal(emitida.estado, 'emitida');
    assert.deepEqual(await emitirOrden(actor, referencia), emitida);
    assert.deepEqual(await fisico(), { stock_actual: 0, costo_por_unidad: 0, compras: 0, caja: 0 });

    const parcial = await recibirOrden(actor, primera);
    assert.equal(parcial.estado, 'parcial');
    assert.deepEqual(saldos(parcial), [[10, 4, 6, 0]]);
    assert.deepEqual(await fisico(), { stock_actual: 48, costo_por_unidad: 2, compras: 1, caja: 0 });
    await assert.rejects(recibirOrden(actor, entrega(referencia, 7, 168)), /supera el saldo/);
    await assert.rejects(recibirOrden(actor, { ...primera, costoTotal: 95 }), { status: 409 });
    assert.deepEqual(await fisico(), { stock_actual: 48, costo_por_unidad: 2, compras: 1, caja: 0 });

    const segunda = entrega(referencia, 6, '216.00');
    const final = await recibirOrden(actor, segunda);
    assert.equal(final.estado, 'recibida');
    assert.deepEqual(saldos(final), [[10, 10, 0, 0]]);
    assert.deepEqual(final.recepciones.map(r => [r.compraId, r.cantidad, r.cantidadBase, r.costoTotal,
        r.costoUnitarioBase, r.cpp, r.totalAcordado, r.cambioCosto]), [
        [parcial.compraId, 4, 48, 96, 2, 2, 96, false],
        [final.compraId, 6, 72, 216, 3, 2.6, 144, true]
    ]);
    const repetida = await recibirOrden(actor, { ...segunda, cantidad: '6.0', costoTotal: 216 });
    assert.deepEqual(repetida, { ...final, repetida: true });
    await assert.rejects(cancelarOrden(actor, { referencia, motivo: 'Sin saldo' }), /No hay saldo/);
    assert.deepEqual(await fisico(), { stock_actual: 120, costo_por_unidad: 2.6, compras: 2, caja: 0 });
    const kardex = await allQuery(`SELECT id, tipo, usuario_id, proveedor_nombre, proveedor_nit, cantidad,
        cantidad_presentaciones, factor_base_snapshot FROM movimientos_insumos ORDER BY id`);
    assert.deepEqual(kardex.map(Object.values), [
        [parcial.compraId, 'compra', actor.id, 'Distribuidora', '00123', 48, 4, 12],
        [final.compraId, 'compra', actor.id, 'Distribuidora', '00123', 72, 6, 12]
    ]);
});

prueba('peso real, precio, factura y cancelación de saldo en dos líneas conservan la compra', async actor => {
    const alta = pedido();
    alta.lineas.push({ insumoId: 2, cantidad: '0.7501', precioAcordado: '0.123456' });
    const { referencia } = await crearOrden(actor, alta);
    await emitirOrden(actor, referencia);
    const entrada = {
        ...entrega(referencia, 4, '91.00'), cantidadBaseReal: '45.5000',
        fechaVencimiento: '2028-03-01', factura: { nroFacturaCompra: '011', fechaFactura: '2027-01-02' }
    };
    const parcial = await recibirOrden(actor, entrada);
    const [r] = parcial.recepciones;
    assert.deepEqual([r.cantidadBase, r.factorBase, r.nombrePresentacion, r.cpp, r.cambioCosto],
        [45.5, 11.375, 'Caja', 2, true]);
    assert.deepEqual(await getQuery(`SELECT con_factura, nro_factura_compra, datos_fiscales_pendientes,
        fecha_vencimiento FROM movimientos_insumos m JOIN insumos i ON i.id = m.insumo_id`),
    { con_factura: 1, nro_factura_compra: '011', datos_fiscales_pendientes: true, fecha_vencimiento: '2028-03-01' });
    const otra = await recibirOrden(actor, {
        referencia, clave: randomUUID(), linea: 2, cantidad: '0.7501', costoTotal: '0.09'
    });
    assert.equal(otra.estado, 'parcial');
    assert.deepEqual(saldos(otra), [[10, 4, 6, 0], [0.7501, 0.7501, 0, 0]]);
    assert.equal(otra.recepciones[1].cambioCosto, false);
    const cancelar = { referencia, motivo: 'Proveedor sin existencias' };
    const cerrada = await cancelarOrden(actor, cancelar);
    assert.equal(cerrada.estado, 'cancelada');
    assert.deepEqual(saldos(cerrada), [[10, 4, 0, 6], [0.7501, 0.7501, 0, 0]]);
    assert.deepEqual(await cancelarOrden(actor, cancelar), cerrada);
    assert.equal((await recibirOrden(actor, entrada)).compraId, parcial.compraId);
    await assert.rejects(recibirOrden(actor, entrega(referencia, 1, 24)), { status: 409 });
    assert.deepEqual(await fisico(), { stock_actual: 45.5, costo_por_unidad: 2, compras: 2, caja: 0 });
});

prueba('alta y recepción concurrentes con la misma clave y dos entregas que compiten por el saldo', async actor => {
    const datos = pedido();
    const [a, b] = await Promise.all([crearOrden(actor, datos), crearOrden(actor, datos)]);
    assert.deepEqual(a, b);
    assert.equal((await listarOrdenes(actor)).length, 1);
    await assert.rejects(crearOrden(actor, { ...datos, proveedorNombre: 'Otro' }), { status: 409 });
    await emitirOrden(actor, a.referencia);
    const unica = entrega(a.referencia, 4, 96);
    const dos = await Promise.all([recibirOrden(actor, unica), recibirOrden(actor, unica)]);
    assert.equal(dos[0].compraId, dos[1].compraId);
    assert.deepEqual(dos.map(r => r.repetida).sort(), [false, true]);
    const competencia = await Promise.allSettled([
        recibirOrden(actor, entrega(a.referencia, 5, 120)), recibirOrden(actor, entrega(a.referencia, 5, 120))
    ]);
    assert.equal(competencia.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(competencia.find(r => r.status === 'rejected').reason.message, /supera el saldo/);
    assert.deepEqual(saldos(await obtenerOrden(actor, a.referencia)), [[10, 9, 1, 0]]);
    assert.deepEqual(await fisico(), { stock_actual: 108, costo_por_unidad: 2, compras: 2, caja: 0 });
});

prueba('cancelación y recepción concurrentes conservan exactamente el saldo de la operación ganadora', async actor => {
    const { referencia } = await crearOrden(actor, pedido());
    await emitirOrden(actor, referencia);
    const resultados = await Promise.allSettled([
        recibirOrden(actor, entrega(referencia, 10, 240)),
        cancelarOrden(actor, { referencia, motivo: 'Se retira el pedido' })
    ]);
    assert.equal(resultados.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(resultados.find(r => r.status === 'rejected').reason.status, 409);
    const final = await obtenerOrden(actor, referencia);
    if (resultados[0].status === 'fulfilled') {
        assert.equal(final.estado, 'recibida');
        assert.deepEqual(saldos(final), [[10, 10, 0, 0]]);
        assert.deepEqual(await fisico(), { stock_actual: 120, costo_por_unidad: 2, compras: 1, caja: 0 });
    } else {
        assert.equal(final.estado, 'cancelada');
        assert.deepEqual(saldos(final), [[10, 0, 0, 10]]);
        assert.deepEqual(await fisico(), { stock_actual: 0, costo_por_unidad: 0, compras: 0, caja: 0 });
    }
});

prueba('una clave en dos órdenes solo confirma una compra y respeta el factor histórico', async actor => {
    const a = await crearOrden(actor, pedido());
    const b = await crearOrden(actor, pedido());
    assert.deepEqual((await listarOrdenes(actor, b.numero)).map(o => o.numero), [a.numero]);
    await emitirOrden(actor, a.referencia);
    await emitirOrden(actor, b.referencia);
    await runQuery("UPDATE presentaciones_stock SET cantidad_base = 14, nombre = 'Caja grande' WHERE id = 1");
    const entrada = entrega(a.referencia, 1, 24);
    const resultados = await Promise.allSettled([
        recibirOrden(actor, entrada), recibirOrden(actor, { ...entrada, referencia: b.referencia })
    ]);
    const [ganadora] = resultados.filter(r => r.status === 'fulfilled');
    assert.equal(resultados.find(r => r.status === 'rejected').reason.status, 409);
    assert.equal(ganadora.value.lineas[0].unidad, 'Caja');
    assert.equal(ganadora.value.lineas[0].factorBase, 12);
    assert.equal(ganadora.value.recepciones[0].nombrePresentacion, 'Caja grande');
    assert.equal(ganadora.value.recepciones[0].factorBase, 14);
    assert.equal(ganadora.value.recepciones[0].cambioContenido, true);
    assert.deepEqual(await fisico(), { stock_actual: 14, costo_por_unidad: 1.714286, compras: 1, caja: 0 });
    assert.deepEqual((await listarOrdenes(actor)).map(o => o.estado).sort(), ['emitida', 'parcial']);
});

prueba('rechazos por unidad, precisión y fallo al vincular revierten todos los efectos', async actor => {
    const alta = pedido();
    await assert.rejects(crearOrden(actor, { ...alta, lineas: [...alta.lineas,
        { ...alta.lineas[0], presentacionId: 2 }] }), /ajena/);
    assert.deepEqual(await listarOrdenes(actor), []);
    await assert.rejects(crearOrden(actor, { ...alta, lineas: [{ ...alta.lineas[0], precioAcordado: '1.0000001' }] }),
        /6 decimales/);
    const { referencia } = await crearOrden(actor, alta);
    await emitirOrden(actor, referencia);
    const entrada = entrega(referencia, 2, 48);
    for (const cambio of [{ cantidad: 0 }, { cantidad: 1.5 }, { cantidadBaseReal: '2.00001' },
        { costoTotal: '0.001' }, { costoTotal: -1 }, { presentacionId: 2 }, { linea: 2 }]) {
        await assert.rejects(recibirOrden(actor, { ...entrada, ...cambio }));
    }
    await runQuery('ALTER TABLE ordenes_compra_recepciones ADD CONSTRAINT fallo_simulado CHECK (cantidad <> 2)');
    await assert.rejects(recibirOrden(actor, { ...entrada, factura: { nroFacturaCompra: '001' } }),
        { code: '23514', constraint: 'fallo_simulado' });
    assert.equal((await getQuery('SELECT count(*)::int AS n FROM proveedores')).n, 0);
    assert.deepEqual(await fisico(), { stock_actual: 0, costo_por_unidad: 0, compras: 0, caja: 0 });
    assert.equal((await obtenerOrden(actor, referencia)).estado, 'emitida');
    assert.deepEqual(saldos(await obtenerOrden(actor, referencia)), [[10, 0, 10, 0]]);
    await runQuery('UPDATE presentaciones_stock SET activo = 0 WHERE id = 1');
    await assert.rejects(recibirOrden(actor, entrada), { status: 409 });
    await runQuery("UPDATE insumos SET unidad_medida = 'kg' WHERE id = 1");
    await assert.rejects(recibirOrden(actor, entrada), /unidad base modificada/);
});

test('acceso vigente y aislamiento entre negocios con IDs y números coincidentes', () =>
    conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const uno = await preparar(a);
        const dos = await preparar(b);
        assert.equal(uno.actor.id, dos.actor.id);
        const primera = await ejecutarConContextoTenant(uno.contexto, () => crearOrden(uno.actor, pedido()));
        await ejecutarConContextoTenant(dos.contexto, async () => {
            const actor = dos.actor;
            const segunda = await crearOrden(actor, { ...pedido(), proveedorNombre: 'Otro', usuarioId: 99 });
            assert.equal(primera.numero, segunda.numero);
            assert.equal(segunda.creadaPor, actor.id);
            await assert.rejects(obtenerOrden(actor, primera.referencia), { status: 404 });
            await assert.rejects(emitirOrden(uno.actor, segunda.referencia), { status: 403 });
            await runQuery("UPDATE usuarios SET rol = 'user' WHERE id = $1", [actor.id]);
            const falso = { ...actor, rol: 'admin' };
            for (const [operacion, entrada] of [[crearOrden, pedido()], [listarOrdenes], [obtenerOrden, segunda.referencia],
                [emitirOrden, segunda.referencia], [recibirOrden, entrega(segunda.referencia, 1, 24)],
                [cancelarOrden, { referencia: segunda.referencia, motivo: 'Prueba' }]]) {
                await assert.rejects(operacion(falso, entrada), { status: 403 });
            }
            await runQuery("UPDATE usuarios SET rol = 'propietario' WHERE id = $1", [actor.id]);
            await emitirOrden(actor, segunda.referencia);
            await recibirOrden(actor, entrega(segunda.referencia, 1, 24));
            await runQuery('UPDATE usuarios SET activo = 0 WHERE id = $1', [actor.id]);
            await assert.rejects(listarOrdenes(actor), { status: 403 });
        });
        await ejecutarConContextoTenant(uno.contexto, async () => {
            assert.deepEqual(await obtenerOrden(uno.actor, primera.referencia), primera);
            assert.deepEqual(await fisico(), { stock_actual: 0, costo_por_unidad: 0, compras: 0, caja: 0 });
        });
    }));
