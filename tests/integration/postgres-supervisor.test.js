const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTokenSesion, obtenerUsuarioSesion, NOMBRE_COOKIE_SESION } = require('../../server/lib/sesion');
const { ejecutarMigracionesEnPool, crearEsquemaDePrueba } = require('../../database/migraciones-tenant');
const { enTransaccion, ejecutarConContextoTenant, getQuery, runQuery } = require('../../server/repositories/db');
const { crearUsuario, cambiarPasswordConPermiso, verificarUsuario } = require('../../server/repositories/auth.repo');
const { emparejarDispositivo, revocarDispositivo } = require('../../server/repositories/dispositivos.repo');
const { registrarVentaCompleta, solicitarAutorizacionDescuento } = require('../../server/repositories/ventas.repo');
const { configurarPinSupervisor, revocarPinSupervisor, cancelarAutorizacion } = require('../../server/repositories/supervisor.repo');

async function prepararNegocio(pool) {
    await ejecutarMigracionesEnPool(pool);
    const contexto = contextoOperativo(pool);
    return ejecutarConContextoTenant(contexto, async () => {
        const password = 'A1' + randomBytes(16).toString('hex');
        const admin = await crearUsuario('Responsable', password, 'admin');
        const cajero = await crearUsuario('Operador', String(randomInt(1000, 10000)), 'user');
        const terminal = await emparejarDispositivo({
            administradorId: admin, nombre: 'Terminal', clavePublica: randomBytes(32).toString('hex')
        });
        await runQuery("INSERT INTO cajas_fisicas (nombre) VALUES ('Principal')");
        const caja = await getQuery('INSERT INTO cajas (usuario_id, monto_inicial) VALUES ($1, 0) RETURNING id', [cajero]);
        await runQuery("INSERT INTO productos (nombre, precio, tipo_inventario) VALUES ('Café', 10, 'receta'), ('Otro', 10, 'libre')");
        await runQuery("INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ('Grano', 'g', 50, 1)");
        await runQuery('INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (1, 1, 5)');
        const venta = {
            usuarioId: cajero, cajaId: caja.id, claveVenta: randomUUID(),
            items: [{ productoId: 1, cantidad: 1, modificadores: [] }],
            metodoPago: 'efectivo', descuento: 2, motivoDescuento: 'Atención comercial'
        };
        const pin = String(randomInt(100000, 500000));
        const configurar = () => configurarPinSupervisor(admin, password, pin);
        const solicitar = (cambios = {}) => solicitarAutorizacionDescuento(cajero, terminal.id, {
            nombreUsuario: 'Responsable', pin, subtotalBruto: 10, venta, ...cambios
        });
        const cobrar = (autorizacionId, cambios = {}) => registrarVentaCompleta({
            ...venta, deviceId: terminal.id, autorizacionId, ...cambios
        });
        return { contexto, admin, password, cajero, terminal, venta, pin, configurar, solicitar, cobrar };
    });
}

function prueba(nombre, ejecutar) {
    test(nombre, () => conBasesPostgres(['local'], async ({ local }) => {
        const datos = await prepararNegocio(local);
        return ejecutarConContextoTenant(datos.contexto, () => ejecutar(datos));
    }));
}

function estadoComercial() {
    return getQuery(`
        SELECT (SELECT count(*)::int FROM movimientos) AS ventas,
               (SELECT count(*)::int FROM detalle_movimientos) AS detalles,
               (SELECT count(*)::int FROM movimientos_pagos) AS pagos,
               (SELECT count(*)::int FROM movimientos_insumos) AS kardex,
               (SELECT stock_actual FROM insumos WHERE id = 1) AS stock,
               (SELECT count(*)::int FROM eventos_auditoria) AS eventos,
               (SELECT count(*)::int FROM solicitudes_fiscales) AS solicitudes
    `);
}

prueba('VENTA-004 · el cajero conserva el 15 % y no puede atribuirse permisos administrativos', async ({ venta }) => {
    const antes = await estadoComercial();
    for (const descuento of [1.51, 2]) {
        await assert.rejects(registrarVentaCompleta({ ...venta, rol: 'admin', descuento }), /15%/);
        assert.deepEqual(await estadoComercial(), antes);
    }
    const permitida = await registrarVentaCompleta({ ...venta, descuento: 1.50 });
    assert.equal(permitida.montoTotal, 8.50);
});

