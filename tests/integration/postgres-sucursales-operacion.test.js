const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { instalarSucursalesEnPool } = require('../../database/migraciones-tenant');
const { negocioDeSedes } = require('../fixtures/migrations');
const { conBasesPostgres, simularPeticionAccion, cabecerasNegocio } = require('../postgres-fixture');
const { crearTokenSesion, ejecutarConSesionAction, obtenerUsuarioSesion } = require('../../server/lib/sesion');
const { crearSedeAction, cambiarAccesoSedeAction, resumenSedesAction } = require('../../server/actions/sucursales.actions');
const ventas = require('../../server/repositories/ventas.repo');
const inv = require('../../server/repositories/inventario.repo');
const reportes = require('../../server/repositories/reportes.repo');
const { abrirCaja, obtenerResumenCaja, cerrarCaja, reabrirCajaConPermiso } = require('../../server/repositories/cajas.repo');
const { obtenerTicketVenta } = require('../../server/repositories/tickets.repo');
const { previsualizarDevolucion, registrarDevolucion } = require('../../server/repositories/devoluciones.repo');

const venta = (cajaId, usuarioId, cantidad = 1) => ({
    cajaId, usuarioId, claveVenta: randomUUID(), items: [{ productoId: 1, cantidad }],
    metodoPago: 'efectivo', montoEfectivo: cantidad * 15, montoRecibido: cantidad * 15
});
const compra = () => inv.registrarCompraInsumo(1, 5, 15, 'Compra sur', 'Proveedor sur', { usuarioId: 3 });
const sesion = (acta, id, rol, sedeId) => crearTokenSesion({
    tenantId: acta.tenantId, id, rol, sedeId, nombre: 'Ensayo', ...(rol === 'user' && { deviceId: 1 })
});

function prueba(nombre, ejecutar, preparar) {
    test('18.06 · ' + nombre, { skip: !process.env.POSTGRES_TEST_URL }, async t => {
        const env = process.env;
        process.env = { ...env, PORT: '3000', POS_E2E_BOUND_PORT: '3000', SESSION_SECRET: randomBytes(32).toString('hex') };
        t.after(() => { process.env = env; });
        const peticion = simularPeticionAccion(t, 'a');
        // headers() toma una copia antes del primer await de cada petición.
        const local = (token, fn, slug = 'a') => {
            peticion(slug, token);
            return ejecutarConSesionAction(null, fn, { porSede: true });
        };
        await conBasesPostgres(['control','a','b'], async (pools, plan) => {
            process.env.CONTROL_DATABASE_URL = plan.control.url;
            process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ a: plan.a.url, b: plan.b.url });
            await ejecutarMigracionesControl();
            const a = await negocioDeSedes(pools, plan, 'a');
            const b = await negocioDeSedes(pools, plan, 'b', { otro: true });
            if (preparar) await preparar(pools.a, a);
            await pools.a.query(`INSERT INTO productos (nombre, precio, tipo_inventario, limite_maximo_activo,
                limite_unidades_total, limite_unidades_restante) VALUES ('Doble', 15, 'combo', 1, 5, 2);
                INSERT INTO combo_componentes (combo_producto_id, componente_producto_id, cantidad) VALUES (2,1,2)`);
            for (const [pool, acta] of [[pools.a,a], [pools.b,b]]) {
                assert.equal(await instalarSucursalesEnPool(pool, acta, { operacion: true }), 2);
            }
            const titular = await sesion(a, 1, 'propietario', 1);
            peticion('a', titular);
            assert.equal((await crearSedeAction({ codigo: 'SUR', nombre: 'Sur', estacion: 'Barra sur' })).data, '2');
            assert.ok((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 3, activo: true })).ok);
            const sur = await sesion(a, 3, 'admin', 2);
            const centro = await sesion(a, 2, 'user', 1);
            const turno = await local(sur, () => abrirCaja(3, 50));
            assert.equal(turno, '2');
            await ejecutar({ a, b, pools, local, peticion, titular, centro, sur });
        });
    });
}

