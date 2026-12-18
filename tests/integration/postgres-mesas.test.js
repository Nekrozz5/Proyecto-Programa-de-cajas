const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { VERSION_VIGENTE, prepararVersion, actualizar, verificarHistorial, insertarCompra } = require('../fixtures/migrations');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearMesa, listarMesas, guardarCuentaMesa, cobrarMesa } = require('../../server/repositories/mesas.repo');
const { cerrarCaja, reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { registrarVentaCompleta } = require('../../server/repositories/ventas.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL aislado' };
const turno = { cajaId: 1, apertura: 0 };
const mesa4 = { zona: 'Patio', numero: 4 };
const cafe = { productoId: 1, cantidad: 2, modificadoresIds: [1] };
const pedido = mesaId => ({ ...turno, mesaId, cuentaId: randomUUID(), version: 0, ocupacion: 2, lineas: [cafe] });
const pago = () => ({ claveVenta: randomUUID(), metodoPago: 'efectivo', montoRecibido: 30 });

async function preparar(pool, slug = 'local') {
    const contexto = contextoOperativo(pool, slug);
    assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
    await verificarHistorial(pool);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        SELECT $1, nombre, nombre, '', rol FROM (VALUES
            ('Uno','user'), ('Dos','user'), ('Admin','admin'), ('Dueña','propietario'), ('Técnico','developer')
        ) u(nombre,rol)
    `, [contexto.tenantId]);
    await pool.query(`
        INSERT INTO cajas_fisicas (nombre) VALUES ('A'), ('B');
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, 1, 0), (2, 2, 0);
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ('Grano','g',100,0.5);
        INSERT INTO productos (nombre, precio, tipo_inventario) VALUES ('Café',10.25,'receta'), ('Agua',5,'libre');
        INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (1,1,10);
        INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño',1);
        INSERT INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (1,1);
        INSERT INTO modificadores_opciones (grupo_id,nombre,precio_adicional) VALUES (1,'Grande',1.50), (1,'Normal',0);
    `);
    return fn => ejecutarConContextoTenant(contexto, fn);
}

async function saldos(pool) {
    const { rows: [fila] } = await pool.query(`
        SELECT (SELECT count(*)::int FROM movimientos) AS ventas,
               (SELECT count(*)::int FROM movimientos_pagos) AS pagos,
               (SELECT count(*)::int FROM detalle_movimientos) AS detalles,
               (SELECT count(*)::int FROM movimientos_insumos) AS consumos,
               (SELECT count(*)::int FROM solicitudes_fiscales) AS solicitudes,
               (SELECT stock_actual FROM insumos WHERE id=1) AS stock,
               (SELECT count(*)::int FROM cuentas_mesa WHERE venta_id IS NULL) AS abiertas
    `);
    return fila;
}

const sinVenta = { ventas: 0, pagos: 0, detalles: 0, consumos: 0, solicitudes: 0, stock: 100, abiertas: 1 };

test(`mesas v16 a v${VERSION_VIGENTE} revierte DDL e historial juntos y conserva el Kardex al reintentar`, opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const historial = await prepararVersion(local, 16);
        const compra = await insertarCompra(local);
        await assert.rejects(ejecutarMigracionesEnPool(local, () => { throw new Error('interrupción'); }), /interrupción/);
        assert.deepEqual(await verificarHistorial(local, 16), historial);
        assert.deepEqual((await local.query("SELECT to_regclass('mesas') AS mesa, to_regclass('cuentas_mesa') AS cuenta")).rows,
            [{ mesa: null, cuenta: null }]);
        await actualizar(local, historial);
        await actualizar(local, await verificarHistorial(local));
        assert.deepEqual((await local.query('SELECT * FROM movimientos_insumos')).rows, [compra]);
    }));

test('mesa 4 entre dos turnos, recarga, cancelación, edición concurrente y cobro único', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const ejecutar = await preparar(local);
        const { mesaId } = await ejecutar(() => crearMesa(3, mesa4));
        const altas = [pedido(mesaId), { ...pedido(mesaId), cajaId: 2 }];
        const intentos = await Promise.allSettled(altas.map(datos => ejecutar(() => guardarCuentaMesa(datos.cajaId, datos))));
        const ganador = intentos.findIndex(r => r.status === 'fulfilled');
        if (ganador < 0) throw intentos[0].reason;
        assert.match(intentos[1 - ganador].reason.message, /ocupada/);
        const inicial = altas[ganador];
        const actor = inicial.cajaId;
        const cuenta = intentos[ganador].value;
        assert.equal(cuenta.titularId, actor);
        assert.equal(cuenta.totalEstimado, 23.50);
        assert.equal(cuenta.version, 1);
        assert.deepEqual(cuenta.lineas[0].opciones, [{ id: 1, nombre: 'Grande', precio_adicional: 1.5 }]);
        assert.deepEqual(await ejecutar(() => guardarCuentaMesa(actor, inicial)), cuenta);
        const recargar = async () => (await ejecutar(() => listarMesas(actor, inicial)))[0];
        // Abrir y cancelar el modal sin enviar no tiene operación persistente.
        assert.deepEqual(await recargar(), { ...mesa4, mesaId, estado: 'ocupada', ocupacion: 2, cuenta });
        await assert.rejects(ejecutar(() => cerrarCaja(actor, 0, actor, 0, '', { notificarCierre: true })), /cuentas de mesa/);
        assert.equal((await local.query('SELECT * FROM correos_cierre')).rowCount, 0);
        const editar = { ...cuenta, lineas: [{ ...cafe, cantidad: 1 }], ocupacion: 1 };
        const cambios = await Promise.allSettled([actor, 3].map(id => ejecutar(() => guardarCuentaMesa(id, editar))));
        assert.equal(cambios.filter(r => r.status === 'fulfilled').length, 1);
        assert.equal(cambios.find(r => r.reason).reason.status, 409);
        const vigente = (await recargar()).cuenta;
        assert.equal(vigente.version, 2);
        assert.equal(vigente.totalEstimado, 11.75);
        await assert.rejects(ejecutar(() => cobrarMesa(actor, { ...cuenta, pago: pago() })), /cambió/);
        assert.deepEqual(await saldos(local), sinVenta);
        const solicitud = { ...vigente, pago: pago() };
        const cobros = await Promise.all([1, 2].map(() => ejecutar(() => cobrarMesa(actor, solicitud))));
        assert.deepEqual(cobros.map(c => c.repetida).sort(), [false, true]);
        const venta = cobros[0];
        assert.equal(venta.movimientoId, cobros[1].movimientoId);
        assert.equal(venta.montoTotal, 11.75);
        assert.equal(venta.cambio, 18.25);
        assert.equal((await recargar()).estado, 'libre');
        await assert.rejects(ejecutar(() => cobrarMesa(actor, { ...vigente, pago: pago() })), /cerró/);
        await assert.rejects(ejecutar(() => cobrarMesa(actor, { ...vigente, pago: { ...solicitud.pago, montoRecibido: 40 } })), /otro cobro/);
        await assert.rejects(ejecutar(() => guardarCuentaMesa(actor, inicial)), /registrada/);
        const cierre = await ejecutar(() => cerrarCaja(actor, 11.75, actor, 0));
        assert.equal(cierre.ventasTotalesTurno, 11.75);
        assert.equal((await ejecutar(() => cobrarMesa(actor, solicitud))).movimientoId, venta.movimientoId);
        assert.deepEqual(await saldos(local), { ventas: 1, pagos: 1, detalles: 1, consumos: 1, solicitudes: 0, stock: 90, abiertas: 0 });
        assert.deepEqual((await local.query('SELECT monto::text FROM movimientos_pagos')).rows, [{ monto: '11.75' }]);
        assert.equal((await local.query('SELECT * FROM detalle_movimientos_modificadores WHERE modificador_opcion_id = 1')).rowCount, 1);
        await ejecutar(() => reabrirCajaConPermiso(3, actor, 'Revisión de prueba'));
        await assert.rejects(ejecutar(() => guardarCuentaMesa(actor, { ...inicial, cuentaId: randomUUID() })), /apertura/);
    }));

test('mesas aisladas por negocio, rol y titular aun con identificadores locales iguales', opciones, () =>
    conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const uno = await preparar(a, 'uno');
        const dos = await preparar(b, 'dos');
        await assert.rejects(uno(() => crearMesa(1, mesa4)), { status: 403 });
        const { mesaId } = await uno(() => crearMesa(4, mesa4));
        await assert.rejects(uno(() => crearMesa(3, { ...mesa4, zona: ' patio ' })), { status: 409 });
        await uno(() => crearMesa(3, { ...mesa4, zona: 'Sala' }));
        await dos(() => crearMesa(3, mesa4));
        const alta = pedido(mesaId);
        const cuenta = await uno(() => guardarCuentaMesa(1, alta));
        await assert.rejects(dos(() => guardarCuentaMesa(1, alta)), { status: 404 });
        await assert.rejects(dos(() => cobrarMesa(1, { ...cuenta, pago: pago() })), { status: 409 });
        assert.equal((await dos(() => listarMesas(1, turno)))[0].estado, 'libre');
        await assert.rejects(uno(() => listarMesas(5, turno)), { status: 403 });
        await assert.rejects(uno(() => listarMesas(2, turno)), { status: 403 });
        const [ajena] = await uno(() => listarMesas(2, { ...turno, cajaId: 2 }));
        assert.equal(ajena.estado, 'ocupada');
        assert.equal(ajena.cuenta, null);
        await assert.rejects(uno(() => guardarCuentaMesa(2, cuenta)), { status: 403 });
        await assert.rejects(uno(() => cobrarMesa(2, { ...cuenta, pago: pago() })), { status: 403 });
        await assert.rejects(uno(() => cobrarMesa(2, { ...cuenta, cajaId: 2, pago: pago() })), { status: 409 });
        await a.query('UPDATE usuarios SET activo=0 WHERE id=1');
        await assert.rejects(uno(() => listarMesas(1, turno)), { status: 403 });
        assert.deepEqual(await saldos(a), sinVenta);
        assert.deepEqual(await saldos(b), { ...sinVenta, abiertas: 0 });
        const cobro = { ...cuenta, pago: { ...pago(), metodoPago: 'mixto', montoEfectivo: 10, montoQr: 13.50 } };
        await uno(() => cobrarMesa(4, cobro));
        assert.deepEqual((await a.query('SELECT usuario_id::int, caja_id::int FROM movimientos')).rows, [{ usuario_id: 4, caja_id: 1 }]);
    }));

test('mesa conserva líneas y saldos al rechazar edición, cobro o liberación tras insertar la venta', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const ejecutar = await preparar(local);
        const { mesaId } = await ejecutar(() => crearMesa(3, mesa4));
        const cuenta = await ejecutar(() => guardarCuentaMesa(1, pedido(mesaId)));
        for (const linea of [
            { ...cafe, cantidad: 0 }, { ...cafe, cantidad: 1.23456 }, { ...cafe, modificadoresIds: [] },
            { ...cafe, modificadoresIds: [1, 1] }, { ...cafe, modificadoresIds: [1, 2] },
            { ...cafe, productoId: 2 }, { ...cafe, productoId: 999, modificadoresIds: [] }
        ]) {
            await assert.rejects(ejecutar(() => guardarCuentaMesa(1, { ...cuenta, lineas: [cafe, linea] })),
                /cantidad|opción|repetida|no existe/i);
        }
        const solicitud = { ...cuenta, pago: pago() };
        const cobrar = cambios => ejecutar(() => cobrarMesa(1, { ...cuenta, pago: { ...solicitud.pago, ...cambios } }));
        await assert.rejects(cobrar({ origen_offline: true }), /no admitido/);
        await assert.rejects(cobrar({ montoRecibido: '30.001' }), { status: 400 });
        await assert.rejects(cobrar({ montoRecibido: 10 }), /menor/);
        await assert.rejects(cobrar({ descuentoTotal: 4, motivoDescuento: 'Prueba' }), /15%/);
        await local.query('UPDATE insumos SET stock_actual=0 WHERE id=1');
        await assert.rejects(cobrar(), /Stock insuficiente/);
        await local.query('UPDATE insumos SET stock_actual=100 WHERE id=1');
        await local.query('UPDATE productos SET precio=11 WHERE id=1');
        await assert.rejects(cobrar(), /catálogo cambió/);
        await local.query('UPDATE productos SET precio=10.25 WHERE id=1');
        await local.query(`
            CREATE FUNCTION impedir_cierre() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'fallo tras la venta'; END $$;
            CREATE TRIGGER fallo BEFORE UPDATE OF venta_id ON cuentas_mesa
                FOR EACH ROW EXECUTE FUNCTION impedir_cierre()
        `);
        await assert.rejects(cobrar(), /fallo tras la venta/);
        assert.deepEqual((await ejecutar(() => listarMesas(1, turno)))[0].cuenta, cuenta);
        assert.deepEqual(await saldos(local), sinVenta);
        await local.query('ALTER TABLE cuentas_mesa DISABLE TRIGGER fallo');
        assert.equal((await cobrar()).montoTotal, 23.50);
        assert.deepEqual(await saldos(local), { ventas: 1, pagos: 1, detalles: 1, consumos: 1, solicitudes: 0, stock: 80, abiertas: 0 });
    }));

test('mostrador independiente, dos claves compiten y una repetición antigua respeta la nueva cuenta', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const ejecutar = await preparar(local);
        const { mesaId } = await ejecutar(() => crearMesa(3, mesa4));
        const cuenta = await ejecutar(() => guardarCuentaMesa(1, pedido(mesaId)));
        const anterior = pago();
        const mostrador = await ejecutar(() => registrarVentaCompleta({
            ...anterior, usuarioId: 1, cajaId: 1, items: [{ productoId: 2, cantidad: 1 }]
        }));
        assert.equal(mostrador.montoTotal, 5);
        await assert.rejects(ejecutar(() => cobrarMesa(1, { ...cuenta, pago: anterior })), /otro cobro/);
        const envios = [pago(), pago()].map(pago => ({ ...cuenta, pago }));
        const resultados = await Promise.allSettled(envios.map(datos => ejecutar(() => cobrarMesa(1, datos))));
        assert.equal(resultados.filter(r => r.value).length, 1);
        assert.equal(resultados.find(r => r.reason).reason.status, 409);
        const nueva = await ejecutar(() => guardarCuentaMesa(3, pedido(mesaId)));
        assert.equal(nueva.titularId, 1);
        assert.equal(nueva.abiertaPor, 3);
        const original = envios[resultados.findIndex(r => r.value)];
        assert.equal((await ejecutar(() => cobrarMesa(1, original))).repetida, true);
        assert.deepEqual((await ejecutar(() => listarMesas(1, turno)))[0].cuenta, nueva);
        assert.deepEqual(await saldos(local), { ventas: 2, pagos: 2, detalles: 2, consumos: 1, solicitudes: 0, stock: 80, abiertas: 1 });
    }));

test('apertura y cierre de turno simultáneos nunca dejan una cuenta en un turno cerrado', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const ejecutar = await preparar(local);
        const { mesaId } = await ejecutar(() => crearMesa(3, mesa4));
        const [abrir, cerrar] = await Promise.allSettled([
            ejecutar(() => guardarCuentaMesa(1, pedido(mesaId))), ejecutar(() => cerrarCaja(1, 0, 1, 0))
        ]);
        assert.notEqual(abrir.status, cerrar.status);
        assert.equal((abrir.reason || cerrar.reason).status, 409);
        const estado = (await local.query('SELECT estado FROM cajas WHERE id=1')).rows[0].estado;
        assert.equal(estado, abrir.value ? 'abierta' : 'cerrada');
        assert.deepEqual(await saldos(local), { ...sinVenta, abiertas: abrir.value ? 1 : 0 });
    }));