prueba('VENTA-004 · dos solicitudes y dos cobros simultáneos dejan Bs 8 y un solo consumo del cajero',
    async ({ configurar, solicitar, cobrar, admin, password, cajero, terminal, venta }) => {
        await configurar();
        const [a, b] = await Promise.all([solicitar(), solicitar()]);
        assert.deepEqual(a, b);
        assert.deepEqual(Object.keys(a).sort(), ['autorizacionId', 'expiraEn']);
        const { autorizacionId } = a;
        const resultados = await Promise.all([cobrar(autorizacionId), cobrar(autorizacionId)]);
        assert.equal(resultados.filter(r => r.repetida).length, 1);
        assert.equal(resultados[0].movimientoId, resultados[1].movimientoId);
        for (const resultado of resultados) assert.equal(resultado.montoTotal, 8);
        const movimiento = resultados[0].movimientoId;
        assert.deepEqual(await estadoComercial(), {
            ventas: 1, detalles: 1, pagos: 1, kardex: 1, stock: 45, eventos: 1, solicitudes: 0
        });
        assert.deepEqual(await getQuery(`
            SELECT m.usuario_id, c.usuario_id AS titular, k.usuario_id AS consumo, m.subtotal_bruto,
                   m.descuento_total, m.monto, p.monto AS efectivo, m.motivo_descuento,
                   a.aprobador_id, a.dispositivo_id, a.consumida_en IS NOT NULL AS usada,
                   e.actor_id, e.motivo, e.despues->>'aprobador_id' AS aprobador
            FROM movimientos m JOIN cajas c ON m.caja_id = c.id
            JOIN movimientos_pagos p ON p.movimiento_id = m.id AND p.metodo_pago = 'efectivo'
            JOIN movimientos_insumos k ON k.movimiento_id = m.id
            JOIN autorizaciones_descuento a ON a.movimiento_id = m.id
            JOIN eventos_auditoria e ON e.entidad_id = m.id AND e.evento = 'descuento_supervisado'
            WHERE m.id = $1 AND a.id = $2
        `, [movimiento, autorizacionId]), {
            usuario_id: cajero, titular: cajero, consumo: cajero, subtotal_bruto: 10, descuento_total: 2,
            monto: 8, efectivo: 8, motivo_descuento: 'Atención comercial', aprobador_id: admin,
            dispositivo_id: terminal.id, usada: true, actor_id: cajero, motivo: 'Atención comercial', aprobador: String(admin)
        });
        await revocarPinSupervisor(admin, password);
        await runQuery("UPDATE cajas SET estado = 'cerrada', fecha_cierre = NOW() WHERE id = $1", [venta.cajaId]);
        const antes = await estadoComercial();
        const repetida = await cobrar(autorizacionId, { claveVenta: venta.claveVenta.toUpperCase() });
        assert.equal(repetida.movimientoId, movimiento);
        assert.equal(repetida.repetida, true);
        for (const cambios of [{ descuento: 3 }, { metodoPago: 'qr' }, { autorizacionId: randomUUID() },
            { items: [{ productoId: 1, cantidad: 2 }] }, { items: [{ productoId: 1, cantidad: 1, modificadores: [1] }] },
            { autorizacionId: null }, { items: [{ productoId: 2, cantidad: 1 }] }]) {
            await assert.rejects(cobrar(autorizacionId, cambios), { status: 409 });
        }
        assert.deepEqual(await estadoComercial(), antes);
    });