prueba('ventas simultáneas, consulta directa, reenvío, anulación, permisos y conciliación', async ({
    a, b, local, peticion, titular, centro, sur
}) => {
    const ticketA = venta(1, 2);
    const ticketSur = venta(2, 3, 2);
    const cobrar = (token, datos) => local(token, () => ventas.registrarVentaCompleta(datos));
    await assert.rejects(cobrar(sur, ticketSur), /Stock insuficiente/);
    await local(sur, compra);
    const [primera, segunda] = await Promise.all([cobrar(centro, ticketA), cobrar(sur, ticketSur)]);
    assert.equal(primera.items[0].costoUnitario, 2);
    assert.equal(segunda.items[0].costoUnitario, 3);
    assert.equal((await cobrar(centro, ticketA)).movimientoId, primera.movimientoId);
    await assert.rejects(cobrar(centro, { ...ticketA, montoRecibido: 25 }), { status: 403 });
    await assert.rejects(cobrar(sur, { ...ticketSur, claveVenta: ticketA.claveVenta }), { status: 403 });
    await assert.rejects(cobrar(sur, { ...ticketA, usuarioId: 3 }), { status: 403 });
    await assert.rejects(local(sur, () => ventas.obtenerMovimientosCaja(1)), { status: 403 });
    assert.equal(await local(sur, u => obtenerTicketVenta(primera.movimientoId, u)), null);
    assert.equal((await local(centro, u => obtenerTicketVenta(primera.movimientoId, u))).movimientoId, primera.movimientoId);
    await assert.rejects(local(sur, () => ventas.anularMovimientoConPermiso(3, primera.movimientoId, 'Prueba')), /no encontrado/);
    const resumen = token => local(token, () => reportes.resumenSedes());
    const inicial = await resumen(titular);
    assert.deepEqual(inicial.total, { tickets: 2, anulados: 0, ventas: 45, efectivo: 25, qr: 20, cmv: 6 });
    assert.deepEqual((await resumen(sur)).total, { tickets: 1, anulados: 0, ventas: 30, efectivo: 30, qr: 0, cmv: 6 });
    assert.equal((await local(centro, () => obtenerResumenCaja(1))).efectivo_esperado, 125);
    const total = () => resumenSedesAction({ sedes: [1, 2] });
    peticion('a', sur);
    assert.equal((await total()).status, 403);
    peticion('a', titular);
    assert.equal((await total()).status, 403);
    const permiso = (sedeId, consolidar) => cambiarAccesoSedeAction({ sedeId, usuarioId: 1, activo: true, consolidar });
    assert.ok((await permiso(1, true)).ok);
    assert.equal((await total()).status, 401);
    const autorizado = await sesion(a, 1, 'propietario', 1);
    peticion('a', autorizado);
    assert.equal((await total()).status, 403);
    assert.ok((await permiso(2, true)).ok);
    const conjunto = (await total()).data;
    assert.deepEqual(conjunto.total, { tickets: 3, anulados: 0, ventas: 75, efectivo: 55, qr: 20, cmv: 12 });
    assert.deepEqual(conjunto.existenciasActuales.map(f => [f.sedeId, f.unidades, f.valor]),
        [['1',7,14], ['2',3,9], [null,10,23]]);
    await local(sur, () => ventas.anularMovimientoConPermiso(3, segunda.movimientoId, 'Corrección de prueba'));
    await assert.rejects(local(sur, () => ventas.anularMovimientoConPermiso(3, segunda.movimientoId, 'Otra vez')), /ya fue anulado/);
    assert.equal((await cobrar(sur, ticketSur)).movimientoId, segunda.movimientoId);
    peticion('a', autorizado);
    const final = (await total()).data;
    assert.deepEqual(final.total, { ...inicial.total, anulados: 1 });
    assert.deepEqual(final.existenciasActuales.map(f => [f.unidades, f.valor]), [[7,14], [5,15], [12,29]]);
    assert.ok((await permiso(2, false)).ok);
    assert.equal((await total()).status, 403);
    assert.ok((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 3, activo: false })).ok);
    await assert.rejects(cobrar(sur, ticketSur), { status: 401 });
    await assert.rejects(local(centro, () => ventas.obtenerMovimientosCaja(1), 'b'), { status: 401 });
    const otro = await local(await sesion(b, 1, 'propietario', 1), () => reportes.resumenSedes(), 'b');
    assert.equal(otro.total.ventas, 70);
    assert.equal(otro.existenciasActuales[0].unidades, 40);
});

