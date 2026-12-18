const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { guardarCuentaMesa, listarMesas, cobrarMesa } = require('../../server/repositories/mesas.repo');
const { trasladarMesa } = require('../../server/repositories/traslados.repo');

const cuatro = randomUUID();
const siete = randomUUID();
const ocho = randomUUID();
const cuentaId = randomUUID();
const origen = { cajaId: 1, apertura: 0, mesaId: cuatro, cuentaId, version: 1 };
const pedido = {
    ocupacion: 3,
    lineas: [
        { productoId: 1, cantidad: 2, modificadoresIds: [1] },
        { productoId: 2, cantidad: 1, modificadoresIds: [] }
    ]
};
function pagoEfectivo() {
    return {
        claveVenta: randomUUID(), metodoPago: 'efectivo', montoEfectivo: 55, montoQr: 0,
        montoRecibido: 55, cambioEntregado: 0, descuentoTotal: 1.25, motivoDescuento: 'Promoción'
    };
}

async function preparar(pool, slug) {
    const contexto = contextoOperativo(pool, slug);
    await ejecutarMigracionesEnPool(pool);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol, activo)
        VALUES ($1,'Uno','uno','fixture','user',1), ($1,'Dos','dos','fixture','user',1),
               ($1,'Admin','admin','fixture','admin',1), ($1,'Dueño','dueno','fixture','propietario',1),
               ($1,'Técnico','tecnico','fixture','developer',1), ($1,'Baja','baja','fixture','admin',0)
    `, [contexto.tenantId]);
    await pool.query(`
        INSERT INTO configuracion_negocio (id) VALUES (1);
        INSERT INTO cajas_fisicas (nombre) VALUES ('A'), ('B');
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1,1,100), (2,2,100);
        INSERT INTO productos (nombre, precio, tipo_inventario) VALUES ('Café',25,'receta'), ('Pan',3.25,'libre');
        INSERT INTO insumos (nombre, unidad_medida, stock_actual) VALUES ('Dosis','u',10);
        INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (1,1,1);
        INSERT INTO grupos_modificadores (nombre) VALUES ('Tamaño');
        INSERT INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (1,1);
        INSERT INTO modificadores_opciones (grupo_id, nombre, precio_adicional) VALUES (1,'Grande',1.50);
    `);
    await pool.query(`INSERT INTO mesas (id,zona,numero) VALUES ($1,'Patio',4), ($2,'Patio',7), ($3,'Sala',8)`,
        [cuatro, siete, ocho]);
    await ejecutarConContextoTenant(contexto, () => guardarCuentaMesa(1, { ...origen, ...pedido, version: 0 }));
    const datos = {
        ...origen, tenantIdEsperado: contexto.tenantId, destinoId: siete, versionDestino: 0,
        claveTraslado: randomUUID(), motivo: '  Cambio por lluvia  '
    };
    return { contexto, datos };
}

function prueba(nombre, ejecutar) {
    test(nombre, { skip: !process.env.POSTGRES_TEST_URL }, () => conBasesPostgres(['local'], async ({ local }) => {
        const { contexto, datos } = await preparar(local, 'local');
        return ejecutarConContextoTenant(contexto, () => ejecutar(local, datos));
    }));
}

async function cuentas(pool) {
    return (await pool.query('SELECT * FROM cuentas_mesa ORDER BY caja_id, id')).rows;
}

async function comprobarEfectos(pool, traslados) {
    const { rows } = await pool.query(`
        SELECT (SELECT count(*)::int FROM movimientos) AS ventas,
               (SELECT count(*)::int FROM movimientos_pagos) AS pagos,
               (SELECT count(*)::int FROM detalle_movimientos) AS detalles,
               (SELECT count(*)::int FROM movimientos_insumos) AS consumos,
               (SELECT stock_actual FROM insumos WHERE id = 1) AS stock,
               (SELECT count(*)::int FROM eventos_auditoria WHERE evento = 'traslado_mesa') AS traslados
    `);
    assert.deepEqual(rows, [{ ventas: 0, pagos: 0, detalles: 0, consumos: 0, stock: 10, traslados }]);
}

prueba('4 → 7 mantiene Bs 56,25, las dos líneas, opciones e identidad sin recotizar ni consumir', async (pool, datos) => {
    const [antes] = await cuentas(pool);
    assert.equal(antes.lineas.length, 2);
    assert.equal(antes.ocupacion, 3);
    await pool.query('UPDATE productos SET precio = 30 WHERE id = 1');
    const recibo = {
        claveTraslado: datos.claveTraslado, cajaId: 1, apertura: 0, cuentaId,
        origenId: cuatro, destinoId: siete, version: 2, totalEstimado: 56.25
    };
    assert.deepEqual(await trasladarMesa(1, datos), { ...recibo, repetida: false });
    assert.deepEqual(await cuentas(pool), [{ ...antes, mesa_id: siete, version: 2 }]);
    const plano = await listarMesas(1, { cajaId: 1, apertura: 0 });
    assert.deepEqual(plano.map(m => [m.numero, m.estado, m.ocupacion, m.cuenta?.totalEstimado]), [
        [4, 'libre', 0, undefined], [7, 'ocupada', 3, 56.25], [8, 'libre', 0, undefined]
    ]);
    const { rows } = await pool.query(`
        SELECT entidad, entidad_id::int, actor_id::int, motivo, antes, despues
        FROM eventos_auditoria WHERE evento = 'traslado_mesa'
    `);
    assert.deepEqual(rows, [{
        entidad: 'cajas', entidad_id: 1, actor_id: 1, motivo: 'Cambio por lluvia', antes: origen, despues: recibo
    }]);
    await assert.rejects(guardarCuentaMesa(1, { ...origen, ...pedido }), { status: 409 });
    await assert.rejects(cobrarMesa(1, { ...origen, pago: pagoEfectivo() }), { status: 409 });
    await comprobarEfectos(pool, 1);
});

prueba('reintento simultáneo y tardío conserva el recibo y el historial de ambos traslados', async (pool, datos) => {
    const resultados = await Promise.all([trasladarMesa(3, datos), trasladarMesa(3, datos)]);
    assert.deepEqual(resultados.map(r => r.repetida).sort(), [false, true]);
    const segundo = { ...datos, mesaId: siete, destinoId: ocho, version: 2, claveTraslado: randomUUID() };
    await trasladarMesa(4, segundo);
    const actual = await cuentas(pool);
    assert.equal(actual[0].mesa_id, ocho);
    assert.equal(actual[0].version, 3);
    assert.deepEqual(await trasladarMesa(3, datos), { ...resultados[0], repetida: true });
    await assert.rejects(trasladarMesa(3, { ...datos, motivo: 'Otro' }), { status: 409 });
    await assert.rejects(trasladarMesa(1, datos), { status: 409 });
    await assert.rejects(trasladarMesa(2, datos), { status: 403 });
    assert.deepEqual(await cuentas(pool), actual);
    await comprobarEfectos(pool, 2);
});

prueba('rechaza actor ajeno, técnico o inactivo, datos manipulados, versiones y destino ocupado', async (pool, datos) => {
    await guardarCuentaMesa(2, { ...pedido, cajaId: 2, apertura: 0, mesaId: ocho, cuentaId: randomUUID(), version: 0 });
    const antes = await cuentas(pool);
    for (const actor of [2, 5, 6, 99]) await assert.rejects(trasladarMesa(actor, datos), { status: 403 });
    for (const cambio of [
        { motivo: ' ' }, { motivo: 'x'.repeat(501) }, { destinoId: cuatro.toUpperCase() },
        { destinoId: '7' }, { claveTraslado: '' }, { usuarioId: 3 }, { lineas: [] }, { pago: {} }
    ]) await assert.rejects(trasladarMesa(1, { ...datos, ...cambio }), { status: 400 });
    for (const cambio of [
        { version: 0 }, { version: 2 }, { versionDestino: 1 }, { versionDestino: undefined },
        { apertura: 1 }, { destinoId: ocho }, { cuentaId: randomUUID() }, { mesaId: siete, destinoId: cuatro }
    ]) await assert.rejects(trasladarMesa(1, { ...datos, ...cambio }), { status: 409 });
    await assert.rejects(trasladarMesa(1, { ...datos, destinoId: randomUUID() }), { status: 404 });
    assert.deepEqual(await cuentas(pool), antes);
    await comprobarEfectos(pool, 0);
});

test('dos negocios con los mismos UUID, turnos y actores permanecen aislados',
    { skip: !process.env.POSTGRES_TEST_URL }, () => conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const local = await preparar(a, 'a');
        const otro = await preparar(b, 'b');
        const antes = await cuentas(b);
        await ejecutarConContextoTenant(local.contexto, () => trasladarMesa(1, local.datos));
        await ejecutarConContextoTenant(otro.contexto, async () => {
            await assert.rejects(trasladarMesa(1, local.datos), { status: 403 });
        });
        assert.deepEqual(await cuentas(b), antes);
        await comprobarEfectos(a, 1);
        await comprobarEfectos(b, 0);
    }));

prueba('error al insertar el evento revierte el cambio de mesa y permite reintentar', async (pool, datos) => {
    const antes = await cuentas(pool);
    // Reservar el próximo id sin avanzar la secuencia. La inserción del historial fallará una vez.
    await pool.query(`INSERT INTO eventos_auditoria (id,entidad,entidad_id,evento) VALUES (1,'cajas',1,'prueba')`);
    await assert.rejects(trasladarMesa(1, datos), { code: '23505', table: 'eventos_auditoria' });
    assert.deepEqual(await cuentas(pool), antes);
    await comprobarEfectos(pool, 0);
    assert.equal((await trasladarMesa(1, datos)).repetida, false);
    assert.deepEqual(await cuentas(pool), [{ ...antes[0], mesa_id: siete, version: 2 }]);
    await comprobarEfectos(pool, 1);
});

for (const mismoOrigen of [true, false]) {
    prueba(mismoOrigen ? 'dos destinos para la misma cuenta' : 'dos turnos disputan el mismo destino', async (pool, datos) => {
        const otra = { cajaId: 2, apertura: 0, cuentaId: randomUUID(), mesaId: ocho };
        if (!mismoOrigen) await guardarCuentaMesa(2, { ...otra, ...pedido, version: 0 });
        const antes = await cuentas(pool);
        const rival = { ...datos, claveTraslado: randomUUID(), ...(mismoOrigen ? { destinoId: ocho } : otra) };
        const resultados = await Promise.allSettled([trasladarMesa(1, datos), trasladarMesa(mismoOrigen ? 3 : 2, rival)]);
        const exitos = resultados.filter(r => r.status === 'fulfilled');
        assert.equal(exitos.length, 1);
        assert.equal(resultados.find(r => r.status === 'rejected').reason.status, 409);
        const ganador = exitos[0].value;
        assert.deepEqual(await cuentas(pool), antes.map(c => c.id === ganador.cuentaId
            ? { ...c, mesa_id: ganador.destinoId, version: 2 } : c));
        await comprobarEfectos(pool, 1);
    });
}

prueba('una apertura y un traslado desde otro turno compiten por la mesa 7', async (pool, datos) => {
    const [antes] = await cuentas(pool);
    const otra = { ...pedido, cajaId: 2, apertura: 0, cuentaId: randomUUID(), mesaId: siete, version: 0 };
    const [traslado, alta] = await Promise.allSettled([trasladarMesa(1, datos), guardarCuentaMesa(2, otra)]);
    const actuales = await cuentas(pool);
    if (traslado.status === 'fulfilled') {
        assert.equal(alta.reason.status, 409);
        assert.deepEqual(actuales, [{ ...antes, mesa_id: siete, version: 2 }]);
        await comprobarEfectos(pool, 1);
    } else {
        assert.equal(traslado.reason.status, 409);
        assert.equal(alta.status, 'fulfilled');
        assert.equal(actuales.length, 2);
        assert.deepEqual(actuales[0], antes);
        assert.equal(actuales[1].id, otra.cuentaId);
        assert.equal(actuales[1].mesa_id, siete);
        await comprobarEfectos(pool, 0);
    }
});

prueba('un traslado espera al cobro en curso y rechaza la cuenta vendida', async (pool, datos) => {
    const client = await pool.connect();
    let intento;
    try {
        await client.query('BEGIN');
        const contexto = contextoOperativo(pool, 'local', datos.tenantIdEsperado);
        await ejecutarConContextoTenant({ ...contexto, client }, () => cobrarMesa(1, { ...origen, pago: pagoEfectivo() }));
        intento = Promise.allSettled([trasladarMesa(3, datos)]);
        // Comprobar la espera en PostgreSQL antes de confirmar, sin suponer la velocidad del otro cliente.
        const limite = Date.now() + 5000;
        while (true) {
            const { rowCount } = await client.query(`
                SELECT 1 FROM pg_locks WHERE NOT granted
                AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
            `);
            if (rowCount) break;
            assert.ok(Date.now() < limite, 'El traslado no esperó al cobro');
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
    const [resultado] = await intento;
    assert.equal(resultado.status, 'rejected');
    assert.equal(resultado.reason.status, 409);
    const [cerrada] = await cuentas(pool);
    assert.equal(cerrada.mesa_id, cuatro);
    assert.ok(cerrada.venta_id);
    const { rows } = await pool.query(`
        SELECT m.monto::text, m.descuento_total::text, p.monto::text AS pago,
               (SELECT stock_actual FROM insumos WHERE id = 1) AS stock,
               (SELECT count(*)::int FROM eventos_auditoria WHERE evento = 'traslado_mesa') AS traslados
        FROM movimientos m JOIN movimientos_pagos p ON p.movimiento_id = m.id
    `);
    assert.deepEqual(rows, [{ monto: '55', descuento_total: '1.25', pago: '55', stock: 8, traslados: 0 }]);
});
