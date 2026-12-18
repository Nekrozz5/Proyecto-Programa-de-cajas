const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { VERSION_VIGENTE, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarMigracionesEnPool, crearEsquemaDePrueba } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, getQuery, runQuery } = require('../../server/repositories/db');
const inventario = require('../../server/repositories/inventario.repo');
const catalogo = require('../../server/repositories/catalogo.repo');
const cajas = require('../../server/repositories/cajas.repo');
const ventas = require('../../server/repositories/ventas.repo');
const conteo = require('../../server/repositories/conteo.repo');

async function operador(contexto, rol = 'admin') {
    const { lastID: id } = await runQuery(
        'INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol) VALUES ($1,$2,$2,$3,$2) RETURNING id',
        [contexto.tenantId, rol, randomUUID()]
    );
    return { id, rol, tenantId: contexto.tenantId };
}

function escenario(nombre, ejecutar) {
    test(nombre, () => conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        const contexto = contextoOperativo(local);
        await ejecutarConContextoTenant(contexto, async () => {
            const actor = await operador(contexto);
            const insumoId = await inventario.crearInsumo('Agua', 'unidades', 20, 2);
            await ejecutar({ contexto, actor, insumoId, sesionId: randomUUID() });
        });
    }));
}

escenario('conteo de 18 sobre 20, reanudación y doble confirmación dejan un solo ajuste', async ({ actor, insumoId, sesionId }) => {
    const iniciar = () => conteo.iniciarConteo({ sesionId }, actor);
    const [a, b] = await Promise.all([iniciar(), iniciar()]);
    assert.deepEqual(a, b);
    assert.equal(a.version, 0);
    assert.equal(a.lineas[0].conteoBase, null);
    assert.equal(a.lineas[0].diferencia, null);
    const datos = { sesionId, version: 0, insumoId, captura: { sueltosBase: '18' } };
    const revision = await conteo.guardarCaptura(datos, actor);
    assert.equal(revision.lineas[0].diferencia, -2);
    assert.equal(revision.lineas[0].saldoActual, 20);
    assert.deepEqual(await conteo.guardarCaptura(datos, actor), revision);
    assert.deepEqual(await conteo.obtenerConteo({}, actor), revision);
    const motivo = 'Cierre de almacén';
    const confirmar = () => conteo.confirmarConteo({ sesionId, version: 1, motivo }, actor);
    const [primera, repetida] = await Promise.all([confirmar(), confirmar()]);
    assert.deepEqual(primera, repetida);
    assert.equal(primera.estado, 'confirmado');
    assert.equal(primera.version, 2);
    assert.equal(await conteo.obtenerConteo({}, actor), null);
    const { kardexInsumos: filas } = await inventario.obtenerKardexDetallado({ insumoId });
    assert.equal(filas.length, 2);
    const [ajuste] = filas;
    assert.equal(String(ajuste.id), primera.lineas[0].ajusteId);
    assert.deepEqual([ajuste.tipo, ajuste.cantidad, ajuste.stock_resultante, ajuste.monto_total,
        ajuste.operador, ajuste.motivo], ['ajuste', -2, 18, -4, 'admin', motivo]);
    assert.ok(ajuste.fecha_hora);
    await inventario.registrarMermaInsumo(insumoId, 1, 'Rotura', actor.id);
    assert.deepEqual(await confirmar(), primera);
    assert.equal((await inventario.obtenerInsumos())[0].stock_actual, 17);
    assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
});