test('AUTH-004 · la misma cookie firmada conserva usuario, terminal y turno al aprobar y cobrar', () =>
    conBasesPostgres(['control', 'local'], async ({ control, local }, plan) => {
        const { contexto, cajero, terminal, pin, venta, configurar } = await prepararNegocio(local);
        const entorno = {
            CONTROL_DATABASE_URL: plan.control.url, TENANCY_MODE: 'AWS_MULTI_TENANT',
            TENANT_HOST_SUFFIX: 'fase2.test', TENANT_DATABASE_URLS_JSON: JSON.stringify({ fixture: plan.local.url }),
            SESSION_SECRET: randomBytes(32).toString('hex')
        };
        const anterior = Object.keys(entorno).map(clave => [clave, process.env[clave]]);
        Object.assign(process.env, entorno);
        try {
            await ejecutarMigracionesControl();
            await control.query(`
                INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
                VALUES ($1, 'Local', 'fixture', $2)
            `, [contexto.tenantId, plan.local.base]);
            const token = await crearTokenSesion({
                tenantId: contexto.tenantId, rol: 'user', nombre: 'Operador', id: cajero, deviceId: terminal.id
            });
            const request = { headers: new Headers({
                host: 'fixture.fase2.test', cookie: `${NOMBRE_COOKIE_SESION}=${token}`
            }) };
            const usuario = await obtenerUsuarioSesion(request);
            assert.equal(usuario.rol, 'user');
            await ejecutarConContextoTenant(contexto, async () => {
                await configurar();
                const { autorizacionId } = await solicitarAutorizacionDescuento(usuario.id, usuario.deviceId, {
                    nombreUsuario: 'Responsable', pin, subtotalBruto: 10, venta
                });
                const sesion = await obtenerUsuarioSesion(request);
                assert.deepEqual(sesion, usuario);
                await registrarVentaCompleta({ ...venta, usuarioId: sesion.id, deviceId: sesion.deviceId, autorizacionId });
                assert.deepEqual(await obtenerUsuarioSesion(request), usuario);
                assert.deepEqual(await getQuery(`
                    SELECT c.usuario_id, SUM(p.monto) AS efectivo, (SELECT COUNT(*)::int FROM sesiones_admin) AS sesiones
                    FROM cajas c JOIN movimientos m ON c.id = m.caja_id AND c.usuario_id = m.usuario_id
                    JOIN movimientos_pagos p ON p.movimiento_id = m.id
                    WHERE c.estado = 'abierta' AND p.metodo_pago = 'efectivo' GROUP BY c.usuario_id
                `), { usuario_id: cajero, efectivo: 8, sesiones: 0 });
            });
        } finally {
            for (const [clave, valor] of anterior) {
                if (valor === undefined) delete process.env[clave];
                else process.env[clave] = valor;
            }
        }
    }));

prueba('VENTA-004 · un fallo tras el consumo revierte todo y una clave distinta nunca reutiliza la aprobación',
    async ({ configurar, solicitar, cobrar }) => {
        await configurar();
        const { autorizacionId: id } = await solicitar();
        const antes = await estadoComercial();
        await assert.rejects(enTransaccion(async () => {
            await cobrar(id);
            assert.equal((await estadoComercial()).stock, 45);
            assert.ok((await getQuery('SELECT consumida_en FROM autorizaciones_descuento')).consumida_en);
            throw new Error('Fallo antes del commit');
        }), /Fallo antes del commit/);
        assert.deepEqual(await estadoComercial(), antes);
        assert.deepEqual(await getQuery('SELECT movimiento_id, consumida_en FROM autorizaciones_descuento'),
            { movimiento_id: null, consumida_en: null });
        const [correcta, ajena] = await Promise.allSettled([cobrar(id), cobrar(id, { claveVenta: randomUUID() })]);
        assert.equal(correcta.value.montoTotal, 8);
        assert.equal(ajena.reason.status, 403);
        await assert.rejects(cobrar(id, { claveVenta: randomUUID() }), { status: 403 });
        assert.deepEqual(await estadoComercial(), {
            ventas: 1, detalles: 1, pagos: 1, kardex: 1, stock: 45, eventos: 1, solicitudes: 0
        });
    });

