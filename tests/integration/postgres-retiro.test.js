const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { VERSION_VIGENTE, prepararVersion, actualizar, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarConContextoTenant, getQuery, allQuery, runQuery } = require('../../server/repositories/db');
const { agendaRetiro, recuperarRetiro, modificarRetiro } = require('../../server/repositories/retiro.repo');
const { registrarVentaCompleta, anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere PostgreSQL exclusivo de prueba' };
const dia = '2096-02-29';
const franja = { dia, desde: '23:20', hasta: '23:55' };
const reserva = () => ({ clave: randomUUID(), ...franja, items: [{ productoId: 1, cantidad: 2, modificadores: [1] }] });
const cambio = ({ referencia, version }) => ({ clave: randomUUID(), referencia, version });

async function preparar(pool, desdeV19 = false) {
    const contexto = contextoOperativo(pool);
    const actor = id => ({ id, tenantId: contexto.tenantId });
    const historial = desdeV19 ? await prepararVersion(pool, 19) : null;
    if (!desdeV19) assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
    await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
        SELECT $1, nombre, nombre, rol, 'fixture' FROM (VALUES
        ('Uno', 'user'), ('Dos', 'user'), ('Tres', 'admin'), ('Técnico', 'developer'), ('Dueño', 'propietario')
        ) AS datos(nombre, rol)`, [contexto.tenantId]);
    await pool.query(`
        INSERT INTO cajas_fisicas (nombre) VALUES ('Norte'), ('Sur');
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, 1, 100), (2, 2, 50);
        INSERT INTO configuracion_negocio (id, configurado) VALUES (1, 1);
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ('Café', 'g', 100, 0.1);
        INSERT INTO productos (nombre, precio, tipo_inventario) VALUES ('Taza', 10.25, 'receta'), ('Agua', 3, 'libre');
        INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (1, 1, 12.5);
        INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño', 1);
        INSERT INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (1, 1);
        INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional) VALUES (1, 'Grande', 1.15), (1, 'Medio', 0);
    `);
    if (desdeV19) {
        await actualizar(pool, historial);
        await actualizar(pool, await verificarHistorial(pool));
    }
    return { actor, ejecutar: fn => ejecutarConContextoTenant(contexto, fn) };
}

function prueba(nombre, fn) {
    test('Retiro · ' + nombre, opciones, () => conBasesPostgres(['pos'], async ({ pos }) => {
        const { actor, ejecutar } = await preparar(pos);
        return ejecutar(() => fn(actor));
    }));
}

async function saldos() {
    return getQuery(`SELECT stock_actual AS stock, (SELECT count(*)::int FROM movimientos) AS ventas,
        (SELECT count(*)::int FROM movimientos_pagos) AS pagos,
        (SELECT count(*)::int FROM detalle_movimientos) AS detalles,
        (SELECT count(*)::int FROM detalle_movimientos_modificadores) AS opciones,
        (SELECT count(*)::int FROM movimientos_insumos) AS consumos,
        (SELECT monto_inicial FROM cajas WHERE id = 1) AS inicial FROM insumos WHERE id = 1`);
}

const inicial = { stock: 100, ventas: 0, pagos: 0, detalles: 0, opciones: 0, consumos: 0, inicial: 100 };

async function listo(usuario) {
    const { pedido } = await modificarRetiro(usuario, 'reservar', reserva());
    await modificarRetiro(usuario, 'listo', cambio(pedido));
    return recuperarRetiro(usuario, pedido);
}

function cobro({ pedido, actual }) {
    return { ...cambio(pedido), cajaId: 1, cotizacion: actual.cotizacion,
        metodoPago: 'efectivo', montoEfectivo: actual.total, montoQr: 0 };
}

test('Retiro · v19 a v20, instalación limpia, IDs coincidentes, agenda local y aislamiento', opciones,
    () => conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const uno = await preparar(a, true);
        const dos = await preparar(b);
        const datos = reserva();
        const usuario = uno.actor(1);
        const referencia = await uno.ejecutar(async () => {
            const respuestas = await Promise.all([1, 2].map(() => modificarRetiro(usuario, 'reservar', datos)));
            assert.deepEqual(respuestas.map(r => r.repetida).sort(), [false, true]);
            const { pedido } = respuestas[0];
            assert.equal(pedido.estado, 'reservado');
            assert.equal(pedido.estadoPago, 'pendiente');
            assert.equal(pedido.totalEstimado, 22.80);
            assert.deepEqual(pedido.lineas, [{ productoId: 1, nombre: 'Taza', cantidad: 2,
                precioUnitario: 11.40, subtotal: 22.80, opciones: [{ id: 1, nombre: 'Grande', precioAdicional: 1.15 }] }]);
            assert.deepEqual(await saldos(), inicial);
            await assert.rejects(modificarRetiro(usuario, 'reservar', { ...datos, desde: '22:00' }), { status: 409 });
            const [fila] = await agendaRetiro(uno.actor(5), { dia, referencia: pedido.referencia.toLowerCase() });
            assert.deepEqual(Object.keys(fila).sort(), ['referencia', 'version', 'estado', 'dia', 'desde', 'hasta',
                'totalEstimado', 'movimientoId', 'estadoPago'].sort());
            assert.equal(fila.desde, '23:20');
            assert.deepEqual(await agendaRetiro(usuario, { dia: '2096-03-01' }), []);
            const nueva = { ...cambio(pedido), dia: '2096-03-01', desde: '00:05', hasta: '00:35' };
            const actualizada = await modificarRetiro(uno.actor(2), 'reprogramar', nueva);
            assert.equal(actualizada.pedido.version, 2);
            assert.equal((await modificarRetiro(uno.actor(2), 'reprogramar', nueva)).repetida, true);
            await assert.rejects(modificarRetiro(usuario, 'listo', cambio(pedido)), { status: 409 });
            assert.deepEqual(await agendaRetiro(usuario, { dia }), []);
            assert.equal((await agendaRetiro(usuario, nueva))[0].hasta, '00:35');
            assert.deepEqual(await allQuery(`SELECT to_char(inicio AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS utc
                FROM operaciones_retiro ORDER BY version`), [{ utc: '2096-03-01 03:20' }, { utc: '2096-03-01 04:05' }]);
            return pedido.referencia;
        });
        await dos.ejecutar(async () => {
            await assert.rejects(agendaRetiro(usuario, { dia }), { status: 403 });
            await assert.rejects(recuperarRetiro(dos.actor(1), { referencia }), { status: 404 });
            await assert.rejects(modificarRetiro(dos.actor(1), 'listo', { clave: randomUUID(), referencia, version: 2 }), { status: 404 });
            await runQuery('UPDATE productos SET precio = 20 WHERE id = 1');
            assert.equal((await modificarRetiro(dos.actor(1), 'reservar', datos)).pedido.totalEstimado, 42.30);
        });
        await uno.ejecutar(async () => {
            assert.equal((await recuperarRetiro(usuario, { referencia })).actual.total, 22.8);
            assert.deepEqual(await saldos(), inicial);
        });
    }));

prueba('dos cajeros, un cobro mixto, un consumo y recuperación de la respuesta', async actor => {
    const detalle = await listo(actor(1));
    const pagos = [1, 2].map(id => ({ ...cobro(detalle), cajaId: id, metodoPago: 'mixto',
        montoEfectivo: 12.80, montoQr: 10, montoRecibido: 20, cambioEntregado: 7.20 }));
    const intentos = await Promise.allSettled(pagos.map((datos, i) => modificarRetiro(actor(i + 1), 'cobrar', datos)));
    const i = intentos.findIndex(r => r.status === 'fulfilled');
    assert.notEqual(i, -1, intentos.map(r => r.reason?.message).join(', '));
    assert.equal(intentos[1 - i].reason.status, 409);
    const { pedido, venta } = intentos[i].value;
    assert.equal(pedido.estado, 'retirado');
    assert.equal(pedido.estadoPago, 'pagado');
    assert.equal(venta.montoTotal, 22.80);
    assert.equal(venta.cambio, 7.20);
    assert.deepEqual(await allQuery('SELECT metodo_pago, monto FROM movimientos_pagos ORDER BY metodo_pago'),
        [{ metodo_pago: 'efectivo', monto: 12.80 }, { metodo_pago: 'qr', monto: 10 }]);
    assert.deepEqual(await getQuery('SELECT cantidad, stock_resultante FROM movimientos_insumos'),
        { cantidad: 25, stock_resultante: 75 });
    const repetida = await modificarRetiro(actor(i + 1), 'cobrar', pagos[i]);
    assert.equal(repetida.repetida, true);
    assert.deepEqual(repetida.venta, venta);
    await assert.rejects(modificarRetiro(actor(i + 1), 'cobrar', { ...pagos[i], montoQr: 11 }), { status: 409 });
    await assert.rejects(modificarRetiro(actor(2 - i), 'cobrar', pagos[i]), { status: 409 });
    assert.deepEqual(await saldos(), { ...inicial, stock: 75, ventas: 1, pagos: 2, detalles: 1, opciones: 1, consumos: 1 });
    await anularMovimientoConPermiso(3, venta.movimientoId, 'Prueba de anulación');
    assert.equal((await recuperarRetiro(actor(3), pedido)).pedido.estadoPago, 'anulado');
    await assert.rejects(modificarRetiro(actor(3), 'cobrar', { ...pagos[i], ...cambio(pedido) }), { status: 409 });
});

prueba('permisos, entradas inválidas y cancelación registrada una sola vez', async actor => {
    const usuario = actor(1);
    await assert.rejects(agendaRetiro(actor(4), { dia }), { status: 403 });
    await assert.rejects(modificarRetiro(actor(4), 'reservar', reserva()), { status: 403 });
    await runQuery('UPDATE usuarios SET activo = 0 WHERE id = 2');
    await assert.rejects(modificarRetiro(actor(2), 'reservar', reserva()), { status: 403 });
    for (const invalida of [
        { dia: '2095-02-29' }, { dia: dia + 'T00:00:00Z' }, { desde: '24:00' }, { hasta: '00:30' },
        { items: [] }, { usuarioId: 3 }, { tenantId: randomUUID() }, { contacto: 'sobrante' },
        { items: [{ productoId: 1, cantidad: '1.00001' }] },
        { items: [{ productoId: 1, cantidad: 1 }] },
        { items: [{ productoId: 1, cantidad: 1, modificadores: [1, 2] }] },
        { items: [{ productoId: 2, cantidad: 1, modificadores: [1] }] }
    ]) {
        await assert.rejects(modificarRetiro(usuario, 'reservar', { ...reserva(), ...invalida }), { status: 422 });
    }
    assert.deepEqual(await agendaRetiro(usuario, { dia }), []);
    const { pedido } = await modificarRetiro(usuario, 'reservar', reserva());
    const detalle = await recuperarRetiro(usuario, pedido);
    await assert.rejects(modificarRetiro(usuario, 'cobrar', cobro(detalle)), { status: 409 });
    const cancelar = { ...cambio(pedido), motivo: 'Cambio de planes' };
    await assert.rejects(modificarRetiro(usuario, 'cancelar', { ...cancelar, motivo: ' ' }), { status: 422 });
    const final = (await modificarRetiro(usuario, 'cancelar', cancelar)).pedido;
    assert.equal(final.estado, 'cancelado');
    assert.equal(final.estadoPago, 'sin_cobro');
    assert.equal((await modificarRetiro(usuario, 'cancelar', cancelar)).repetida, true);
    assert.deepEqual(await allQuery("SELECT actor_id::int, motivo FROM operaciones_retiro WHERE tipo = 'cancelar'"),
        [{ actor_id: 1, motivo: 'Cambio de planes' }]);
    await assert.rejects(modificarRetiro(usuario, 'cobrar', { ...cobro(detalle), ...cambio(final) }), { status: 409 });
    await assert.rejects(modificarRetiro(usuario, 'listo', cambio(final)), { status: 409 });
    assert.deepEqual(await saldos(), inicial);
});

prueba('aceptación ligada al detalle vigente aun si cambia la opción sin variar el total', async actor => {
    const usuario = actor(1);
    const original = await listo(usuario);
    await runQuery('UPDATE productos SET precio = 11.25 WHERE id = 1');
    const nuevo = await recuperarRetiro(usuario, original.pedido);
    assert.equal(nuevo.actual.total, 24.80);
    assert.deepEqual(nuevo.actual.diferencias, [0]);
    await assert.rejects(modificarRetiro(usuario, 'cobrar', cobro(nuevo)), /Acepta/);
    const aceptado = { ...cobro(nuevo), aceptarCambios: true };
    await runQuery('UPDATE productos SET precio = 11 WHERE id = 1');
    await runQuery('UPDATE modificadores_opciones SET precio_adicional = 1.40 WHERE id = 1');
    await assert.rejects(modificarRetiro(usuario, 'cobrar', aceptado), /cotización cambió/);
    assert.deepEqual(await saldos(), inicial);
    const vigente = await recuperarRetiro(usuario, original.pedido);
    assert.equal(vigente.actual.total, 24.80);
    const { venta } = await modificarRetiro(usuario, 'cobrar', { ...cobro(vigente), aceptarCambios: true,
        metodoPago: 'qr', montoEfectivo: 0, montoQr: '24.80' });
    assert.equal(venta.montoTotal, 24.80);
    assert.deepEqual(await getQuery('SELECT precio_unitario, subtotal FROM detalle_movimientos'),
        { precio_unitario: 12.40, subtotal: 24.80 });
    assert.equal((await getQuery('SELECT precio_adicional FROM detalle_movimientos_modificadores')).precio_adicional, 1.40);
});

prueba('caja ajena, faltantes, opción desactivada, vuelto y fallo tras escribir la venta', async actor => {
    const usuario = actor(1);
    const detalle = await listo(usuario);
    const datos = cobro(detalle);
    const confirmar = cambios => modificarRetiro(usuario, 'cobrar', { ...datos, ...cambios });
    await assert.rejects(confirmar({ cajaId: 2 }), /Permiso denegado/);
    await assert.rejects(confirmar({ montoRecibido: 30, cambioEntregado: 7.19 }), /vuelto/);
    await assert.rejects(confirmar({ montoEfectivo: '22.80000000001' }), { status: 422 });
    await assert.rejects(confirmar({ origen_offline: true }), { status: 422 });
    await runQuery('UPDATE insumos SET stock_actual = 24 WHERE id = 1');
    assert.match((await recuperarRetiro(usuario, detalle.pedido)).impedimento, /Stock insuficiente/);
    await assert.rejects(confirmar(), /Stock insuficiente/);
    await runQuery('UPDATE insumos SET stock_actual = 100 WHERE id = 1');
    await runQuery('UPDATE modificadores_opciones SET activo = 0 WHERE id = 1');
    assert.match((await recuperarRetiro(usuario, detalle.pedido)).impedimento, /grupos|opciones/);
    await assert.rejects(confirmar(), /grupo|opci[oó]n|modificador/i);
    await runQuery('UPDATE modificadores_opciones SET activo = 1 WHERE id = 1');
    // La bitácora se escribe después de cabecera, pagos, detalles, consumo y actualización del pedido.
    await runQuery(`ALTER TABLE operaciones_retiro ADD CONSTRAINT fallo_final CHECK (tipo <> 'cobrar')`);
    await assert.rejects(confirmar(), { code: '23514', constraint: 'fallo_final' });
    assert.deepEqual(await saldos(), inicial);
    assert.deepEqual((await recuperarRetiro(usuario, detalle.pedido)).pedido, detalle.pedido);
    assert.equal((await getQuery('SELECT count(*)::int AS n FROM operaciones_retiro')).n, 2);
});

prueba('una clave de venta de mostrador no liquida otro pedido', async actor => {
    const usuario = actor(1);
    const datos = cobro(await listo(usuario));
    await registrarVentaCompleta({ usuarioId: 1, cajaId: 1, claveVenta: datos.clave, metodoPago: 'qr',
        items: [{ productoId: 2, cantidad: 1 }] });
    await assert.rejects(modificarRetiro(usuario, 'cobrar', datos), { status: 409 });
    assert.equal((await recuperarRetiro(usuario, datos)).pedido.estado, 'listo');
    assert.deepEqual(await saldos(), { ...inicial, ventas: 1, pagos: 1, detalles: 1 });
});

prueba('el pedido sobrevive a la falta de stock y dos reintentos en efectivo cobran una vez', async actor => {
    const usuario = actor(1);
    await runQuery('UPDATE insumos SET stock_actual = 0 WHERE id = 1');
    const detalle = await listo(usuario);
    assert.match(detalle.impedimento, /Stock insuficiente/);
    assert.deepEqual(await saldos(), { ...inicial, stock: 0 });
    const datos = { ...cobro(detalle), montoRecibido: '25.00', cambioEntregado: '2.20' };
    const confirmar = () => modificarRetiro(usuario, 'cobrar', datos);
    await assert.rejects(confirmar(), /Stock insuficiente/);
    await runQuery('UPDATE insumos SET stock_actual = 25, activo = 0 WHERE id = 1');
    await assert.rejects(confirmar(), /insumo/);
    await runQuery('UPDATE insumos SET activo = 1 WHERE id = 1');
    const recuperado = await recuperarRetiro(usuario, detalle.pedido);
    assert.equal(recuperado.impedimento, null);
    assert.deepEqual(recuperado.pedido, detalle.pedido);
    const resultados = await Promise.all([confirmar(), confirmar()]);
    assert.deepEqual(resultados.map(r => r.repetida).sort(), [false, true]);
    assert.deepEqual(resultados[0].venta, resultados[1].venta);
    assert.equal(resultados[0].venta.cambio, 2.20);
    assert.deepEqual(await saldos(), { ...inicial, stock: 0, ventas: 1, pagos: 1, detalles: 1, opciones: 1, consumos: 1 });
});