escenario('conteo móvil distingue cero, omisión, coincidencia y fracción con presentación', async ({ actor, sesionId, insumoId }) => {
    const harina = await inventario.crearInsumo('Harina', 'gramos', 10, 0.008);
    const omitido = await inventario.crearInsumo('Leche', 'ml', 25, 1);
    const igual = await inventario.crearInsumo('Azúcar', 'kg', 1, 1);
    const { lastID: presentacionId } = await runQuery(
        "INSERT INTO presentaciones_stock (insumo_id, nombre, cantidad_base) VALUES ($1,'Bolsa',4.6250) RETURNING id",
        [harina]
    );
    await conteo.iniciarConteo({ sesionId }, actor);
    const guardar = (version, id, captura) => conteo.guardarCaptura({ sesionId, version, insumoId: id, captura }, actor);
    for (const captura of [undefined, {}, { sueltosBase: '' }, { sueltosBase: null }, { sueltosBase: -1 },
        { sueltosBase: '0.00001' }, { sueltosBase: 0, envasesCerrados: 1 },
        { sueltosBase: 0, envasesCerrados: '0.5', presentacionId }, { sueltosBase: 1, presentacionId }]) {
        await assert.rejects(guardar(0, insumoId, captura), { status: 400 });
    }
    await assert.rejects(conteo.confirmarConteo({ sesionId, version: 0, motivo: 'Sin datos' }, actor), { status: 409 });
    await guardar(0, insumoId, { sueltosBase: 0 });
    await guardar(1, igual, { sueltosBase: 1 });
    const revision = await guardar(2, harina, { presentacionId, envasesCerrados: 2, sueltosBase: '0.1250' });
    assert.deepEqual(revision.lineas.map(l => [l.unidad, l.conteoBase, l.diferencia]), [
        ['unidades', 0, -20], ['gramos', 9.375, -0.625], ['ml', null, null], ['kg', 1, 0]
    ]);
    const cierre = await conteo.confirmarConteo({ sesionId, version: 3, motivo: 'Cierre' }, actor);
    assert.deepEqual(cierre.lineas.map(l => Boolean(l.ajusteId)), [true, true, false, false]);
    const { kardexInsumos: [ajuste] } = await inventario.obtenerKardexDetallado({ insumoId: harina });
    assert.deepEqual([ajuste.stock_resultante, ajuste.monto_total, ajuste.costo_promedio_resultante,
        ajuste.conteo_factor_base_snapshot, ajuste.conteo_sueltos_base], [9.375, -0.01, 0.008, 4.625, 0.125]);
    assert.equal((await inventario.obtenerInsumos()).find(i => String(i.id) === String(omitido)).stock_actual, 25);
    assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
});

test('conteo móvil v22 a v23 revierte un fallo, conserva saldos y admite reaplicación', () =>
    conBasesPostgres(['anterior'], async ({ anterior: pool }) => {
        await crearEsquemaDePrueba(pool, 22);
        await ejecutarConContextoTenant(contextoOperativo(pool), async () => {
            const id = await inventario.crearInsumo('Existencia previa', 'kg', 20.0001, 2);
            const antes = await inventario.obtenerKardexDetallado({ insumoId: id });
            await assert.rejects(ejecutarMigracionesEnPool(pool, () => { throw new Error('Interrumpida'); }), /Interrumpida/);
            assert.deepEqual(await getQuery("SELECT max(version) AS v, to_regclass('conteos') AS tabla FROM schema_migrations"),
                { v: 22, tabla: null });
            assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
            const historial = await verificarHistorial(pool);
            assert.equal(historial[22].version, 23);
            assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
            assert.deepEqual(await verificarHistorial(pool), historial);
            assert.deepEqual(await inventario.obtenerKardexDetallado({ insumoId: id }), antes);
            assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
        });
    }));

escenario('conteo móvil bloquea una venta incluso si se repone el saldo y exige recapturar', async ({ actor, sesionId, insumoId }) => {
    const otro = await inventario.crearInsumo('Otro', 'kg', 3, 2);
    const producto = await catalogo.crearProductoConInsumos({
        nombre: 'Botella', precio: 8, tipoComposicion: 'unitario', insumoUnitarioId: insumoId
    });
    const estacion = await cajas.crearCajaFisica('Venta durante conteo', actor.id);
    const cajaId = await cajas.abrirCaja(actor.id, 0, estacion);
    await conteo.iniciarConteo({ sesionId }, actor);
    const guardar = (version, id, sueltosBase) =>
        conteo.guardarCaptura({ sesionId, version, insumoId: id, captura: { sueltosBase } }, actor);
    await guardar(0, otro, 2);
    await guardar(1, insumoId, 18);
    await ventas.registrarVentaCompleta({ cajaId, usuarioId: actor.id, items: [{ productoId: producto.id, cantidad: 1 }], metodoPago: 'qr' });
    const confirmar = version => conteo.confirmarConteo({ sesionId, version, motivo: 'Revisión' }, actor);
    await assert.rejects(confirmar(2), { status: 409 });
    const { lineas: [vendida, intacta] } = await conteo.obtenerConteo({ sesionId }, actor);
    assert.deepEqual([vendida.saldoCorte, vendida.saldoActual, vendida.conflicto, vendida.diferencia], [20, 19, 'movimientos', -2]);
    assert.equal(intacta.saldoActual, 3);
    await inventario.registrarCompraInsumo(insumoId, 1, 2);
    await assert.rejects(confirmar(2), { status: 409 });
    const reiniciar = () => conteo.recontarInsumo({ sesionId, version: 2, insumoId }, actor);
    const nuevo = await reiniciar();
    assert.deepEqual(nuevo, await reiniciar());
    assert.equal(nuevo.lineas[0].captura, null);
    assert.equal(nuevo.lineas[0].recuentoPendiente, true);
    await assert.rejects(confirmar(3), { status: 409 });
    assert.equal(nuevo.lineas[0].conflicto, null);
    assert.equal(nuevo.lineas[1].conteoBase, 2);
    await assert.rejects(guardar(2, insumoId, 18), { status: 409 });
    await guardar(3, insumoId, 17);
    const cierre = await confirmar(4);
    assert.deepEqual(cierre.lineas.map(l => l.diferencia), [-3, -1]);
    assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
});