prueba('AUTH-004 · la vigencia, la rotación, la baja y el cambio de rol o contraseña invalidan la aprobación',
    async ({ configurar, solicitar, cobrar, admin, password, pin }) => {
        const antes = await estadoComercial();
        await configurar();
        const { autorizacionId: id } = await solicitar();
        await runQuery("UPDATE autorizaciones_descuento SET expira_en = NOW() - interval '1 second' WHERE id = $1", [id]);
        await assert.rejects(cobrar(id), { status: 403 });
        const { autorizacionId: segunda } = await solicitar();
        await runQuery("UPDATE pines_supervisor SET expira_en = NOW() - interval '1 second' WHERE usuario_id = $1", [admin]);
        await assert.rejects(cobrar(segunda), { status: 403 });
        await assert.rejects(solicitar(), { status: 403 });
        for (const invalidar of [
            configurar, () => revocarPinSupervisor(admin, password),
            () => runQuery('UPDATE usuarios SET activo = 0 WHERE id = $1', [admin]),
            () => runQuery("UPDATE usuarios SET rol = 'developer' WHERE id = $1", [admin]),
            () => cambiarPasswordConPermiso(admin, admin, password + 'x', password)
        ]) {
            await configurar();
            const autorizacion = await solicitar();
            await invalidar();
            await assert.rejects(cobrar(autorizacion.autorizacionId), { status: 403 });
            await runQuery("UPDATE usuarios SET activo = 1, rol = 'admin' WHERE id = $1", [admin]);
            await assert.rejects(cobrar(autorizacion.autorizacionId), { status: 403 });
        }
        await assert.rejects(solicitar(), { status: 403 });
        const titular = await crearUsuario('Titular', password, 'propietario');
        await configurarPinSupervisor(titular, password, pin);
        assert.ok((await solicitar({ nombreUsuario: 'Titular' })).autorizacionId);
        assert.deepEqual(await estadoComercial(), { ...antes, eventos: 1 });
        assert.deepEqual(await getQuery(`
            SELECT entidad, entidad_id, evento, actor_id, antes, despues, motivo FROM eventos_auditoria
        `), {
            entidad: 'usuarios', entidad_id: admin, evento: 'cambio_credencial', actor_id: admin,
            antes: null, despues: null, motivo: null
        });
    });

prueba('AUTH-004 · cierre, reapertura y revocación de terminal impiden usar una aprobación previa',
    async ({ configurar, solicitar, cobrar, admin, terminal, venta }) => {
        await configurar();
        const { autorizacionId: id } = await solicitar();
        await runQuery("UPDATE cajas SET estado = 'cerrada', fecha_cierre = NOW() WHERE id = $1", [venta.cajaId]);
        await assert.rejects(cobrar(id), /no está abierta/);
        await runQuery(`UPDATE cajas SET estado = 'abierta', veces_reabierta = 1,
            historial_reaperturas = 'Revisión' WHERE id = $1`, [venta.cajaId]);
        await assert.rejects(cobrar(id), { status: 403 });
        const { autorizacionId: nueva } = await solicitar();
        await revocarDispositivo({ administradorId: admin, dispositivoId: terminal.id });
        await assert.rejects(cobrar(nueva), { status: 403 });
        await assert.rejects(solicitar(), { status: 403 });
        assert.equal((await estadoComercial()).ventas, 0);
    });

test('AUTH-004 · dos negocios con los mismos identificadores locales aíslan PIN, aprobación y cobro', () =>
    conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const uno = await prepararNegocio(a);
        const dos = await prepararNegocio(b);
        dos.venta.claveVenta = uno.venta.claveVenta;
        assert.deepEqual([uno.cajero, uno.admin, uno.terminal.id, uno.venta.cajaId],
            [dos.cajero, dos.admin, dos.terminal.id, dos.venta.cajaId]);
        const aprobada = await ejecutarConContextoTenant(uno.contexto, async () => {
            await uno.configurar();
            return uno.solicitar();
        });
        await ejecutarConContextoTenant(dos.contexto, async () => {
            const otroPin = String(randomInt(500000, 1000000));
            await configurarPinSupervisor(dos.admin, dos.password, otroPin);
            await assert.rejects(dos.solicitar({ pin: uno.pin }), { status: 403 });
            await assert.rejects(dos.cobrar(aprobada.autorizacionId), { status: 403 });
            assert.equal((await estadoComercial()).ventas, 0);
            const propia = await dos.solicitar({ pin: otroPin });
            assert.equal((await dos.cobrar(propia.autorizacionId)).montoTotal, 8);
        });
        await ejecutarConContextoTenant(uno.contexto, async () => {
            assert.equal((await estadoComercial()).ventas, 0);
            assert.equal((await uno.cobrar(aprobada.autorizacionId)).montoTotal, 8);
        });
    }));