prueba('devolución parcial, reposición única, caja y consultas por ID', async ({ local, titular, centro, sur }) => {
    const { movimientoId } = await local(centro, () => ventas.registrarVentaCompleta(venta(1, 2, 2)));
    const ticket = await local(centro, u => obtenerTicketVenta(movimientoId, u));
    const datos = { ventaId: Number(movimientoId), lineas: [
        { detalleId: Number(ticket.items[0].detalleId), cantidad: 1, reponer: true }
    ] };
    await assert.rejects(local(sur, u => previsualizarDevolucion(u, datos)), { status: 404 });
    const vista = await local(titular, u => previsualizarDevolucion(u, datos));
    assert.equal(vista.monto, 15);
    const solicitud = { ...datos, revision: vista.revision, motivo: 'Recibo devuelto', clave: randomUUID() };
    const devolver = token => local(token, u => registrarDevolucion(u, solicitud));
    assert.equal((await devolver(titular)).repetida, false);
    assert.equal((await devolver(titular)).repetida, true);
    await assert.rejects(devolver(sur), { status: 404 });
    await assert.rejects(local(titular, () => ventas.anularMovimientoConPermiso(1, movimientoId, 'Prueba')), /devoluciones/);
    await assert.rejects(local(sur, () => ventas.registrarIngresoEfectivo(1, 5, 'Aporte', 3)), { status: 403 });
    await assert.rejects(local(sur, () => ventas.registrarEgreso(1, 1, 'Pago', 'efectivo', 3)), { status: 403 });
    await local(centro, () => ventas.registrarIngresoEfectivo(1, 5, 'Aporte', 2));
    await local(centro, () => ventas.registrarEgreso(1, 1, 'Pago', 'efectivo', 2));
    assert.equal((await local(centro, () => obtenerResumenCaja(1))).efectivo_esperado, 129);
    assert.equal((await local(sur, () => obtenerResumenCaja(2))).efectivo_esperado, 50);
    const resumen = await local(titular, () => reportes.resumenSedes());
    assert.deepEqual(resumen.total, { tickets: 2, ventas: 45, cmv: 6, anulados: 0, efectivo: 29, qr: 20 });
    assert.equal(resumen.existenciasActuales[0].unidades, 7);
    await assert.rejects(local(sur, () => reportes.obtenerEstadisticasCaja(1)), { status: 403 });
    await assert.rejects(local(sur, () => reportes.obtenerDesgloseMetodosPago(1)), { status: 403 });
    assert.equal((await local(titular, () => reportes.obtenerDesgloseMetodosPago(1)))[0].montoNeto, 25);
});