escenario('conteo móvil permite omitir un insumo cambiado y rechaza sobrescrituras en competencia', async ({ actor, sesionId, insumoId }) => {
    const otro = await inventario.crearInsumo('Otro', 'ml', 3, 2);
    const { lastID: presentacionId } = await runQuery(
        "INSERT INTO presentaciones_stock (insumo_id, nombre, cantidad_base) VALUES ($1,'Caja',6) RETURNING id", [insumoId]
    );
    const aperturas = await Promise.allSettled([sesionId, randomUUID()].map(id => conteo.iniciarConteo({ sesionId: id }, actor)));
    assert.equal(aperturas.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(aperturas.find(r => r.status === 'rejected').reason.status, 409);
    const abierta = await conteo.obtenerConteo({}, actor);
    const base = { sesionId: abierta.sesionId, insumoId };
    const carreras = await Promise.allSettled([1, 2].map(envasesCerrados => conteo.guardarCaptura({
        ...base, version: 0, captura: { presentacionId, envasesCerrados, sueltosBase: 0 }
    }, actor)));
    assert.equal(carreras.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(carreras.find(r => r.status === 'rejected').reason.status, 409);
    await runQuery('UPDATE presentaciones_stock SET cantidad_base = 4 WHERE id = $1', [presentacionId]);
    const confirmar = version => conteo.confirmarConteo({ sesionId: abierta.sesionId, version, motivo: 'Control' }, actor);
    await assert.rejects(confirmar(1), { status: 409 });
    assert.equal((await conteo.obtenerConteo({}, actor)).lineas[0].conflicto, 'presentaciones');
    await inventario.actualizarInsumo(insumoId, { unidadMedida: 'litros' }, actor.id);
    assert.equal((await conteo.obtenerConteo({}, actor)).lineas[0].conflicto, 'unidad');
    await conteo.guardarCaptura({ ...base, version: 1, captura: null }, actor);
    await conteo.guardarCaptura({ ...base, version: 2, insumoId: otro, captura: { sueltosBase: 1 } }, actor);
    const resultado = await confirmar(3);
    assert.equal(resultado.lineas[0].ajusteId, null);
    assert.equal(resultado.lineas[1].diferencia, -2);
    assert.equal((await inventario.obtenerKardexDetallado({ insumoId })).kardexInsumos.length, 1);
    await assert.rejects(conteo.confirmarConteo({ sesionId: abierta.sesionId, version: 3, motivo: 'Distinto' }, actor), { status: 409 });
});

escenario('conteo móvil revierte el primer ajuste al fallar el segundo y permite reintentar', async ({ actor, sesionId, insumoId, contexto }) => {
    const otro = await inventario.crearInsumo('Último', 'kg', 1, 1);
    await conteo.iniciarConteo({ sesionId }, actor);
    await conteo.guardarCaptura({ sesionId, version: 0, insumoId, captura: { sueltosBase: 18 } }, actor);
    const antes = await conteo.guardarCaptura({ sesionId, version: 1, insumoId: otro, captura: { sueltosBase: 0 } }, actor);
    await assert.rejects(conteo.confirmarConteo({ sesionId, version: 2, motivo: '  ' }, actor), { status: 400 });
    // Solo en esta base desechable. Se provoca el fallo después de escribir el primer ajuste.
    await contexto.pool.query(`
        CREATE FUNCTION impedir_segundo() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.tipo = 'ajuste' AND NEW.stock_resultante = 0
                AND EXISTS (SELECT FROM movimientos_insumos WHERE tipo = 'ajuste' AND cantidad = -2)
                AND NOT EXISTS (SELECT FROM categorias WHERE nombre = 'Reintentar')
            THEN RAISE EXCEPTION 'Fallo en segundo ajuste';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER impedir_segundo BEFORE INSERT ON movimientos_insumos FOR EACH ROW EXECUTE FUNCTION impedir_segundo();
    `);
    const confirmar = () => conteo.confirmarConteo({ sesionId, version: 2, motivo: 'Control' }, actor);
    await assert.rejects(confirmar(), /Fallo en segundo ajuste/);
    assert.deepEqual(await conteo.obtenerConteo({}, actor), antes);
    assert.equal((await inventario.obtenerKardexDetallado()).kardexInsumos.length, 2);
    await runQuery("INSERT INTO categorias (nombre) VALUES ('Reintentar')");
    assert.equal((await confirmar()).estado, 'confirmado');
    assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
});

test('conteo móvil exige responsable activo y aísla dos negocios con IDs locales iguales', () =>
    conBasesPostgres(['uno', 'dos'], async ({ uno, dos }) => {
        const sesionId = randomUUID();
        const preparar = async (pool, saldo) => {
            await ejecutarMigracionesEnPool(pool);
            const contexto = contextoOperativo(pool);
            return ejecutarConContextoTenant(contexto, async () => {
                const actor = await operador(contexto);
                const insumoId = await inventario.crearInsumo('Agua', 'unidades', saldo, 1);
                return { contexto, actor, insumoId };
            });
        };
        const a = await preparar(uno, 20);
        const b = await preparar(dos, 30);
        assert.equal(a.actor.id, b.actor.id);
        assert.equal(a.insumoId, b.insumoId);
        await ejecutarConContextoTenant(a.contexto, async () => {
            const cajero = await operador(a.contexto, 'user');
            await assert.rejects(conteo.iniciarConteo({ sesionId }, cajero), { status: 403 });
            await assert.rejects(conteo.iniciarConteo({ sesionId }, { ...cajero, rol: 'admin' }), { status: 403 });
            await assert.rejects(conteo.iniciarConteo({ sesionId, tenantId: b.actor.tenantId }, a.actor), { status: 400 });
            assert.equal(await conteo.obtenerConteo({}, a.actor), null);
            await conteo.iniciarConteo({ sesionId }, a.actor);
            const datos = { sesionId, version: 0, insumoId: a.insumoId, captura: { sueltosBase: 18 } };
            await assert.rejects(conteo.guardarCaptura(datos, cajero), { status: 403 });
            await conteo.guardarCaptura(datos, a.actor);
            const cierre = { sesionId, version: 1, motivo: 'Cierre' };
            await assert.rejects(conteo.confirmarConteo(cierre, cajero), { status: 403 });
            await assert.rejects(conteo.confirmarConteo({ ...cierre, usuarioId: cajero.id }, a.actor), { status: 400 });
            await runQuery('UPDATE usuarios SET activo = 0 WHERE id = $1', [a.actor.id]);
            await assert.rejects(conteo.confirmarConteo(cierre, a.actor), { status: 403 });
            const propietario = await operador(a.contexto, 'propietario');
            assert.equal((await conteo.confirmarConteo(cierre, propietario)).cerradoPor, String(propietario.id));
        });
        await ejecutarConContextoTenant(b.contexto, async () => {
            await assert.rejects(conteo.obtenerConteo({ sesionId }, a.actor), { status: 403 });
            await assert.rejects(conteo.obtenerConteo({ sesionId }, b.actor), { status: 404 });
            const local = await conteo.iniciarConteo({ sesionId }, b.actor);
            assert.equal(local.lineas[0].saldoCorte, 30);
            const cancelar = () => conteo.cancelarConteo({ sesionId, version: 0, motivo: 'Fin sin cambios' }, b.actor);
            assert.deepEqual(await cancelar(), await cancelar());
            assert.equal((await inventario.obtenerInsumos())[0].stock_actual, 30);
        });
    }));

escenario('conteo móvil reconcilia un déficit con signo y conserva la diezmilésima', async ({ actor, sesionId, insumoId }) => {
    await runQuery('UPDATE insumos SET stock_actual = -0.0001 WHERE id = $1', [insumoId]);
    await runQuery(`
        INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante)
        VALUES ($1, 'consumo_venta', 20.0001, -0.0001, 2, 2)`, [insumoId]);
    await conteo.iniciarConteo({ sesionId }, actor);
    const revision = await conteo.guardarCaptura({ sesionId, version: 0, insumoId, captura: { sueltosBase: '0.0001' } }, actor);
    assert.equal(revision.lineas[0].diferencia, 0.0002);
    await conteo.confirmarConteo({ sesionId, version: 1, motivo: 'Regularización' }, actor);
    assert.equal((await inventario.obtenerInsumos())[0].stock_actual, 0.0001);
    assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
});

test('conteo móvil por acción valida cookie, rol, autor y revocación antes de confirmar', async t => {
    const acciones = await import('../../server/actions/conteo.actions.js');
    const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
    const { crearTenant } = require('../../server/tenancy/tenant-registry');
    const { crearTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
    const headers = require('next/headers');
    const original = headers.cookies;
    const entorno = ['TENANCY_MODE', 'SESSION_SECRET'].map(k => [k, process.env[k]]);
    let token;
    t.after(() => {
        headers.cookies = original;
        for (const [k, v] of entorno) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
    headers.cookies = async () => ({ get: nombre => nombre === 'pos_session' && token ? { value: token } : undefined });
    await conBasesPostgres(['control', 'tienda'], async ({ tienda }, plan) => {
        Object.assign(process.env, {
            CONTROL_DATABASE_URL: plan.control.url, TENANCY_MODE: 'AWS_MULTI_TENANT',
            TENANT_DATABASE_URLS_JSON: JSON.stringify({ tienda: plan.tienda.url }), SESSION_SECRET: randomUUID()
        });
        await ejecutarMigracionesControl();
        const tenant = await crearTenant({ nombre: 'Tienda', slug: 'tienda', databaseName: plan.tienda.base });
        await ejecutarMigracionesEnPool(tienda);
        const contexto = contextoOperativo(tienda, 'tienda', tenant.tenant_id);
        const { admin, caja, insumoId } = await ejecutarConContextoTenant(contexto, async () => {
            const admin = await operador(contexto);
            const caja = await operador(contexto, 'user');
            await runQuery(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
                VALUES ($1, 'Caja de prueba', 'prueba', 'activo', $2)`, [contexto.tenantId, admin.id]);
            const insumoId = await inventario.crearInsumo('Agua', 'unidades', 20, 2);
            return { admin, caja, insumoId };
        });
        const sesionId = randomUUID();
        assert.equal((await acciones.obtenerConteoAction()).status, 401);
        token = await crearTokenSesion({ ...caja, nombre: 'Caja', deviceId: 1 });
        assert.equal((await acciones.iniciarConteoAction({ sesionId })).status, 403);
        token = await crearTokenSesion({ ...admin, nombre: 'Admin' });
        const inicio = await acciones.iniciarConteoAction({ sesionId });
        assert.equal(inicio.ok, true, inicio.error);
        assert.equal(inicio.data.conteo.iniciadoPor, String(admin.id));
        const avance = await acciones.guardarCapturaAction({ sesionId, version: 0, insumoId, captura: { sueltosBase: 18 } });
        assert.equal(avance.data.conteo.lineas[0].diferencia, -2);
        await revocarSesionesAdministrativas(contexto.tenantId, admin.id);
        const fallo = await acciones.confirmarConteoAction({ sesionId, version: 1, motivo: 'Control' });
        assert.equal(fallo.status, 401);
        assert.equal(fallo.data, null);
        await ejecutarConContextoTenant(contexto, async () => {
            assert.deepEqual(await conteo.obtenerConteo({}, admin), avance.data.conteo);
        });
    });
});
