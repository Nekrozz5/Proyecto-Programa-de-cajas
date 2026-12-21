const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, simularPeticionAccion, contextoOperativo } = require('../postgres-fixture');
const { crearEsquemaDePrueba, ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { VERSION_VIGENTE, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant, getQuery, allQuery, runQuery } = require('../../server/repositories/db');
const inventario = require('../../server/repositories/inventario.repo');
const catalogo = require('../../server/repositories/catalogo.repo');
const cajas = require('../../server/repositories/cajas.repo');
const ventas = require('../../server/repositories/ventas.repo');
const {
    obtenerFormula, guardarFormula, prepararElaboracion, confirmarElaboracion, obtenerElaboracion
} = require('../../server/repositories/intermedios.repo');

async function responsable(tenantId, rol = 'admin') {
    const { lastID: id } = await runQuery(
        `INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tenantId, rol, randomUUID(), randomUUID(), rol]
    );
    return { id, tenantId };
}

function escenario(nombre, ejecutar) {
    test(nombre, () => conBasesPostgres(['prueba'], async ({ prueba }) => {
        await ejecutarMigracionesEnPool(prueba);
        const contexto = contextoOperativo(prueba);
        await ejecutarConContextoTenant(contexto, async () => {
            const admin = await responsable(contexto.tenantId);
            const azucar = Number(await inventario.crearInsumo('Azúcar', 'gramos'));
            const agua = Number(await inventario.crearInsumo('Agua', 'mililitros'));
            const jarabe = Number(await inventario.crearInsumo('Jarabe', 'mililitros'));
            await inventario.registrarCompraInsumo(azucar, 1000, 9);
            const compra = await inventario.registrarCompraInsumo(azucar, 1000, 27);
            assert.equal(compra.nuevoCostoUnitario, 0.018);
            await inventario.registrarCompraInsumo(agua, 750, 3);
            const formula = {
                salidaId: jarabe, version: 0, unidadSalida: 'mililitros', rendimientoEsperado: 1000,
                componentes: [{ insumoId: azucar, cantidad: 500, unidad: 'gramos' },
                    { insumoId: agua, cantidad: 750, unidad: 'mililitros' }]
            };
            const datos = { salidaId: jarabe, version: 1, rendimientoReal: 800 };
            await ejecutar({ admin, formula, datos, azucar, agua, jarabe });
        });
    }));
}

async function estado() {
    return {
        saldos: await allQuery('SELECT id, stock_actual, costo_por_unidad FROM insumos ORDER BY id'),
        productos: await allQuery('SELECT id, costo FROM productos ORDER BY id'),
        kardex: await allQuery('SELECT * FROM movimientos_insumos ORDER BY id'),
        lotes: await allQuery('SELECT * FROM elaboraciones ORDER BY clave'),
        formulas: await allQuery('SELECT * FROM formulas_intermedios ORDER BY salida_id')
    };
}

test(`v23 a v${VERSION_VIGENTE} conserva la compra y el historial después de un fallo, reintento y reaplicación`, () =>
    conBasesPostgres(['anterior'], async ({ anterior }) => {
        await crearEsquemaDePrueba(anterior, 23);
        await ejecutarConContextoTenant(contextoOperativo(anterior), async () => {
            const id = await inventario.crearInsumo('Base histórica', 'gramos');
            await inventario.registrarCompraInsumo(id, '0.125', '1.25');
            const historial = () => allQuery('SELECT * FROM schema_migrations ORDER BY version');
            const previo = await historial();
            const movimientos = await allQuery('SELECT * FROM movimientos_insumos');
            await assert.rejects(ejecutarMigracionesEnPool(anterior, () => {
                throw new Error('Interrupción de prueba');
            }), /Interrupción de prueba/);
            assert.deepEqual(await historial(), previo);
            assert.equal((await getQuery("SELECT to_regclass('elaboraciones') AS tabla")).tabla, null);
            assert.equal(await ejecutarMigracionesEnPool(anterior), VERSION_VIGENTE);
            const final = await verificarHistorial(anterior);
            assert.deepEqual(final.slice(0, previo.length), previo);
            await ejecutarMigracionesEnPool(anterior);
            assert.deepEqual(await historial(), final);
            assert.deepEqual(await allQuery('SELECT * FROM movimientos_insumos'), movimientos);
            assert.ok((await inventario.verificarIntegridadKardexInsumos()).integridadOk);
        });
    }));

escenario('elaboración única por clave, Kardex, cascada y venta del jarabe sin consumir las bases otra vez',
    async ({ admin, formula, datos, azucar, agua, jarabe }) => {
        const bebida = await catalogo.crearProductoConInsumos({
            nombre: 'Bebida', precio: 8, tipoComposicion: 'receta', insumosReceta: [{ insumoId: jarabe, cantidad: 50 }]
        });
        const combo = await catalogo.crearProductoConInsumos({
            nombre: 'Doble', precio: 15, tipoComposicion: 'combo', componentesCombo: [{ productoId: bebida.id, cantidad: 2 }]
        });
        assert.equal(await obtenerFormula(admin, jarabe), null);
        const guardada = await guardarFormula(admin, formula);
        assert.equal(guardada.version, 1);
        assert.deepEqual(await guardarFormula(admin, formula), guardada);
        assert.deepEqual(await obtenerFormula(admin, jarabe), guardada);
        const antes = await estado();
        const vista = await prepararElaboracion(admin, datos);
        assert.deepEqual([vista.costoTotal, vista.costoUnitario, vista.merma, vista.disponible], [12, 0.015, 200, true]);
        assert.deepEqual(await estado(), antes);
        const solicitud = { ...datos, clave: randomUUID() };
        const confirmar = () => confirmarElaboracion(admin, solicitud);
        const [lote, repetida] = await Promise.all([confirmar(), confirmar()]);
        assert.deepEqual(repetida, lote);
        assert.deepEqual([lote.cppResultante, lote.stockResultante, lote.merma, lote.usuarioId], [0.015, 800, 200, admin.id]);
        assert.deepEqual(lote.componentes.map(c => [c.cantidad, c.cpp, c.importe]), [[500, 0.018, 9], [750, 0.004, 3]]);
        assert.equal((await estado()).lotes.length, 1);
        assert.deepEqual((await estado()).productos.map(p => [p.id, p.costo]), [[bebida.id, 0.75], [combo.id, 1.5]]);
        const { kardexInsumos } = await inventario.obtenerKardexDetallado();
        const asientos = kardexInsumos.filter(m => m.elaboracion_id === solicitud.clave).reverse();
        assert.deepEqual(asientos.map(m => [m.id, Number(m.insumo_id), m.tipo, m.cantidad, m.stock_resultante,
            m.costo_unitario, m.costo_promedio_resultante, m.monto_total, m.movimiento_origen_id]), [
            [lote.entradaId, jarabe, 'produccion', 800, 800, 0.015, 0.015, 12, null],
            [lote.componentes[0].movimientoId, azucar, 'consumo_produccion', -500, 1500, 0.018, 0.018, 9, lote.entradaId],
            [lote.componentes[1].movimientoId, agua, 'consumo_produccion', -750, 0, 0.004, 0.004, 3, lote.entradaId]
        ]);
        const estacion = await cajas.crearCajaFisica('Mostrador', admin.id);
        const cajaId = await cajas.abrirCaja(admin.id, 0, estacion);
        const venta = await ventas.registrarVentaCompleta({
            cajaId, usuarioId: admin.id, items: [{ productoId: bebida.id, cantidad: 2 }], metodoPago: 'qr'
        });
        const consumo = await allQuery('SELECT insumo_id, cantidad, monto_total_compra FROM movimientos_insumos WHERE movimiento_id = $1',
            [venta.movimientoId]);
        assert.deepEqual(consumo.map(c => [Number(c.insumo_id), c.cantidad, c.monto_total_compra]), [[jarabe, 100, 1.5]]);
        assert.deepEqual((await estado()).saldos.map(i => i.stock_actual), [1500, 0, 700]);
        assert.ok((await inventario.verificarIntegridadKardexInsumos()).integridadOk);

        await guardarFormula(admin, { ...guardada, rendimientoEsperado: 950 });
        await inventario.registrarCompraInsumo(azucar, 1500, 33);
        const despues = await estado();
        assert.deepEqual(await confirmar(), lote);
        assert.deepEqual(await obtenerElaboracion(admin, solicitud.clave), lote);
        await assert.rejects(confirmarElaboracion(admin, { ...solicitud, rendimientoReal: 801 }), /ya utilizada/);
        await assert.rejects(confirmarElaboracion(admin, { ...solicitud, clave: randomUUID() }), /cambió/);
        await assert.rejects(guardarFormula(admin, { ...formula, rendimientoEsperado: 800 }), /cambió/);
        assert.deepEqual(await estado(), despues);
    });

escenario('CPP con saldo previo y costo vigente al confirmar, bloqueo de corrección sobre una entrada posterior',
    async ({ admin, formula, datos, jarabe, azucar }) => {
        await guardarFormula(admin, formula);
        const compra = await inventario.registrarCompraInsumo(jarabe, 200, 4);
        assert.equal((await prepararElaboracion(admin, datos)).cppResultante, 0.016);
        // Azúcar pasa de 36/2000 a 80/4000. La producción vale 10 + 3.
        await inventario.registrarCompraInsumo(azucar, 2000, 44);
        const lote = await confirmarElaboracion(admin, { ...datos, clave: randomUUID() });
        assert.deepEqual([lote.cpp, lote.costoTotal, lote.costoUnitario, lote.cppResultante], [0.02, 13, 0.01625, 0.017]);
        assert.deepEqual(await getQuery('SELECT stock_actual, costo_por_unidad FROM insumos WHERE id = $1', [jarabe]),
            { stock_actual: 1000, costo_por_unidad: 0.017 });
        const final = await estado();
        await assert.rejects(inventario.corregirCompraInsumo({
            insumoId: jarabe, compraId: compra.compraId, cantidadNueva: 200, costoNuevo: 2, motivo: 'Corrección de prueba'
        }), /producción posterior/);
        assert.deepEqual(await estado(), final);
    });

escenario('dos lotes compiten por la última agua y el perdedor no altera saldos ni Kardex',
    async ({ admin, formula, datos }) => {
        await guardarFormula(admin, formula);
        const solicitudes = [randomUUID(), randomUUID()].map(clave => ({ ...datos, clave }));
        const respuestas = await Promise.allSettled(solicitudes.map(s => confirmarElaboracion(admin, s)));
        assert.equal(respuestas.filter(r => r.status === 'fulfilled').length, 1);
        const i = respuestas.findIndex(r => r.status === 'rejected');
        assert.match(respuestas[i].reason.message, /Stock insuficiente/);
        const final = await estado();
        assert.equal(final.lotes.length, 1);
        assert.deepEqual(final.saldos.map(s => s.stock_actual), [1500, 0, 800]);
        const vista = await prepararElaboracion(admin, datos);
        assert.equal(vista.disponible, false);
        assert.deepEqual(vista.componentes.map(c => c.faltante), [0, 750]);
        await assert.rejects(confirmarElaboracion(admin, solicitudes[i]), /Stock insuficiente/);
        assert.deepEqual(await estado(), final);
        assert.ok((await inventario.verificarIntegridadKardexInsumos()).integridadOk);
    });

escenario('un fallo al guardar el lote revierte también las salidas, la entrada y la cascada de costos',
    async ({ admin, formula, datos, jarabe }) => {
        await guardarFormula(admin, formula);
        await catalogo.crearProductoConInsumos({
            nombre: 'Bebida', precio: 8, tipoComposicion: 'receta', insumosReceta: [{ insumoId: jarabe, cantidad: 50 }]
        });
        await runQuery(`CREATE TRIGGER simular_fallo BEFORE INSERT ON elaboraciones
                        FOR EACH ROW EXECUTE FUNCTION proteger_eventos_auditoria()`);
        const antes = await estado();
        await assert.rejects(confirmarElaboracion(admin, { ...datos, clave: randomUUID() }), /bitácora de auditoría/);
        assert.deepEqual(await estado(), antes);
    });

escenario('omitir una sola salida del Kardex revierte el lote y deja la clave libre para el reintento',
    async ({ admin, formula, datos, jarabe }) => {
        await guardarFormula(admin, formula);
        await inventario.registrarCompraInsumo(jarabe, 200, 4);
        // El trigger omite una fila sin lanzar una excepción SQL.
        await runQuery(`
            CREATE FUNCTION omitir_salida_prueba() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RETURN NULL; END $$;
        `);
        await runQuery(`
            CREATE TRIGGER omitir_agua BEFORE INSERT ON movimientos_insumos FOR EACH ROW
                WHEN (NEW.tipo = 'consumo_produccion' AND NEW.cantidad = -750)
                EXECUTE FUNCTION omitir_salida_prueba();
        `);
        const antes = await estado();
        const solicitud = { ...datos, clave: randomUUID() };
        await assert.rejects(confirmarElaboracion(admin, solicitud), /No se completó el consumo/);
        assert.deepEqual(await estado(), antes);
        await runQuery('ALTER TABLE movimientos_insumos DISABLE TRIGGER omitir_agua');
        const lote = await confirmarElaboracion(admin, solicitud);
        assert.deepEqual([lote.costoUnitario, lote.cppResultante, lote.stockResultante], [0.015, 0.016, 1000]);
        const entrada = await getQuery(`SELECT stock_antes, cpp_antes, costo_unitario, costo_promedio_resultante,
            stock_resultante FROM movimientos_insumos WHERE id = $1`, [lote.entradaId]);
        assert.deepEqual(entrada, {
            stock_antes: 200, cpp_antes: 0.02, costo_unitario: 0.015, costo_promedio_resultante: 0.016, stock_resultante: 1000
        });
        assert.ok((await inventario.verificarIntegridadKardexInsumos()).integridadOk);
    });

escenario('ediciones simultáneas no forman ciclos y una fórmula obsoleta no puede aplicarse',
    async ({ admin, formula, datos, azucar, agua, jarabe }) => {
        const inversa = {
            salidaId: agua, version: 0, unidadSalida: 'mililitros', rendimientoEsperado: 750,
            componentes: [{ insumoId: jarabe, cantidad: 10, unidad: 'mililitros' }]
        };
        const resultados = await Promise.allSettled([guardarFormula(admin, formula), guardarFormula(admin, inversa)]);
        assert.equal(resultados.filter(r => r.status === 'fulfilled').length, 1);
        assert.match(resultados.find(r => r.status === 'rejected').reason.message, /ciclo/);
        assert.equal((await estado()).formulas.length, 1);
        // Agua deja de depender del jarabe. Jarabe puede usar agua y azúcar.
        const vigente = await obtenerFormula(admin, agua);
        await guardarFormula(admin, { ...inversa, version: vigente?.version ?? 0, componentes: [formula.componentes[0]] });
        await guardarFormula(admin, formula);
        const antes = await estado();
        await assert.rejects(guardarFormula(admin, {
            ...inversa, salidaId: azucar, unidadSalida: 'gramos'
        }), /ciclo/);
        await assert.rejects(guardarFormula(admin, { ...formula, unidadSalida: 'gramos', version: 1 }), /unidad base/);
        assert.deepEqual(await estado(), antes);
        await inventario.actualizarInsumo(agua, { unidadMedida: 'litros' }, admin.id);
        const cambio = await estado();
        await assert.rejects(confirmarElaboracion(admin, { ...datos, clave: randomUUID() }), /unidad base/);
        assert.deepEqual(await estado(), cambio);
    });

test('acciones con sesión, rol vigente y dos negocios con los mismos IDs y UUID de lote', t =>
    conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        const secretoAnterior = process.env.SESSION_SECRET;
        t.after(() => {
            if (secretoAnterior === undefined) delete process.env.SESSION_SECRET;
            else process.env.SESSION_SECRET = secretoAnterior;
        });
        process.env.SESSION_SECRET = randomUUID();
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url });
        await ejecutarMigracionesControl();
        const solicitar = simularPeticionAccion(t, 'uno');
        t.mock.method(require('next/cache'), 'revalidatePath', () => {});
        const acciones = await import('../../server/actions/intermedios.actions.js');
        const formula = {
            salidaId: 2, version: 0, unidadSalida: 'gramos', rendimientoEsperado: 10,
            componentes: [{ insumoId: 1, cantidad: 10, unidad: 'gramos' }]
        };
        const datos = { salidaId: 2, version: 1, rendimientoReal: 8, clave: randomUUID() };
        const confirmar = () => acciones.confirmarElaboracionAction(datos);
        const consultar = () => acciones.obtenerElaboracionAction(datos.clave);
        for (const [slug, costo] of [['uno', 1], ['dos', 2]]) {
            const contexto = contextoOperativo(pools[slug], slug);
            const { tenantId } = contexto;
            await pools.control.query(`INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
                VALUES ($1,$2,$2,$3)`, [tenantId, slug, plan[slug].base]);
            solicitar(slug, null);
            assert.equal((await confirmar()).status, 401);
            await ejecutarMigracionesEnPool(pools[slug]);
            await ejecutarConContextoTenant(contexto, async () => {
                const admin = await responsable(tenantId);
                const propietario = await responsable(tenantId, 'propietario');
                const cajero = await responsable(tenantId, 'user');
                const tecnico = await responsable(tenantId, 'developer');
                const dispositivo = await runQuery(`INSERT INTO dispositivos_pos
                    (tenant_id, nombre, clave_publica, estado, creado_por) VALUES ($1,'POS',$2,'activo',$3) RETURNING id`,
                    [tenantId, randomUUID(), admin.id]);
                assert.equal(Number(await inventario.crearInsumo('Base', 'gramos', 20, costo)), 1);
                assert.equal(Number(await inventario.crearInsumo('Masa', 'gramos')), 2);
                const inicial = await estado();
                solicitar(slug, await crearTokenSesion({ ...cajero, rol: 'user', deviceId: dispositivo.lastID }));
                assert.equal((await acciones.guardarFormulaAction(formula)).status, 403);
                assert.equal((await confirmar()).status, 403);
                assert.equal((await consultar()).status, 403);
                await assert.rejects(guardarFormula({ ...admin, tenantId: randomUUID() }, formula), { status: 403 });
                await assert.rejects(confirmarElaboracion(cajero, datos), { status: 403 });
                solicitar(slug, await crearTokenSesion({ ...admin, rol: 'admin' }));
                assert.equal((await consultar()).data.elaboracion, null);
                assert.equal((await acciones.obtenerFormulaAction(2)).data.formula, null);
                assert.equal((await acciones.guardarFormulaAction({ ...formula, tenantId: randomUUID() })).status, 400);
                assert.deepEqual(await estado(), inicial);
                assert.equal((await acciones.guardarFormulaAction(formula)).data.formula.version, 1);
                const vista = await acciones.prepararElaboracionAction({ salidaId: 2, version: 1, rendimientoReal: '8' });
                assert.equal(vista.data.vista.costoTotal, 10 * costo);
                const lote = await confirmar();
                assert.equal(lote.ok, true, lote.error);
                assert.equal(lote.data.elaboracion.costoTotal, 10 * costo);
                assert.deepEqual(await confirmar(), lote);
                solicitar(slug, await crearTokenSesion({ ...propietario, rol: 'propietario' }));
                assert.equal((await confirmar()).status, 409);
                assert.deepEqual(await consultar(), lote);
                solicitar(slug, await crearTokenSesion({ ...tecnico, rol: 'developer' }));
                assert.deepEqual(await consultar(), lote);
                await revocarSesionesAdministrativas(tenantId, tecnico.id);
                assert.equal((await consultar()).status, 401);
                assert.deepEqual((await estado()).saldos.map(s => s.stock_actual), [10, 8]);
                assert.equal((await estado()).lotes.length, 1);
            });
        }
        assert.equal((await pools.uno.query("SELECT detalle->>'costoTotal' AS costo FROM elaboraciones")).rows[0].costo, '10');
    }));