prueba('compra, corrección, merma, ajuste y Kardex independientes', async ({ local, titular, centro, sur }) => {
    const { compraId } = await local(sur, compra);
    const corregir = usuarioId => inv.corregirCompraInsumo({
        insumoId: 1, compraId, cantidadNueva: 6, costoNuevo: 24, motivo: 'Corrección de peso', usuarioId
    });
    await assert.rejects(local(titular, () => corregir(1)), /no existe/);
    await assert.rejects(local(centro, compra), { status: 403 });
    await assert.rejects(local(sur, () => inv.registrarMermaInsumo(1, 1, 'Merma', 1)), { status: 403 });
    await local(titular, () => inv.registrarCompraInsumo(1, 2, 4, 'Centro', null, { usuarioId: 1 }));
    await local(sur, () => corregir(3));
    await local(sur, () => inv.registrarMermaInsumo(1, 1.5, 'Merma', 3));
    await assert.rejects(local(sur, () => inv.registrarMermaInsumo(1, 5, 'Exceso', 3)), /insuficiente/i);
    await local(sur, () => inv.ajustarStockPorConteo(1, { sueltosBase: 4, motivo: 'Inventario' }, 3));
    for (const [token, saldo, cpp] of [[titular,10,2],[sur,4,4]]) {
        const [insumo] = await local(token, inv.obtenerInsumos);
        assert.deepEqual([insumo.stock_actual, insumo.costo_por_unidad], [saldo, cpp]);
        const revision = await local(token, inv.verificarIntegridadKardexInsumos);
        assert.equal(revision.integridadOk, true);
        assert.equal(revision.detalles[0].saldoCalculadoKardex, saldo);
        const { kardexInsumos } = await local(token, () => inv.obtenerKardexDetallado());
        assert.equal(kardexInsumos.some(f => f.proveedor_nombre === 'Proveedor sur'), token === sur);
    }
});

prueba('pendiente acreditado, reapertura del original, faltante local y recuperación con turno cerrado', async ({
    a, local, pools, titular, centro, sur
}) => {
    const { rows: [fila] } = await pools.a.query('SELECT fecha_apertura FROM cajas WHERE id=1');
    const datos = { ...venta(1, 2, 9), deviceId: 1, tenantId: a.tenantId, apertura: 0,
        origen_offline: true, created_at: new Date(fila.fecha_apertura.getTime()+1).toISOString() };
    const cobrar = token => local(token, () => ventas.registrarVentaCompleta(datos));
    await assert.rejects(cobrar(centro), { status: 403 });
    await local(titular, () => ventas.acreditarPendiente(datos));
    await assert.rejects(local(centro, () => ventas.registrarVentaCompleta({ ...datos, apertura: 1 })), { status: 403 });
    await assert.rejects(local(sur, () => ventas.registrarVentaCompleta({ ...venta(2, 3), claveVenta: datos.claveVenta })),
        { status: 403 });
    await assert.rejects(cobrar(sur), { status: 403 });
    await local(titular, () => cerrarCaja(1, 110, 1, 20));
    await assert.rejects(cobrar(centro), /abierta/);
    await local(titular, () => reabrirCajaConPermiso(1, 1, 'Conciliar pendiente'));
    const [r1,r2] = await Promise.all([cobrar(centro), cobrar(centro)]);
    assert.equal(r1.movimientoId, r2.movimientoId);
    assert.ok(r1.repetida || r2.repetida);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, -1);
    assert.equal((await local(sur, inv.obtenerInsumos))[0].stock_actual, 0);
    assert.deepEqual((await pools.a.query('SELECT apertura_origen, apertura_registro FROM operacion.cobros')).rows,
        [{ apertura_origen: 0, apertura_registro: 1 }]);
    await local(titular, () => ventas.anularMovimientoConPermiso(1, r1.movimientoId, 'Devolver pendiente'));
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 8);
    await local(titular, () => cerrarCaja(1, 110, 1, 20));
    assert.equal((await cobrar(centro)).movimientoId, r1.movimientoId);
});

