const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { prepararVersion, actualizar, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant, enTransaccion, runQuery } = require('../../server/repositories/db');
const { guardarCuentaMesa, cobrarMesa, listarMesas } = require('../../server/repositories/mesas.repo');
const { trasladarMesa } = require('../../server/repositories/traslados.repo');
const { anularMovimientoConPermiso } = require('../../server/repositories/ventas.repo');
const { previsualizarDevolucion, registrarDevolucion } = require('../../server/repositories/devoluciones.repo');
const { cerrarCaja } = require('../../server/repositories/cajas.repo');
const { consultarDivisionMesa, cobrarParteMesa } = require('../../server/repositories/division.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Requiere PostgreSQL aislado' };
const mesaId = '10000000-0000-4000-8000-000000000001';
const destinoId = '10000000-0000-4000-8000-000000000002';
const cuentaId = '20000000-0000-4000-8000-000000000001';
const iguales = { modo: 'iguales', personas: 3 };
const qr = montoQr => ({ claveVenta: randomUUID(), metodoPago: 'qr', montoQr });

async function preparar(pool, desde17 = false) {
    const contexto = contextoOperativo(pool);
    if (desde17) await prepararVersion(pool, 17);
    else await ejecutarMigracionesEnPool(pool);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        SELECT $1, nombre, nombre, '', rol FROM (VALUES
            ('Titular','user'), ('Ajeno','user'), ('Admin','admin'), ('Dueña','propietario'), ('Técnico','developer')
        ) u(nombre,rol)
    `, [contexto.tenantId]);
    await pool.query(`
        INSERT INTO configuracion_negocio (id, nombre_negocio) VALUES (1, 'Pruebas de división');
        INSERT INTO cajas_fisicas (nombre) VALUES ('A'), ('B');
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, 1, 0), (2, 2, 0);
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ('Grano','g',100,0.5);
        INSERT INTO productos (nombre, precio, tipo_inventario) VALUES ('Café',99,'receta');
        INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (1,1,10);
        INSERT INTO grupos_modificadores (nombre, es_obligatorio) VALUES ('Tamaño',1);
        INSERT INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (1,1);
        INSERT INTO modificadores_opciones (grupo_id,nombre,precio_adicional) VALUES (1,'Grande',1);
    `);
    await pool.query('INSERT INTO mesas (id, zona, numero) VALUES ($1, $3, 4), ($2, $3, 7)', [mesaId, destinoId, 'Patio']);
    const ejecutar = fn => ejecutarConContextoTenant(contexto, fn);
    const alta = { cajaId: 1, apertura: 0, version: 0, mesaId, cuentaId, ocupacion: 3,
        lineas: [{ productoId: 1, cantidad: 1, modificadoresIds: [1] }] };
    await ejecutar(() => guardarCuentaMesa(1, alta));
    const ref = { tenantIdEsperado: contexto.tenantId, cajaId: 1, apertura: 0, version: 1, mesaId, cuentaId };
    return { ejecutar, ref, alta };
}

async function saldo(pool) {
    const { rows: [fila] } = await pool.query(`
        SELECT (SELECT count(*)::int FROM divisiones_mesa) AS planes,
               (SELECT count(*)::int FROM cobros_division_mesa) AS cobros,
               (SELECT COALESCE(sum(monto) * 100, 0)::int FROM movimientos WHERE tipo='ingreso') AS vendido,
               (SELECT count(*)::int FROM movimientos) AS movimientos,
               (SELECT count(*)::int FROM movimientos_pagos) AS pagos,
               (SELECT count(*)::int FROM detalle_movimientos) AS detalles,
               (SELECT count(*)::int FROM movimientos_insumos) AS consumos,
               (SELECT count(*)::int FROM solicitudes_fiscales) AS solicitudes,
               (SELECT stock_actual FROM insumos WHERE id=1) AS stock,
               (SELECT version FROM cuentas_mesa WHERE id=$1) AS version
    `, [cuentaId]);
    return fila;
}

const inicial = { planes: 0, cobros: 0, vendido: 0, movimientos: 0, pagos: 0, detalles: 0, consumos: 0, solicitudes: 0, stock: 100, version: 1 };

test('Bs 100 en tres recibos, mixto y repetición antes y después del cierre', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref } = await preparar(local);
        const vista = await ejecutar(() => consultarDivisionMesa(1, { ...ref, plan: iguales }));
        assert.equal(vista.pendienteCentavos, 10000);
        assert.equal(vista.divisionPersistida, false);
        assert.deepEqual(vista.partes.map(p => p.netoCentavos), [3333, 3333, 3334]);
        assert.deepEqual(await saldo(local), inicial);
        const primero = await ejecutar(() => cobrarParteMesa(1, {
            ...ref, plan: iguales, parte: 1, pago: { claveVenta: randomUUID(), metodoPago: 'efectivo', montoRecibido: 40 }
        }));
        assert.deepEqual([primero.montoTotal, primero.cambio, primero.cerrada], [33.33, 6.67, false]);
        const ref2 = { ...ref, version: primero.version };
        const segunda = {
            ...ref2, parte: 2, pago: {
                claveVenta: randomUUID(), metodoPago: 'mixto', montoEfectivo: 13.33, montoQr: 20, montoRecibido: 15, cambioEntregado: 1.67
            }
        };
        const alCancelar = await ejecutar(() => consultarDivisionMesa(1, ref2));
        assert.deepEqual([alCancelar.pagadoCentavos, alCancelar.pendienteCentavos], [3333, 6667]);
        assert.deepEqual(alCancelar.partes.map(p => p.estado), ['pagada', 'libre', 'libre']);
        assert.deepEqual([alCancelar.lineas[0].cantidadPagada, alCancelar.lineas[0].cantidadLibre], [0.3333, 0.6667]);
        await assert.rejects(ejecutar(() => cerrarCaja(1, 33.33, 1, 0)), { status: 409 });

        const segundo = await ejecutar(() => cobrarParteMesa(1, segunda));
        assert.equal(segundo.montoTotal, 33.33);
        assert.deepEqual(await ejecutar(() => cobrarParteMesa(1, segunda)), { ...segundo, repetida: true });
        await assert.rejects(ejecutar(() => cobrarParteMesa(1, { ...segunda, pago: { ...segunda.pago, montoRecibido: 16 } })), { status: 409 });
        await assert.rejects(ejecutar(() => cobrarParteMesa(3, segunda)), { status: 409 });
        const tercera = await ejecutar(() => cobrarParteMesa(1, {
            ...ref, version: segundo.version, parte: 3, pago: qr(33.34)
        }));
        assert.equal(tercera.cerrada, true);
        const cerrada = await ejecutar(() => consultarDivisionMesa(1, { ...ref, version: tercera.version }));
        assert.deepEqual([cerrada.pendienteCentavos, cerrada.lineas[0].cantidadPagada, cerrada.lineas[0].cantidadLibre], [0, 1, 0]);
        assert.deepEqual(cerrada.partes.map(p => p.estado), ['pagada', 'pagada', 'pagada']);
        assert.equal((await ejecutar(() => listarMesas(1, ref)))[0].estado, 'libre');
        const cierre = await ejecutar(() => cerrarCaja(1, 46.66, 1, 53.34));
        assert.equal(cierre.ventasTotalesTurno, 100);
        assert.deepEqual(await ejecutar(() => cobrarParteMesa(1, segunda)), { ...segundo, repetida: true });
        assert.deepEqual(await saldo(local), { planes: 1, cobros: 3, vendido: 10000, movimientos: 3, pagos: 4,
            detalles: 3, consumos: 3, solicitudes: 0, stock: 90, version: 4 });
        const { rows } = await local.query(`
            SELECT m.monto::text, m.tipo_comprobante, m.nro_recibo_interno, d.cantidad,
                   d.subtotal::text, c.cantidad AS consumo, o.nombre
            FROM movimientos m JOIN detalle_movimientos d ON d.movimiento_id=m.id
            JOIN movimientos_insumos c ON c.movimiento_id=m.id
            JOIN detalle_movimientos_modificadores o ON o.detalle_movimiento_id=d.id ORDER BY m.id
        `);
        assert.deepEqual(rows.map(r => [r.monto, r.tipo_comprobante, r.cantidad, r.subtotal, r.consumo, r.nombre]), [
            ['33.33', 'recibo', 0.3333, '33.33', 3.333, 'Grande'],
            ['33.33', 'recibo', 0.3333, '33.33', 3.333, 'Grande'],
            ['33.34', 'recibo', 0.3334, '33.34', 3.334, 'Grande']
        ]);
        assert.equal(new Set(rows.map(r => r.nro_recibo_interno)).size, 3);
    }));

test('dos operadores de un turno disputan la misma parte y el ganador solo se confirma una vez', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref } = await preparar(local);
        const pedidos = [1, 3].map(() => ({ ...ref, plan: iguales, parte: 2, pago: qr(33.33) }));
        const resultados = await Promise.allSettled(pedidos.map((pedido, i) => ejecutar(() => cobrarParteMesa([1, 3][i], pedido))));
        const i = resultados.findIndex(r => r.status === 'fulfilled');
        if (i < 0) throw resultados[0].reason;
        assert.equal(resultados[1 - i].reason.status, 409);
        const ganador = resultados[i].value;
        const actor = [1, 3][i];
        const repetidos = await Promise.all([1, 2].map(() => ejecutar(() => cobrarParteMesa(actor, pedidos[i]))));
        assert.deepEqual(repetidos, Array(2).fill({ ...ganador, repetida: true }));
        await assert.rejects(ejecutar(() => cobrarParteMesa(actor, { ...ref, version: 2, parte: 2, pago: qr(33.33) })), { status: 409 });
        assert.deepEqual(await saldo(local), { planes: 1, cobros: 1, vendido: 3333, movimientos: 1, pagos: 1,
            detalles: 1, consumos: 1, solicitudes: 0, stock: 96.667, version: 2 });
    }));

test('rechazos por pago, fiscalidad, catálogo, existencia y fallo posterior al Kardex son atómicos', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref } = await preparar(local);
        const solicitud = { ...ref, plan: iguales, parte: 1, pago: qr(33.33) };
        await assert.rejects(ejecutar(() => cobrarParteMesa(1, { ...solicitud, pago: qr(33.32) })), /importe enviado/);
        assert.deepEqual(await saldo(local), inicial);
        await local.query('UPDATE configuracion_negocio SET emite_factura = 1 WHERE id=1');
        await assert.rejects(ejecutar(() => cobrarParteMesa(1, solicitud)), { status: 422 });
        assert.deepEqual(await saldo(local), inicial);
        await local.query('UPDATE configuracion_negocio SET emite_factura = 0 WHERE id=1');
        await local.query('UPDATE productos SET precio = 99.01 WHERE id=1');
        await assert.rejects(ejecutar(() => cobrarParteMesa(1, solicitud)), { status: 409 });
        assert.deepEqual(await saldo(local), inicial);
        await local.query('UPDATE productos SET precio = 99 WHERE id=1');
        await local.query('UPDATE insumos SET stock_actual = 1 WHERE id=1');
        await assert.rejects(ejecutar(() => cobrarParteMesa(1, solicitud)), /Stock insuficiente/);
        assert.deepEqual(await saldo(local), { ...inicial, stock: 1 });
        await local.query('UPDATE insumos SET stock_actual = 100 WHERE id=1');
        await local.query(`
            CREATE FUNCTION rechazar_cobro_prueba() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF current_setting('pos.fallar_division', true) = 'si' THEN
                    RAISE EXCEPTION 'Fallo simulado después del Kardex';
                END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER rechazar_cobro_prueba BEFORE INSERT ON cobros_division_mesa
                FOR EACH ROW EXECUTE FUNCTION rechazar_cobro_prueba();
        `);
        const fallar = peticion => ejecutar(() => enTransaccion(async () => {
            await runQuery("SELECT set_config('pos.fallar_division', 'si', true)");
            return cobrarParteMesa(1, peticion);
        }));
        await assert.rejects(fallar(solicitud), /después del Kardex/);
        assert.deepEqual(await saldo(local), inicial);
        await ejecutar(() => cobrarParteMesa(1, solicitud));
        const segunda = { ...ref, version: 2, parte: 2, pago: qr(33.33) };
        const despuesDePrimera = await saldo(local);
        await assert.rejects(fallar(segunda), /después del Kardex/);
        assert.deepEqual(await saldo(local), despuesDePrimera);
        await ejecutar(() => cobrarParteMesa(1, segunda));
        assert.equal((await saldo(local)).vendido, 6666);
    }));

test('descuento y cantidades por línea quedan congelados y bloquean las operaciones anteriores', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref, alta } = await preparar(local);
        const plan = {
            modo: 'por_lineas', partes: [[{ linea: 1, cantidad: 0.25 }], [{ linea: 1, cantidad: 0.75 }]],
            descuentoTotal: 0.03, motivoDescuento: 'Descuento de mesa'
        };
        const primero = await ejecutar(() => cobrarParteMesa(4, { ...ref, plan, parte: 1, pago: qr(24.99) }));
        assert.equal(primero.montoTotal, 24.99);
        const pendiente = { ...ref, version: 2 };
        const antes = await saldo(local);
        await assert.rejects(ejecutar(() => guardarCuentaMesa(1, { ...alta, version: 2 })), { code: 'P1801' });
        await assert.rejects(ejecutar(() => cobrarMesa(1, { ...pendiente, pago: qr(100) })), { code: 'P1801' });
        await assert.rejects(ejecutar(() => trasladarMesa(1, { ...pendiente, destinoId, versionDestino: 0,
            claveTraslado: randomUUID(), motivo: 'Solicitud de cliente' })), { code: 'P1801' });
        await assert.rejects(ejecutar(() => anularMovimientoConPermiso(3, primero.movimientoId, 'Prueba de reversión')), { code: 'P1802' });
        const actor = { id: 3, rol: 'admin', tenantId: ref.tenantIdEsperado };
        const { rows: [detalle] } = await local.query('SELECT id FROM detalle_movimientos WHERE movimiento_id=$1', [primero.movimientoId]);
        const devolucion = { ventaId: Number(primero.movimientoId), lineas: [{ detalleId: Number(detalle.id), cantidad: 0.25, reponer: true }] };
        const previa = await ejecutar(() => previsualizarDevolucion(actor, devolucion));
        await assert.rejects(ejecutar(() => registrarDevolucion(actor, {
            ...devolucion, revision: previa.revision, clave: randomUUID(), motivo: 'Prueba de devolución'
        })), { code: 'P1802' });
        assert.deepEqual(await saldo(local), antes);
        // Consumir el resto usa la receta congelada y las existencias vigentes.
        await local.query('UPDATE recetas SET cantidad_requerida=20 WHERE producto_id=1');
        const ultimo = await ejecutar(() => cobrarParteMesa(1, { ...pendiente, parte: 2, pago: qr(74.98) }));
        assert.equal(ultimo.montoTotal, 74.98);
        assert.equal(ultimo.cerrada, true);
        const { rows } = await local.query('SELECT subtotal_bruto::text, descuento_total::text, motivo_descuento FROM movimientos ORDER BY id');
        assert.deepEqual(rows, [
            { subtotal_bruto: '25', descuento_total: '0.01', motivo_descuento: 'Descuento de mesa' },
            { subtotal_bruto: '75', descuento_total: '0.02', motivo_descuento: 'Descuento de mesa' }
        ]);
        assert.equal((await saldo(local)).stock, 90);
        await ejecutar(() => anularMovimientoConPermiso(3, ultimo.movimientoId, 'Reversión después de conciliar'));
        assert.equal((await saldo(local)).stock, 97.5);
    }));

test('acceso por sesión operativa y aislamiento con UUID e IDs locales coincidentes', opciones, () =>
    conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const uno = await preparar(a);
        const dos = await preparar(b);
        const solicitud = { ...uno.ref, plan: iguales, parte: 1, pago: qr(33.33) };
        await assert.rejects(dos.ejecutar(() => consultarDivisionMesa(1, uno.ref)), { status: 403 });
        await assert.rejects(dos.ejecutar(() => cobrarParteMesa(1, solicitud)), { status: 403 });
        for (const actor of [2, 5]) {
            await assert.rejects(uno.ejecutar(() => consultarDivisionMesa(actor, uno.ref)), { status: 403 });
            await assert.rejects(uno.ejecutar(() => cobrarParteMesa(actor, solicitud)), { status: 403 });
        }
        await a.query('UPDATE usuarios SET activo=0 WHERE id=1');
        await assert.rejects(uno.ejecutar(() => cobrarParteMesa(1, solicitud)), { status: 403 });
        await assert.rejects(uno.ejecutar(() => cobrarParteMesa(3, { ...solicitud, apertura: 1 })), { status: 409 });
        await uno.ejecutar(() => cobrarParteMesa(3, solicitud));
        assert.equal((await saldo(a)).vendido, 3333);
        assert.deepEqual(await saldo(b), inicial);
    }));

test('v17 a v18 conserva cuentas existentes y revierte una instalación incompleta', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref } = await preparar(local, true);
        const historial = await verificarHistorial(local, 17);
        const antes = (await local.query('SELECT * FROM cuentas_mesa')).rows;
        await assert.rejects(ejecutarMigracionesEnPool(local, () => { throw new Error('corte de prueba'); }), /corte de prueba/);
        assert.deepEqual(await verificarHistorial(local, 17), historial);
        assert.deepEqual((await local.query("SELECT to_regclass('divisiones_mesa') AS division")).rows, [{ division: null }]);
        await actualizar(local, historial);
        await actualizar(local, await verificarHistorial(local));
        assert.deepEqual((await local.query('SELECT * FROM cuentas_mesa')).rows, antes);
        assert.deepEqual(await saldo(local), inicial);
        const venta = await ejecutar(() => cobrarParteMesa(1, { ...ref, plan: iguales, parte: 1, pago: qr(33.33) }));
        assert.equal(venta.montoTotal, 33.33);
    }));

test('las acciones resuelven usuario y negocio con cookie simulada, sesión y registro PostgreSQL', opciones, () =>
    conBasesPostgres(['control', 'tienda'], async ({ control, tienda }, plan) => {
        const { ref } = await preparar(tienda);
        const tenantId = ref.tenantIdEsperado;
        const { consultarDivisionMesaAction, cobrarParteMesaAction } = await import('../../server/actions/division.actions.js');
        const cabeceras = require.resolve('next/headers');
        require(cabeceras);
        const original = require.cache[cabeceras].exports;
        const entorno = { SESSION_SECRET: process.env.SESSION_SECRET, TENANCY_MODE: process.env.TENANCY_MODE };
        let token;
        try {
            Object.assign(process.env, {
                SESSION_SECRET: randomUUID(), TENANCY_MODE: 'AWS_MULTI_TENANT',
                TENANT_DATABASE_URLS_JSON: JSON.stringify({ tienda: plan.tienda.url }),
                CONTROL_DATABASE_URL: plan.control.url
            });
            await ejecutarMigracionesControl();
            await control.query(`
                INSERT INTO control_tenants (tenant_id, nombre, slug, database_name) VALUES ($1, 'Tienda', 'tienda', $2)
            `, [tenantId, plan.tienda.base]);
            require.cache[cabeceras].exports = { ...original, cookies: async () => ({ get: () => ({ value: token }) }) };
            const solicitud = { ...ref, plan: iguales, parte: 1, pago: qr(33.33) };
            assert.equal((await cobrarParteMesaAction(solicitud)).status, 401);
            token = await crearTokenSesion({ id: 5, rol: 'developer', tenantId });
            assert.equal((await cobrarParteMesaAction(solicitud)).status, 403);
            token = await crearTokenSesion({ id: 3, rol: 'admin', tenantId });
            assert.equal((await consultarDivisionMesaAction({ ...ref, tenantIdEsperado: randomUUID() })).status, 403);
            assert.equal((await cobrarParteMesaAction({ ...solicitud, usuarioId: 1 })).status, 400);
            const vista = await consultarDivisionMesaAction({ ...ref, plan: iguales });
            assert.equal(vista.ok, true, vista.error);
            assert.equal(vista.data.pendienteCentavos, 10000);
            const cobro = await cobrarParteMesaAction(solicitud);
            assert.equal(cobro.ok, true, cobro.error);
            assert.equal((await tienda.query('SELECT usuario_id FROM movimientos')).rows[0].usuario_id, '3');
            await tienda.query('UPDATE sesiones_admin SET revocada_en = now() WHERE usuario_id = 3');
            assert.equal((await cobrarParteMesaAction(solicitud)).status, 401);
            assert.equal((await saldo(tienda)).vendido, 3333);
        } finally {
            require.cache[cabeceras].exports = original;
            for (const [clave, valor] of Object.entries(entorno)) {
                if (valor === undefined) delete process.env[clave];
                else process.env[clave] = valor;
            }
        }
    }));

test('si otra parte perdería consumo por precisión, el rechazo ocurre antes de la primera venta', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref } = await preparar(local);
        await local.query('UPDATE recetas SET cantidad_requerida = 0.0001 WHERE producto_id=1');
        const solicitud = { ...ref, plan: iguales, parte: 2, pago: qr(33.33) };
        await assert.rejects(ejecutar(() => cobrarParteMesa(1, solicitud)), /consumo de una parte queda en cero/);
        assert.deepEqual(await saldo(local), inicial);
    }));

test('el cupo de un combo y sus componentes se consumen una vez al cobrar en orden distinto', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref, alta } = await preparar(local);
        await local.query(`
            INSERT INTO productos (nombre, precio, tipo_inventario, limite_maximo_activo,
                                   limite_unidades_total, limite_unidades_restante)
            VALUES ('Doble',100,'combo',1,1,1);
            INSERT INTO combo_componentes (combo_producto_id, componente_producto_id, cantidad) VALUES (2,1,2);
        `);
        const cuenta = await ejecutar(() => guardarCuentaMesa(1, {
            ...alta, version: 1, lineas: [{ productoId: 2, cantidad: 1 }]
        }));
        let version = cuenta.version;
        const cupo = async () => (await local.query('SELECT limite_unidades_restante FROM productos WHERE id=2')).rows[0].limite_unidades_restante;
        for (const [parte, monto, restante] of [[3, 33.34, 0.6666], [1, 33.33, 0.3333], [2, 33.33, 0]]) {
            const datos = { ...ref, version, parte, pago: qr(monto), plan: parte === 3 ? iguales : null };
            const venta = await ejecutar(() => cobrarParteMesa(1, datos));
            assert.equal(await cupo(), restante);
            assert.equal(venta.cerrada, parte === 2);
            version = venta.version;
        }
        assert.equal((await saldo(local)).stock, 80);
        const { rows } = await local.query('SELECT cantidad_total FROM detalle_movimientos_combos ORDER BY id');
        assert.deepEqual(rows.map(fila => fila.cantidad_total), [0.6668, 0.6666, 0.6666]);
    }));

test('la última parte exige conciliar pagos y líneas persistidos antes de liberar la mesa', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const { ejecutar, ref } = await preparar(local);
        const plan = { modo: 'iguales', personas: 2 };
        await ejecutar(() => cobrarParteMesa(1, { ...ref, plan, parte: 1, pago: qr(50) }));
        const anterior = await saldo(local);
        const ultima = { ...ref, version: 2, parte: 2, pago: qr(50) };
        await local.query(`
            CREATE FUNCTION alterar_parte_prueba() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF current_setting('pos.alterar', true) = TG_TABLE_NAME THEN
                    IF TG_TABLE_NAME = 'movimientos_pagos' THEN
                        NEW.monto := NEW.monto - 0.01;
                    ELSE
                        NEW.cantidad := NEW.cantidad - 0.0001;
                    END IF;
                END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER alterar_pago BEFORE INSERT ON movimientos_pagos
                FOR EACH ROW EXECUTE FUNCTION alterar_parte_prueba();
            CREATE TRIGGER alterar_detalle BEFORE INSERT ON detalle_movimientos
                FOR EACH ROW EXECUTE FUNCTION alterar_parte_prueba();
        `);
        for (const tabla of ['movimientos_pagos', 'detalle_movimientos']) {
            await assert.rejects(ejecutar(() => enTransaccion(async () => {
                await runQuery("SELECT set_config('pos.alterar', $1, true)", [tabla]);
                return cobrarParteMesa(1, ultima);
            })), { code: 'P1801' });
            assert.deepEqual(await saldo(local), anterior);
            assert.equal((await ejecutar(() => listarMesas(1, ref)))[0].estado, 'ocupada');
        }
        const resultados = await Promise.all([1, 2].map(() => ejecutar(() => cobrarParteMesa(1, ultima))));
        assert.deepEqual(resultados.map(r => r.repetida).sort(), [false, true]);
        assert.equal(resultados[0].movimientoId, resultados[1].movimientoId);
        assert.equal((await saldo(local)).vendido, 10000);
        assert.equal((await saldo(local)).stock, 90);
    }));