test('v14 a vigente · rollback, reintento y conservación del movimiento histórico sin PIN implícito', () =>
    conBasesPostgres(['anterior'], async ({ anterior }) => {
        const { VERSION_VIGENTE } = require('../fixtures/migrations');
        await crearEsquemaDePrueba(anterior, 14);
        const contexto = contextoOperativo(anterior);
        await ejecutarConContextoTenant(contexto, async () => {
            const id = await crearUsuario('Titular', 'A1' + randomBytes(16).toString('hex'), 'admin');
            await runQuery("INSERT INTO cajas_fisicas (nombre) VALUES ('Local')");
            await runQuery('INSERT INTO cajas (usuario_id, monto_inicial) VALUES ($1, 0)', [id]);
            await runQuery("INSERT INTO productos (nombre, precio) VALUES ('Artículo', 10)");
            await registrarVentaCompleta({
                usuarioId: id, cajaId: 1, items: [{ productoId: 1, cantidad: 1 }],
                metodoPago: 'efectivo', descuento: 2, claveVenta: randomUUID()
            });
        });
        const historico = async () => (await anterior.query(`
            SELECT to_jsonb(m) AS venta, to_jsonb(p) AS pago, to_jsonb(d) AS detalle
            FROM movimientos m JOIN movimientos_pagos p ON m.id = p.movimiento_id
            JOIN detalle_movimientos d ON m.id = d.movimiento_id
        `)).rows;
        const antes = await historico();
        assert.equal(antes[0].pago.monto, 8);
        await assert.rejects(ejecutarMigracionesEnPool(anterior, () => { throw new Error('Interrupción v15'); }),
            /Interrupción v15/);
        assert.deepEqual((await anterior.query(`
            SELECT max(version) AS version, to_regclass('pines_supervisor') AS pines FROM schema_migrations
        `)).rows, [{ version: 14, pines: null }]);
        for (let i = 0; i < 2; i++) {
            assert.equal(await ejecutarMigracionesEnPool(anterior), VERSION_VIGENTE);
            assert.deepEqual(await historico(), antes.map(({ venta, pago, detalle }) => ({
                venta, pago: { ...pago, pago_origen_id: null }, detalle: { ...detalle, consumo_congelado: null }
            })));
            assert.equal((await anterior.query('SELECT 1 FROM pines_supervisor')).rowCount, 0);
            assert.equal((await anterior.query('SELECT 1 FROM autorizaciones_descuento')).rowCount, 0);
        }
    }));

prueba('AUTH-004 · solo permite credencial separada del titular, con vigencia y bloqueo persistente',
    async ({ configurar, solicitar, admin, password, cajero, pin }) => {
        const tecnico = await crearUsuario('Técnico', password, 'developer');
        for (const id of [tecnico, cajero]) {
            await assert.rejects(configurarPinSupervisor(id, password, pin), { status: 403 });
        }
        await assert.rejects(configurarPinSupervisor(admin, password + 'x', pin), { status: 403 });
        for (const invalido of [password, pin.slice(1), pin + '000', Number(pin)]) {
            await assert.rejects(configurarPinSupervisor(admin, password, invalido), { status: 422 });
        }
        await assert.rejects(solicitar(), { status: 403 });
        await configurar();
        const fila = await getQuery(`
            SELECT pin_hash, expira_en BETWEEN NOW() + interval '89 days' AND NOW() + interval '90 days' AS vigente
            FROM pines_supervisor
        `);
        assert.ok(fila.vigente && fila.pin_hash.startsWith('$2') && fila.pin_hash !== pin);
        assert.equal(await verificarUsuario('Responsable', pin), undefined);
        assert.equal((await verificarUsuario('Responsable', password)).id, admin);
        const fallo = () => solicitar({ nombreUsuario: ' RESPONSABLE ', pin: String(randomInt(500000, 1000000)) });
        for (let i = 0; i < 3; i++) await assert.rejects(fallo(), { status: 403 });
        await Promise.all([assert.rejects(fallo(), { status: 403 }), assert.rejects(fallo(), { status: 403 })]);
        await assert.rejects(solicitar(), { status: 429 });
        assert.deepEqual(await getQuery(`
            SELECT contador, bloqueado_hasta > NOW() + interval '14 minutes' AS bloqueado
            FROM login_intentos WHERE clave LIKE 'aprobacion:%'
        `), { contador: 5, bloqueado: true });
        await runQuery("UPDATE login_intentos SET bloqueado_hasta = NOW() - interval '1 minute' WHERE clave LIKE 'aprobacion:%'");
        const autorizacion = await solicitar();
        assert.ok(autorizacion.autorizacionId);
        assert.deepEqual(await getQuery(`
            SELECT expira_en BETWEEN NOW() + interval '110 seconds' AND NOW() + interval '120 seconds' AS breve,
                   (SELECT count(*)::int FROM login_intentos WHERE clave LIKE 'aprobacion:%') AS fallos
            FROM autorizaciones_descuento
        `), { breve: true, fallos: 0 });
    });