prueba('descargas, diario, fiscalidad y entradas generales cerradas en el ensayo', async ({
    a, pools, local, titular, centro, sur
}) => {
    const diario = require('../../server/repositories/diario.repo');
    const analiticas = require('../../server/repositories/analiticas.repo');
    const { ejecutarConContextoTenant } = require('../../server/tenancy/tenant-context');
    await local(sur, compra);
    assert.equal(await obtenerUsuarioSesion({ method: 'GET', headers: cabecerasNegocio('a', titular) }), null);
    await assert.rejects(ejecutarConSesionAction(null, () => assert.fail('entrada general')), { status: 403 });
    const sinSesion = fn => ejecutarConContextoTenant({
        tenantId: a.tenantId, tenant: { tenant_id: a.tenantId }, pool: pools.a
    }, fn);
    for (const tarea of [diario.prepararDiario, diario.vistaPrevia, diario.reservarEnvio,
        diario.iniciarEnvio, diario.finalizarEnvio, diario.recuperarEnvios]) {
        await assert.rejects(sinSesion(() => tarea(new Date())), { status: 403 });
    }
    const { cobrarParteMesa } = require('../../server/repositories/division.repo');
    for (const fn of [reportes.generarReporteCSV, reportes.obtenerMetadatosReporteCSV, reportes.generarReporteExcel,
        () => cobrarParteMesa(1, {}), () => ventas.solicitarAutorizacionDescuento(1, null, {}),
        reportes.obtenerDatosReporteExcel, reportes.generarRCVComprasTXT, reportes.generarRCVComprasExcel,
        reportes.generarPaqueteMensualExcel, analiticas.obtenerMatrizRendimiento,
        () => cerrarCaja(1,110,1,20,'',{ notificarCierre: true }), () => ventas.confirmarFacturaEmitida(1, {}),
        () => ventas.registrarVentaCompleta({ ...venta(1, 1), conFactura: true }),
        () => ventas.registrarVentaCompleta({ ...venta(1, 1), tipoComprobante: 'factura' }),
        () => inv.eliminarInsumo(1, 'Baja de prueba', 1)]) {
        await assert.rejects(local(titular, () => fn()), { status: 403 });
    }
    for (const fn of [inv.obtenerInsumos, inv.obtenerKardexDetallado, reportes.obtenerTendenciasVentas]) {
        await assert.rejects(local(centro, () => fn()), { status: 403 });
        await assert.rejects(sinSesion(fn), { status: 403 });
    }
    for (const tabla of ['reportes_diarios','envios_diarios','solicitudes_fiscales','avisos','correos_cierre']) {
        assert.equal((await pools.a.query(`SELECT FROM operacion.${tabla}`)).rowCount, 0);
    }
    assert.equal((await pools.a.query('SELECT FROM movimientos')).rowCount, 0);
    assert.equal((await pools.a.query('SELECT FROM insumos')).rowCount, 0);
});

prueba('orden, listado y recepción por referencia local', async ({ local, titular, sur }) => {
    const ordenes = require('../../server/repositories/ordenes.repo');
    const referencia = randomUUID();
    const pedido = { referencia, proveedorNombre: 'Proveedor sur',
        lineas: [{ insumoId: 1, cantidad: 4, precioAcordado: 3 }] };
    await local(sur, u => ordenes.crearOrden(u, pedido));
    await local(sur, u => ordenes.emitirOrden(u, referencia));
    assert.deepEqual(await local(titular, u => ordenes.listarOrdenes(u)), []);
    await assert.rejects(local(titular, u => ordenes.obtenerOrden(u, referencia)), { status: 404 });
    const entrega = { referencia, clave: randomUUID(), linea: 1, cantidad: 3, costoTotal: 9 };
    const recibir = token => local(token, u => ordenes.recibirOrden(u, entrega));
    await assert.rejects(recibir(titular), { status: 404 });
    assert.equal((await recibir(sur)).repetida, false);
    assert.equal((await recibir(sur)).repetida, true);
    assert.equal((await local(sur, inv.obtenerInsumos))[0].stock_actual, 3);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 8);
});

prueba('conteo sin conflicto por actividad ajena, versión, rechazo por ID y ajuste', async ({ local, titular, sur }) => {
    const conteo = require('../../server/repositories/conteo.repo');
    const sesionId = randomUUID();
    const inicio = await local(sur, u => conteo.iniciarConteo({ sesionId }, u));
    assert.equal(inicio.lineas[0].saldoCorte, 0);
    const paralelo = await local(titular, u => conteo.iniciarConteo({ sesionId: randomUUID() }, u));
    assert.equal(paralelo.lineas[0].saldoCorte, 8);
    await assert.rejects(local(sur, u => conteo.iniciarConteo({ sesionId: randomUUID() }, u)), { status: 409 });
    await assert.rejects(local(titular, u => conteo.obtenerConteo({ sesionId }, u)), { status: 404 });
    await local(titular, () => inv.registrarMermaInsumo(1, 1, 'Prueba', 1));
    const edicion = { sesionId, version: 0, insumoId: 1, captura: { sueltosBase: 2, envasesCerrados: 0 } };
    const guardada = await local(sur, u => conteo.guardarCaptura(edicion, u));
    assert.equal(guardada.lineas[0].conflicto, null);
    const confirmar = { sesionId, version: 1, motivo: 'Verificado en local' };
    await assert.rejects(local(titular, u => conteo.confirmarConteo(confirmar, u)), { status: 404 });
    await local(sur, u => conteo.confirmarConteo(confirmar, u));
    await local(sur, u => conteo.confirmarConteo(confirmar, u));
    assert.equal((await local(sur, inv.obtenerInsumos))[0].stock_actual, 2);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 7);
});

prueba('el traslado de mesa exige origen, turno y destino de la misma sede', async ({ a, local, titular, sur }) => {
    const mesas = require('../../server/repositories/mesas.repo');
    const { trasladarMesa } = require('../../server/repositories/traslados.repo');
    const crear = (token, numero) => local(token, u => mesas.crearMesa(u.id, { zona: 'Patio', numero }));
    const origen = await crear(titular, 1);
    const destino = await crear(titular, 2);
    const ajena = await crear(sur, 1);
    await assert.rejects(crear(titular, 1), { status: 409 });
    const ref = { cajaId: 1, apertura: 0 };
    const cuenta = { ...ref, cuentaId: randomUUID(), mesaId: origen.mesaId, version: 0 };
    await local(titular, u => mesas.guardarCuentaMesa(u.id, {
        ...cuenta, ocupacion: 2, lineas: [{ productoId: 1, cantidad: 1, modificadoresIds: [] }]
    }));
    const traslado = { ...cuenta, version: 1, destinoId: destino.mesaId, versionDestino: 0,
        claveTraslado: randomUUID(), motivo: 'Cambio de mesa', tenantIdEsperado: a.tenantId };
    const mover = (token, datos) => local(token, u => trasladarMesa(u.id, datos));
    await assert.rejects(mover(sur, traslado), { status: 403 });
    await assert.rejects(mover(titular, { ...traslado, destinoId: ajena.mesaId }), { status: 404 });
    assert.equal((await mover(titular, traslado)).repetida, false);
    assert.equal((await mover(titular, traslado)).repetida, true);
    const plano = await local(titular, u => mesas.listarMesas(u.id, ref));
    assert.deepEqual(plano.map(m => m.estado), ['libre','ocupada']);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 8);
    const { consultarDivisionMesa } = require('../../server/repositories/division.repo');
    const division = { ...cuenta, version: 2, mesaId: destino.mesaId, tenantIdEsperado: a.tenantId };
    await assert.rejects(local(sur, u => consultarDivisionMesa(u.id, division)), { status: 403 });
    await local(titular, u => consultarDivisionMesa(u.id, division));
    const cobro = { ...cuenta, version: 2, mesaId: destino.mesaId,
        pago: { claveVenta: randomUUID(), metodoPago: 'efectivo', montoRecibido: 15 } };
    await assert.rejects(local(sur, u => mesas.cobrarMesa(u.id, cobro)), { status: 403 });
    await local(titular, u => mesas.cobrarMesa(u.id, cobro));
    assert.equal((await local(titular, u => mesas.cobrarMesa(u.id, cobro))).repetida, true);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 7);
});