prueba('VENTA-004 · valida importe, carrito, terminal, clave, motivo, conexión y cancelación',
    async ({ configurar, solicitar, cobrar, admin, cajero, venta, terminal }) => {
        await configurar();
        const antes = await estadoComercial();
        for (const cambios of [{ descuento: 1.5 }, { descuento: 10 }, { descuento: 10.01 },
            { motivoDescuento: ' ' }, { origen_offline: true }, { claveVenta: null }]) {
            await assert.rejects(solicitar({ venta: { ...venta, ...cambios } }), { status: 422 });
        }
        await assert.rejects(solicitar({ subtotalBruto: 9 }), { status: 409 });
        const otra = await emparejarDispositivo({
            administradorId: admin, nombre: 'Segunda', clavePublica: randomBytes(32).toString('hex')
        });
        await runQuery("INSERT INTO grupos_modificadores (nombre) VALUES ('Preparación')");
        await runQuery("INSERT INTO modificadores_opciones (grupo_id, nombre) VALUES (1, 'Sin azúcar')");
        await runQuery('INSERT INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (1, 1)');
        const otro = await crearUsuario('Segundo operador', String(randomInt(1000, 10000)), 'user');
        await runQuery("INSERT INTO cajas_fisicas (nombre) VALUES ('Secundaria')");
        await runQuery('INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, 2, 0)', [otro]);
        const { autorizacionId: id } = await solicitar();
        await assert.rejects(cancelarAutorizacion(otro, terminal.id, id), { status: 403 });
        for (const cambios of [{ descuento: 2.01 }, { motivoDescuento: 'Otro' }, { metodoPago: 'qr' },
            { usuarioId: otro, cajaId: 2 }, { montoRecibido: 10 }, { items: [{ productoId: 1, cantidad: 1.1 }] },
            { items: [{ productoId: 1, cantidad: 1, modificadores: [1] }] },
            { items: [{ productoId: 2, cantidad: 1 }] }, { deviceId: otra.id }, { claveVenta: randomUUID() },
            { usuarioId: admin }, { autorizacionId: randomUUID() }]) {
            await assert.rejects(cobrar(id, cambios), { status: 403 });
        }
        await assert.rejects(cobrar(id, { origen_offline: true, created_at: new Date().toISOString() }), { status: 422 });
        await runQuery('UPDATE productos SET precio = 11 WHERE id = 1');
        await assert.rejects(cobrar(id), { status: 403 });
        await runQuery('UPDATE productos SET precio = 10 WHERE id = 1');
        await assert.rejects(cancelarAutorizacion(cajero, otra.id, id), { status: 403 });
        for (let i = 0; i < 2; i++) {
            assert.deepEqual(await cancelarAutorizacion(cajero, terminal.id, id), { cancelada: true });
        }
        await assert.rejects(cobrar(id), { status: 403 });
        assert.deepEqual(await estadoComercial(), antes);
    });