prueba('cupo inicial del combo y carrera por la última unidad', async ({ local, titular, centro, sur }) => {
    await local(sur, compra);
    const combo = (caja, actor) => ventas.registrarVentaCompleta({
        ...venta(caja, actor), items: [{ productoId: 2, cantidad: 1 }]
    });
    await assert.rejects(local(sur, () => combo(2, 3)), /Límite/);
    const doble = await local(centro, () => combo(1, 2));
    assert.equal(doble.items[0].costoUnitario, 4);
    await local(titular, () => ventas.anularMovimientoConPermiso(1, doble.movimientoId, 'Revertir combo'));
    await local(titular, () => inv.registrarMermaInsumo(1, 7, 'Ensayo', 1));
    const carrera = await Promise.allSettled([1,2].map(() => local(centro, () => ventas.registrarVentaCompleta(venta(1,2)))));
    assert.equal(carrera.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(carrera.find(r => r.status === 'rejected').reason.message, /Stock insuficiente/);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 0);
    assert.equal((await local(sur, inv.obtenerInsumos))[0].stock_actual, 5);
});

prueba('retiro local, referencia y reserva sin consumo ni lectura cruzada', async ({ local, titular, centro, sur }) => {
    const retiro = require('../../server/repositories/retiro.repo');
    const dia = '2026-12-21';
    const reserva = { clave: randomUUID(), dia, desde: '13:00', hasta: '14:00',
        items: [{ productoId: 1, cantidad: 1 }] };
    const reservar = token => local(token, u => retiro.modificarRetiro(u, 'reservar', reserva));
    const { pedido } = await reservar(centro);
    assert.equal((await reservar(centro)).repetida, true);
    assert.deepEqual(await local(sur, u => retiro.agendaRetiro(u, { dia })), []);
    await assert.rejects(local(sur, u => retiro.recuperarRetiro(u, { referencia: pedido.referencia })), { status: 404 });
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 8);
    const { referencia } = pedido;
    const listo = await local(centro, u => retiro.modificarRetiro(u, 'listo', { referencia, version: 1, clave: randomUUID() }));
    const { actual } = await local(centro, u => retiro.recuperarRetiro(u, { referencia }));
    const solicitud = { referencia, version: listo.pedido.version, cotizacion: actual.cotizacion, clave: randomUUID(),
        cajaId: 1, metodoPago: 'efectivo', montoRecibido: 15, montoEfectivo: 15, montoQr: 0, cambioEntregado: 0 };
    const cobrar = token => local(token, u => retiro.modificarRetiro(u, 'cobrar', solicitud));
    await assert.rejects(cobrar(sur), { status: 404 });
    await cobrar(centro);
    assert.equal((await cobrar(centro)).repetida, true);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 7);
});

prueba('producción, costo y trazabilidad de lote sin préstamo de componentes', async ({ local, titular, sur }) => {
    const recetas = require('../../server/repositories/intermedios.repo');
    const datos = { clave: randomUUID(), salidaId: 2, version: 1, rendimientoReal: 1 };
    const confirmar = token => local(token, u => recetas.confirmarElaboracion(u, datos));
    await assert.rejects(confirmar(sur), /insuficiente/);
    const lote = await confirmar(titular);
    assert.equal(lote.cppResultante, 4);
    assert.equal((await confirmar(titular)).entradaId, lote.entradaId);
    assert.equal(await local(sur, u => recetas.obtenerElaboracion(u, datos.clave)), null);
    const saldos = token => local(token, inv.verificarIntegridadKardexInsumos);
    const calculado = await saldos(titular);
    assert.equal(calculado.integridadOk, true);
    assert.deepEqual(calculado.detalles.map(f => f.stockInsumo), [6,1]);
    assert.deepEqual((await saldos(sur)).detalles.map(f => f.stockInsumo), [0,0]);
}, async (pool, a) => {
    await pool.query("INSERT INTO insumos (nombre, unidad_medida) VALUES ('Lote', 'unidades')");
    await pool.query(`INSERT INTO formulas_intermedios
        (salida_id, tenant_id, usuario_id, version, unidad_salida, rendimiento_esperado, componentes)
        VALUES (2, $1, 1, 1, 'unidades', 1, $2)`, [a.tenantId, JSON.stringify([
        { insumoId: 1, unidad: 'unidades', cantidad: 2 }
    ])]);
});

prueba('recibo histórico confirmado, turno cerrado y evidencia de pago', async ({ pools, local, titular, centro, sur }) => {
    const { rows: [previa] } = await pools.a.query('SELECT clave_venta FROM operacion.movimientos WHERE id=1');
    const datos = { cajaId: 1, usuarioId: 2, claveVenta: previa.clave_venta, deviceId: 1,
        items: [{ productoId: 1, cantidad: 2 }], descripcion: '', metodoPago: 'mixto',
        montoEfectivo: 10, montoQr: 20, cambioEntregado: 0 };
    await local(titular, () => cerrarCaja(1, 110, 1, 20));
    const recuperar = (token, cambios) => local(token, () => ventas.registrarVentaCompleta({ ...datos, ...cambios }));
    await assert.rejects(recuperar(sur, { cajaId: 2, usuarioId: 3, deviceId: null }), { status: 403 });
    await assert.rejects(recuperar(centro, { montoEfectivo: 12, montoQr: 18 }), { status: 403 });
    await assert.rejects(recuperar(centro, { items: [{ productoId: 2, cantidad: 2 }] }), { status: 403 });
    const anterior = await recuperar(centro);
    assert.equal(anterior.movimientoId, '1');
    assert.equal(anterior.repetida, true);
    assert.equal(await local(centro, u => obtenerTicketVenta(1, u)), null);
    assert.equal((await local(titular, inv.obtenerInsumos))[0].stock_actual, 8);
    assert.equal((await local(titular, () => reportes.resumenSedes())).total.ventas, 30);
});

prueba('terminales, identidad, mínimos, vencimientos y rangos locales', async ({ local, titular, centro, sur }) => {
    const { listarDispositivos } = require('../../server/repositories/dispositivos.repo');
    const { obtenerUsuarioPorId } = require('../../server/repositories/auth.repo');
    const { obtenerSemaforoReposicion, obtenerRadarVencimientos } = require('../../server/repositories/analiticas.repo');
    assert.equal((await local(titular, () => listarDispositivos())).length, 1);
    assert.deepEqual(await local(sur, () => listarDispositivos()), []);
    await assert.rejects(local(centro, () => listarDispositivos()), { status: 403 });
    await assert.rejects(local(sur, () => obtenerUsuarioPorId(2)), { status: 403 });
    await local(sur, () => inv.registrarCompraInsumo(1, 3, 12, 'Compra', null, { usuarioId: 3 }, '2024-01-01'));
    assert.deepEqual((await local(sur, () => obtenerSemaforoReposicion())).items, []);
    assert.equal((await local(titular, () => obtenerSemaforoReposicion())).items[0].stock_actual, 8);
    assert.equal((await local(sur, obtenerRadarVencimientos)).alertas[0].valor_en_riesgo, 12);
    assert.deepEqual((await local(titular, obtenerRadarVencimientos)).items, []);
    const anterior = await local(titular, () => reportes.resumenSedes({ hasta: '2000-01-01' }));
    assert.equal(anterior.total.ventas, 0);
    assert.equal(anterior.existenciasActuales[0].unidades, 8);
    await assert.rejects(local(centro, () => reportes.resumenSedes()), { status: 403 });
}, pool => pool.query('UPDATE insumos SET stock_seguridad=10 WHERE id=1'));
