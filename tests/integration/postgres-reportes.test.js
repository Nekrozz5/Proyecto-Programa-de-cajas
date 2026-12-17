const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { leerHojas, validarExcelGeneral, centavos } = require('../helpers/validaciones-simulador');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { allQuery, enTransaccion, ejecutarConContextoTenant, runQuery } = require('../../server/repositories/db');
const cajas = require('../../server/repositories/cajas.repo');
const catalogo = require('../../server/repositories/catalogo.repo');
const inventario = require('../../server/repositories/inventario.repo');
const ventas = require('../../server/repositories/ventas.repo');
const reportes = require('../../server/repositories/reportes.repo');
const analiticas = require('../../server/repositories/analiticas.repo');

const DIA_MS = 86_400_000;
const inicioHoyBolivia = (ahora) => Math.floor((ahora - 4 * 3_600_000) / DIA_MS) * DIA_MS + 4 * 3_600_000;
const fechaUtc = (ms) => new Date(ms).toISOString();

async function crearUsuario(tenantId, nombre, rol) {
    const clave = randomUUID();
    const fila = await runQuery(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tenantId, nombre, nombre, clave, rol]);
    return fila.lastID;
}

async function prepararTurnos({ medianoche, tenantId, diferencia = 0, negocio = 'Taller de prueba', detalleIncompleto = false }) {
    const [admin, operador] = await enTransaccion(async () => {
        await runQuery(`INSERT INTO configuracion_negocio
            (id, nombre_negocio, regimen_tributario, emite_factura, iva_porcentaje, it_porcentaje, usa_vencimiento)
            VALUES (1, $1, 'regimen_general', 1, 13, 3, 1)
            ON CONFLICT (id) DO UPDATE SET nombre_negocio = excluded.nombre_negocio,
                regimen_tributario = 'regimen_general', emite_factura = 1, iva_porcentaje = 13,
                it_porcentaje = 3, usa_vencimiento = 1`, [negocio]);
        return [await crearUsuario(tenantId, 'Responsable', 'admin'), await crearUsuario(tenantId, 'Operador', 'user')];
    });

    const estacion = await cajas.crearCajaFisica('Terminal principal', admin);
    const caja = await cajas.abrirCaja(operador, 50, estacion);
    const insumoA = await inventario.crearInsumo('Artículo A', 'unidades', 6, 2, 10);
    const productoA = (await catalogo.crearProductoConInsumos({
        nombre: 'Artículo A', precio: 10 + diferencia, categoria: 'Repuestos',
        tipoComposicion: 'unitario', insumoUnitarioId: insumoA
    })).id;
    const insumoB = await inventario.crearInsumo('Artículo B', 'unidades', 6, 3);
    const productoB = (await catalogo.crearProductoConInsumos({
        nombre: 'Artículo B', precio: 10, categoria: 'Repuestos',
        tipoComposicion: 'unitario', insumoUnitarioId: insumoB
    })).id;
    const vence = fechaUtc(medianoche + 6 * DIA_MS).slice(0, 10);
    const insumo = await inventario.crearInsumo('Componente', 'unidad', 8, 4, 12, 1, vence);
    const receta = await catalogo.crearProductoConInsumos({
        nombre: 'Artículo ensamblado', precio: 8.5, categoria: 'Ensamblados',
        tipoComposicion: 'receta', insumosReceta: [{ insumoId: insumo, cantidad: 1 }]
    });
    await inventario.registrarCompraInsumo(insumo, 2, 8, 'Reposición', 'Proveedor A', {
        nroFacturaCompra: '101', proveedorNit: '1234', nroAutorizacionCuf: 'CUF-101',
        fechaFactura: fechaUtc(medianoche).slice(0, 10)
    });
    await inventario.registrarCompraInsumo(insumoB, 2, 6, 'Reposición', 'Proveedor B', {
        nroFacturaCompra: '102', proveedorNombre: 'Proveedor B', proveedorNit: '2345',
        nroAutorizacionCuf: 'CUF-102', fechaFactura: fechaUtc(medianoche).slice(0, 10)
    }, vence);
    const grupo = await catalogo.crearGrupoModificadores({
        nombre: 'Complementos', tipoSeleccion: 'multiple', opciones: [
            { nombre: 'Terminación especial', precioAdicional: 1 },
            { nombre: 'Etiqueta', precioAdicional: 0.5 }, { nombre: 'Empaque' }
        ]
    }, admin);
    await catalogo.asignarModificadoresAProducto(receta.id, [grupo], admin);
    const opciones = await allQuery('SELECT id FROM modificadores_opciones WHERE grupo_id = $1 ORDER BY id', [grupo]);
    const items = [
        { productoId: productoA, cantidad: 1 }, { productoId: productoB, cantidad: 1 },
        { productoId: receta.id, cantidad: 1, modificadores: opciones.map(({ id }) => Number(id)) }
    ];
    const mixta = await ventas.registrarVentaCompleta({
        cajaId: caja, usuarioId: operador, items, metodoPago: 'mixto', montoRecibido: 15,
        opcionesExtra: { descuentoTotal: 0.01, montoEfectivo: 12, montoQr: 17.99 + diferencia, tipoComprobante: 'factura', clienteTipoDocumento: 'CI', clienteNitCi: '1234567' }
    });
    assert.equal(mixta.cambio, 3);
    const egreso = await ventas.registrarEgreso(caja, 5, 'Reparación', 'efectivo', operador, {
        tipoComprobante: 'factura', nroFactura: '103', proveedorNit: '3456', proveedorNombre: 'Proveedor C',
        cufAutorizacion: 'CUF-103', fechaFactura: fechaUtc(medianoche).slice(0, 10)
    });
    const aporte = await ventas.registrarIngresoEfectivo(caja, 3, 'Sencillo', operador);
    const anulada = await ventas.registrarVentaCompleta(caja, [items[1]], 'efectivo', 10, 'Venta anulada', operador);
    await ventas.anularMovimientoConPermiso(admin, anulada.movimientoId, 'Devolución de prueba');
    await cajas.cerrarCaja(caja, 60, operador, 17.99 + diferencia, 'Conciliación del turno de prueba');

    const otraCaja = await cajas.abrirCaja(operador, 0, estacion);
    const historica = await ventas.registrarVentaCompleta({
        cajaId: otraCaja, usuarioId: operador, items: [items[0]], metodoPago: 'qr',
        opcionesExtra: { tipoComprobante: 'factura', clienteTipoDocumento: 'CI', clienteNitCi: '7654321' }
    });
    const fueraDeSemana = await ventas.registrarVentaCompleta(otraCaja, [items[1]], 'efectivo', 10, 'Venta antigua', operador);

    await enTransaccion(async () => {
        // Solo este fixture aislado cambia fechas históricas para probar filtros de reportes.
        await runQuery('ALTER TABLE cajas DISABLE TRIGGER USER');
        await runQuery('ALTER TABLE movimientos DISABLE TRIGGER USER');
        await runQuery('UPDATE cajas SET fecha_apertura = $1, fecha_cierre = $2 WHERE id = $3', [fechaUtc(medianoche), fechaUtc(medianoche + 6000), caja]);
        await runQuery('UPDATE cajas SET fecha_apertura = $1 WHERE id = $2', [fechaUtc(medianoche - 8 * DIA_MS), otraCaja]);
        await runQuery('UPDATE movimientos SET fecha_hora = $1 WHERE id IN ($2, $3, $4, $5)', [fechaUtc(medianoche), mixta.movimientoId, egreso, aporte, anulada.movimientoId]);
        if (detalleIncompleto) {
            // Simula en la base temporal una cabecera coherente cuyo detalle suma un centavo menos.
            await runQuery(`UPDATE movimientos SET subtotal_bruto = subtotal_bruto + 0.01,
                descuento_total = descuento_total + 0.01 WHERE id = $1`, [mixta.movimientoId]);
        }
        await runQuery('UPDATE movimientos SET fecha_anulacion = $1 WHERE id = $2', [fechaUtc(medianoche + 5000), anulada.movimientoId]);
        await runQuery('UPDATE movimientos SET fecha_hora = $1, regimen_tributario = NULL WHERE id = $2', [fechaUtc(medianoche - 1000), historica.movimientoId]);
        await runQuery('UPDATE movimientos SET fecha_hora = $1 WHERE id = $2', [fechaUtc(medianoche - 8 * DIA_MS), fueraDeSemana.movimientoId]);
        await runQuery('UPDATE movimientos_insumos SET fecha_hora = $1', [fechaUtc(medianoche + 1000)]);
        await runQuery('ALTER TABLE movimientos ENABLE TRIGGER USER');
        await runQuery('ALTER TABLE cajas ENABLE TRIGGER USER');
    });
    return { caja: Number(caja), otraCaja: Number(otraCaja), dia: fechaUtc(medianoche).slice(0, 10) };
}

async function leerReportes({ caja, otraCaja, dia }) {
    const filtros = { desde: dia, hasta: dia };
    const resumenCaja = await cajas.obtenerResumenCaja(caja);
    return {
        kpi: await reportes.obtenerEstadisticasCaja(caja),
        kpiHistorico: await reportes.obtenerEstadisticasCaja(otraCaja),
        arqueo: [resumenCaja.efectivo_esperado, resumenCaja.qr_esperado],
        pagos: await reportes.obtenerDesgloseMetodosPago(caja),
        tendencias: await reportes.obtenerTendenciasVentas(),
        analiticas: await analiticas.obtenerMetricasInteligencia({ dias: 2 }),
        historicoMatriz: await analiticas.obtenerMatrizRendimiento(30),
        csv: await reportes.generarReporteCSV(null, filtros),
        excel: await leerHojas(await reportes.generarReporteExcel(null, filtros)),
        paquete: await leerHojas(await reportes.generarPaqueteMensualExcel({ mes: dia.slice(0, 7) })),
        rcv: await reportes.obtenerComprasFacturadasRCV(filtros),
        rcvTxt: await reportes.generarRCVComprasTXT(filtros),
        rcvExcel: await leerHojas(await reportes.generarRCVComprasExcel(filtros))
    };
}

test('reportes y analíticas concilian resultados explícitos de dos tenants PostgreSQL aislados', { timeout: 60_000 }, async () => {
    const medianoche = inicioHoyBolivia(Date.now());
    await assert.rejects(reportes.obtenerTendenciasVentas(), /contexto de tenant obligatorio/i);

    await conBasesPostgres(['taller', 'tienda'], async (pools) => {
        const [taller, tienda] = Object.entries(pools).map(([slug, pool]) => contextoOperativo(pool, slug));
        await Promise.all([taller, tienda].map(({ pool }) => ejecutarMigracionesEnPool(pool)));
        const bajoTenant = ejecutarConContextoTenant;
        const [turnoA, turnoB] = await Promise.all([
            bajoTenant(taller, () => prepararTurnos({ medianoche, tenantId: taller.tenantId })),
            bajoTenant(tienda, () => prepararTurnos({
                medianoche, tenantId: tienda.tenantId, diferencia: 2, negocio: 'Tienda de prueba', detalleIncompleto: true
            }))
        ]);
        assert.deepEqual(turnoA, turnoB, 'los mismos IDs de turno deben resolverse en su propia base');
        const [a, b] = await Promise.all([
            bajoTenant(taller, () => leerReportes(turnoA)), bajoTenant(tienda, () => leerReportes(turnoB))
        ]);

        const { cantidadTickets, ventasTotales, descuentosTotales, costoTotalVentas, gananciaBruta,
            flujoNetoOperativo, debitoFiscalIva, impuestoTransaccionesIt, creditoFiscalIvaEgresos } = a.kpi;
        assert.deepEqual([cantidadTickets, ventasTotales, descuentosTotales, costoTotalVentas, gananciaBruta,
            flujoNetoOperativo, debitoFiscalIva, impuestoTransaccionesIt, creditoFiscalIvaEgresos],
        [1, 29.99, 0.01, 9, 20.99, 15.99, 3.9, 0.9, 0.65]);
        assert.deepEqual(a.arqueo, [60, 17.99]);
        assert.deepEqual(a.pagos.map(({ metodoPago, montoTotal, transacciones }) => [metodoPago, montoTotal, transacciones]),
            [['efectivo', 12, 1], ['qr', 17.99, 1]]);
        // Las tres cuotas son de 1/3 de centavo. A se insertó primero y tiene el menor detalle_id.
        const porProducto = Object.fromEntries(a.kpi.productosMasVendidos.map((p) =>
            [p.nombre, [p.unidades_vendidas, p.ingresos_generados, p.ganancia_generada]]));
        assert.deepEqual(porProducto, {
            'Artículo A': [1, 9.99, 7.99], 'Artículo B': [1, 10, 7], 'Artículo ensamblado': [1, 10, 6]
        });
        assert.deepEqual(a.tendencias.ventasPorHora, [{ hora: '00:00', cantidad_tickets: 1, total_vendido: 29.99 }]);
        assert.deepEqual(a.tendencias.comparativaSemanal, [
            { fecha: fechaUtc(medianoche - DIA_MS).slice(0, 10), cantidad_tickets: 1, ingresos: 10, egresos: 0 },
            { fecha: turnoA.dia, cantidad_tickets: 1, ingresos: 29.99, egresos: 5 }
        ]);
        assert.equal(a.analiticas.matrizRendimiento.productos.find((p) => p.producto_nombre === 'Artículo B').unidades_vendidas, 1);
        assert.equal(a.historicoMatriz.productos.find((p) => p.producto_nombre === 'Artículo B').unidades_vendidas, 2);
        const { semaforoReposicion, radarVencimientos } = a.analiticas;
        assert.deepEqual(Object.fromEntries(semaforoReposicion.items.map((item) =>
            [item.nombre, [item.stock_actual, item.sugerencia_compra, item.costo_estimado_inversion]])), {
            'Artículo A': [4, 11, 22],
            Componente: [9, 9, 36]
        });
        assert.equal(semaforoReposicion.costoTotalInversion, 58);
        const perecedero = radarVencimientos.grupos.critico_7d.find((item) => item.nombre === 'Componente');
        assert.equal(perecedero.valor_en_riesgo, 36);
        assert.deepEqual(a.rcv.map(({ nro_factura, importe_total_compra, credito_fiscal }) =>
            [nro_factura, importe_total_compra, credito_fiscal]), [
            ['103', 5, 0.65], ['101', 8, 1.04], ['102', 6, 0.78]
        ]);
        const filasTxt = a.rcvTxt.split('\r\n').map((fila) => fila.split('|'));
        assert.deepEqual(filasTxt.map((fila) => [fila.length, fila[4], fila[7], fila[19]]), [
            [22, '103', '5.00', '0.65'], [22, '101', '8.00', '1.04'], [22, '102', '6.00', '0.78']
        ]);
        const [columnasRcv, ...filasRcv] = a.rcvExcel['RCV Compras'];
        assert.equal(columnasRcv.length, 22);
        assert.deepEqual(filasRcv.map((fila) => [fila[4], fila[7], fila[19]]), [
            ['103', 5, 0.65], ['101', 8, 1.04], ['102', 6, 0.78]
        ]);
        assert.equal(a.kpiHistorico.debitoFiscalIva, 1.3);
        assert.ok(a.paquete['Resumen Mensual'].some((fila) => fila[0] === 'Resultado operativo estimado'));
        assert.ok(a.paquete['Pagos'].some((fila) => fila[1] === 'efectivo' && fila[2] === 12));
        assert.equal(a.paquete['RCV Compras Validado'][0].length, 22);
        assert.ok(a.paquete['Pendientes'].some((fila) => String(fila[0]).startsWith('VENTA-')));
        validarExcelGeneral(a.excel, {
            mixta: [30, 0.01, 29.99, 12, 17.99], ventas: [30, 0.01, 29.99, 12, 17.99],
            cmv: 9, utilidad: 20.99, resultado: 15.99,
            arqueo: [50, 60, 60, 0, 17.99, 17.99, 0],
            producto: 'Artículo ensamblado', rentabilidad: [1, 10, 0, 10, 4, 6],
            insumo: 'Componente', compra: [2, 4, 8, 1.04], inventario: [9, 4, 36],
            reingreso: ['Artículo B', 1, 7], anulacion: [10, 10, 0, 'Responsable', 'Devolución de prueba'],
            pendientes: []
        });
        assert.deepEqual(Object.keys(a.rcvExcel), ['RCV Compras']);
        const detalle = a.excel['Detalle Ventas (CMV)'];
        assert.ok(detalle.some((fila) => fila.includes('Terminación especial (+Bs 1.0), Etiqueta (+Bs 0.5), Empaque')));
        const completadas = detalle.filter((fila) => fila[18] === 'completado');
        assert.equal(completadas.length, 3);
        assert.deepEqual(completadas.map((fila) => fila[5]), ['Artículo ensamblado', 'Artículo B', 'Artículo A']);
        assert.ok(completadas[0][0] > completadas[1][0] && completadas[1][0] > completadas[2][0]);
        const prorrateo = Object.fromEntries(completadas.map((fila) => [fila[5], fila.slice(12, 14)]));
        assert.deepEqual(prorrateo, { 'Artículo A': [0.01, 9.99], 'Artículo B': [0, 10], 'Artículo ensamblado': [0, 10] });
        for (const fila of completadas) {
            assert.deepEqual([fila[9], fila[13], fila[16]], porProducto[fila[5]], fila[5]);
        }
        assert.equal(completadas.reduce((total, fila) => total + centavos(fila[12]), 0), 1);
        assert.equal(completadas.reduce((total, fila) => total + centavos(fila[13]), 0), 2999);
        assert.equal(a.excel['Kardex Productos'], undefined);
        assert.ok(a.excel['Kardex Insumos'].some((fila) => fila.includes('reingreso_anulacion')));
        assert.ok(a.excel['Kardex Insumos'].some((fila) => fila.includes('consumo_venta')));
        assert.match(a.csv, /^\uFEFFID_Movimiento;/);
        const filasCsv = a.csv.split('\r\n').slice(1).map((fila) => fila.split(';'));
        assert.equal(filasCsv.length, 4);
        const ventaCsv = filasCsv.find((fila) => fila[7] === 'mixto');
        assert.deepEqual(ventaCsv.slice(12, 17), ['30.00', '0.01', '29.99', '12.00', '17.99']);
        assert.deepEqual(ventaCsv.slice(20, 24), ['9.00', '20.99', '3.90', '0.90']);
        assert.match(b.csv, /^\uFEFFID_Movimiento;/);
        assert.doesNotMatch(b.csv, /Taller de prueba/);
        assert.equal(b.kpi.ventasTotales, 31.99);
        assert.deepEqual(b.arqueo, [60, 19.99]);
        assert.equal(b.tendencias.ventasPorHora[0].total_vendido, 31.99);

        // El ticket incompleto conserva su cabecera y el CMV. La venta anulada sigue en el detalle.
        assert.deepEqual([b.kpi.subtotalBrutoVentas, b.kpi.descuentosTotales, b.kpi.costoTotalVentas], [32.01, 0.02, 9]);
        assert.deepEqual(b.kpi.productosMasVendidos, []);
        const cabecera = b.excel.Movimientos.find((fila) => fila[7] === 'mixto');
        assert.deepEqual(cabecera.slice(12, 15), [32.01, 0.02, 31.99]);
        assert.equal(cabecera[20], 9);
        const lineasB = b.excel['Detalle Ventas (CMV)'].filter((fila) => typeof fila[0] === 'number');
        assert.deepEqual(lineasB.map((fila) => [fila[5], fila[18]]), [['Artículo B', 'anulado']]);
        assert.equal(b.excel['Rentabilidad por Producto'].length, 1);
        const cmvMensual = (informe) => informe.paquete['Resumen Mensual'].find(([concepto]) => concepto === 'CMV')[1];
        assert.equal(cmvMensual(b), cmvMensual(a));
    }, { options: '-c timezone=Asia/Tokyo' });
});

test('el turno y el Excel concilian dos centavos de descuento con los costos congelados', { timeout: 60_000 }, async () => {
    await conBasesPostgres(['conciliacion'], async ({ conciliacion: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        const contexto = contextoOperativo(pool, 'conciliacion');
        await ejecutarConContextoTenant(contexto, async () => {
            const admin = await crearUsuario(contexto.tenantId, 'Responsable', 'admin');
            const operador = await crearUsuario(contexto.tenantId, 'Operador', 'user');
            const estacion = await cajas.crearCajaFisica('Terminal principal', admin);
            const caja = await cajas.abrirCaja(operador, 0, estacion);
            const insumos = {};
            const productos = {};
            // El orden del catálogo difiere del orden de detalle: C tiene el menor ID de producto.
            for (const [nombre, precio, costo] of [
                ['Artículo C', 10, 4], ['Artículo A', 10, 2], ['Refresco', 5, 1.25], ['Artículo B', 10, 3]
            ]) {
                insumos[nombre] = await inventario.crearInsumo(nombre, 'unidades', 6, costo);
                productos[nombre] = (await catalogo.crearProductoConInsumos({
                    nombre, precio, categoria: 'Prueba', tipoComposicion: 'unitario', insumoUnitarioId: insumos[nombre]
                })).id;
            }
            const item = (nombre, cantidad = 1) => ({ productoId: productos[nombre], cantidad });
            const ordenDetalle = ['Artículo A', 'Artículo B', 'Artículo C', 'Refresco'];
            const descontada = await ventas.registrarVentaCompleta({
                cajaId: caja, usuarioId: operador, items: ordenDetalle.map((nombre) => item(nombre)),
                metodoPago: 'efectivo', montoRecibido: 35, opcionesExtra: { descuentoTotal: 0.02 }
            });
            const sinDescuento = await ventas.registrarVentaCompleta(
                caja, [item('Artículo B', 2), item('Refresco')], 'efectivo', 25, 'Sin descuento', operador
            );
            const anulada = await ventas.registrarVentaCompleta(
                caja, [item('Artículo C', 2)], 'efectivo', 20, 'Venta anulada', operador
            );
            await ventas.anularMovimientoConPermiso(admin, anulada.movimientoId, 'Devolución de prueba');
            // La venta de A conserva Bs 2 de costo aunque su CPP vigente suba a Bs 6.
            await inventario.registrarCompraInsumo(insumos['Artículo A'], 5, 50, 'Cambio de CPP de prueba');

            const leerPersistencia = async () => ({
                cabeceras: (await pool.query('SELECT * FROM movimientos WHERE caja_id = $1 ORDER BY id', [caja])).rows,
                detalles: (await pool.query(`SELECT d.* FROM detalle_movimientos d
                    JOIN movimientos m ON m.id = d.movimiento_id WHERE m.caja_id = $1 ORDER BY d.id`, [caja])).rows
            });
            const leerTurnoYExcel = async () => {
                const kpi = await reportes.obtenerEstadisticasCaja(caja);
                const hojas = await leerHojas(await reportes.generarReporteExcel(caja));
                assert.equal(Object.keys(hojas).length, 10);
                assert.equal(hojas['Inventario Kardex'].find((fila) => fila[1] === 'Artículo A')[5], 6);
                return { kpi, movimientos: hojas.Movimientos, detalle: hojas['Detalle Ventas (CMV)'],
                    rentabilidad: hojas['Rentabilidad por Producto'] };
            };

            const antes = await leerPersistencia();
            const { kpi, movimientos, detalle, rentabilidad } = await leerTurnoYExcel();
            assert.deepEqual(await leerPersistencia(), antes, 'la primera lectura conserva cabeceras y detalles');
            assert.deepEqual(await leerTurnoYExcel(), { kpi, movimientos, detalle, rentabilidad });
            assert.deepEqual(await leerPersistencia(), antes, 'la segunda lectura conserva cabeceras y detalles');

            const filas = detalle.filter((fila) => typeof fila[0] === 'number');
            const lineasTicket = (venta) => filas.filter((fila) => fila[1] === Number(venta.movimientoId));
            const conDescuento = lineasTicket(descontada);
            const detallesGuardados = antes.detalles.filter((fila) => Number(fila.movimiento_id) === Number(descontada.movimientoId));
            assert.deepEqual(detallesGuardados.map((fila) => Number(fila.producto_id)), ordenDetalle.map((nombre) => Number(productos[nombre])));
            assert.deepEqual(conDescuento.map((fila) => fila[0]), detallesGuardados.map((fila) => Number(fila.id)).reverse());
            // Cantidad, precio, bruto, descuento, neto, costo unitario, CMV y margen en Bs.
            const detallePorNombre = (lineas) => Object.fromEntries(lineas.map((fila) => [fila[5], fila.slice(9, 17)]));
            assert.deepEqual(detallePorNombre(conDescuento), {
                'Artículo A': [1, 10, 10, 0.01, 9.99, 2, 2, 7.99],
                'Artículo B': [1, 10, 10, 0.01, 9.99, 3, 3, 6.99],
                'Artículo C': [1, 10, 10, 0, 10, 4, 4, 6],
                Refresco: [1, 5, 5, 0, 5, 1.25, 1.25, 3.75]
            });
            assert.deepEqual(detallePorNombre(lineasTicket(sinDescuento)), {
                'Artículo B': [2, 10, 20, 0, 20, 3, 6, 14],
                Refresco: [1, 5, 5, 0, 5, 1.25, 1.25, 3.75]
            });
            const excluidas = filas.filter((fila) => fila[18] !== 'completado');
            assert.deepEqual(excluidas.map((fila) => [fila[1], fila[5], fila[18]]),
                [[Number(anulada.movimientoId), 'Artículo C', 'anulado']]);

            // Bruto, descuento, neto, CMV y margen en centavos. Los totales del libro proceden de la cabecera.
            const completadas = filas.filter((fila) => fila[18] === 'completado');
            const sumarDetalle = (lineas) => [11, 12, 13, 15, 16]
                .map((columna) => lineas.reduce((suma, fila) => suma + centavos(fila[columna]), 0));
            for (const [venta, esperado] of [[descontada, [3500, 2, 3498, 1025, 2473]], [sinDescuento, [2500, 0, 2500, 725, 1775]]]) {
                const cabecera = movimientos.find((fila) => fila[0] === Number(venta.movimientoId));
                assert.deepEqual(sumarDetalle(lineasTicket(venta)), esperado);
                assert.deepEqual([12, 13, 14, 20, 21].map((i) => centavos(cabecera[i])), esperado);
            }
            const total = [6000, 2, 5998, 1750, 4248];
            assert.equal(kpi.cantidadTickets, 2);
            assert.equal(completadas.length, 6);
            assert.deepEqual(sumarDetalle(completadas), total);
            assert.deepEqual([kpi.subtotalBrutoVentas, kpi.descuentosTotales, kpi.ventasTotales, kpi.costoTotalVentas, kpi.gananciaBruta]
                .map((importe) => centavos(importe)), total);
            assert.deepEqual(sumarDetalle([detalle.find((fila) => fila[0] === 'TOTAL VENTAS')]), total);
            assert.deepEqual(rentabilidad.find((fila) => fila[0] === 'TOTAL').slice(5, 10).map((importe) => centavos(importe)), total);

            // Unidades y los cinco importes por producto en el mismo orden que los totales.
            const esperados = {
                'Artículo A': [1, 1000, 1, 999, 200, 799], 'Artículo B': [3, 3000, 1, 2999, 900, 2099],
                'Artículo C': [1, 1000, 0, 1000, 400, 600], Refresco: [2, 1000, 0, 1000, 250, 750]
            };
            const productosExcel = rentabilidad.filter((fila) => typeof fila[0] === 'number');
            assert.equal(productosExcel.length, 4);
            assert.equal(kpi.productosMasVendidos.length, 4);
            assert.deepEqual(Object.fromEntries(productosExcel.map((fila) => [fila[1], [fila[4],
                ...fila.slice(5, 10).map((importe) => centavos(importe))]])), esperados);
            assert.deepEqual(Object.fromEntries(kpi.productosMasVendidos.map((p) => [p.nombre,
                [p.unidades_vendidas, centavos(p.ingresos_generados), centavos(p.ganancia_generada)]])),
            Object.fromEntries(Object.entries(esperados).map(([nombre, datos]) => [nombre, [datos[0], datos[3], datos[5]]])));
            for (const [nombre, [unidades, ...importes]] of Object.entries(esperados)) {
                const lineas = completadas.filter((fila) => fila[5] === nombre);
                assert.equal(lineas.reduce((suma, fila) => suma + fila[9], 0), unidades, nombre);
                assert.deepEqual(sumarDetalle(lineas), importes, nombre);
            }
        });
    });
});

test('CMV por ticket y margen histórico tras cambiar el CPP y anular un combo', { timeout: 60_000 }, async () => {
    await conBasesPostgres(['margen'], async ({ margen: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        const contexto = contextoOperativo(pool, 'margen');
        await ejecutarConContextoTenant(contexto, async () => {
            const admin = await crearUsuario(contexto.tenantId, 'Responsable', 'admin');
            const operador = await crearUsuario(contexto.tenantId, 'Operador', 'user');
            const estacion = await cajas.crearCajaFisica('Terminal', admin);
            const caja = await cajas.abrirCaja(operador, 0, estacion);
            const harina = await inventario.crearInsumo('Harina', 'gramos');
            const polvo = await inventario.crearInsumo('Polvo', 'gramos');
            const sustituto = await inventario.crearInsumo('Concentrado', 'gramos', 1, 10);
            await inventario.registrarCompraInsumo(harina, 200, 1.50);
            await inventario.registrarCompraInsumo(polvo, 1000, 4);
            const porcion = await catalogo.crearProductoConInsumos({
                nombre: 'Porción', precio: 2, tipoComposicion: 'receta',
                insumosReceta: [{ insumoId: harina, cantidad: 100 }]
            });
            const muestra = await catalogo.crearProductoConInsumos({
                nombre: 'Muestra', precio: 1, tipoComposicion: 'unitario', insumoUnitarioId: polvo
            });
            const combo = await catalogo.crearProductoConInsumos({
                nombre: 'Combo', precio: 5, tipoComposicion: 'combo',
                componentesCombo: [{ productoId: porcion.id, cantidad: 1 }]
            });
            assert.deepEqual([porcion.costo, muestra.costo, combo.costo], [0.75, 0.004, 0.75]);
            const grupo = await catalogo.crearGrupoModificadores({
                nombre: 'Variante', opciones: [{ nombre: 'Concentrado', insumoId: sustituto,
                    insumoReemplazadoId: harina, cantidadInsumo: 0.0004, precioAdicional: 0.10 }]
            }, admin);
            await catalogo.asignarModificadoresAProducto(porcion.id, [grupo], admin);
            const [opcion] = await allQuery('SELECT id FROM modificadores_opciones WHERE grupo_id = $1', [grupo]);
            const items = [
                { productoId: combo.id, cantidad: 1 },
                { productoId: porcion.id, cantidad: 1, modificadores: [opcion.id] },
                { productoId: muestra.id, cantidad: 1 }
            ];
            const vender = () => ventas.registrarVentaCompleta({
                cajaId: caja, usuarioId: operador, items, metodoPago: 'efectivo', montoRecibido: 10,
                opcionesExtra: { descuentoTotal: 0.01 }
            });
            const primera = await vender();
            const leerCobro = (venta) => allQuery(`SELECT m.subtotal_bruto, m.descuento_total, m.monto,
                m.cambio, m.iva_monto, m.it_monto, mp.monto AS pago FROM movimientos m
                JOIN movimientos_pagos mp ON mp.movimiento_id = m.id WHERE m.id = $1`, [venta.movimientoId]);
            const original = await leerCobro(primera);
            assert.deepEqual(original.map((m) => [m.subtotal_bruto, m.descuento_total, m.monto, m.cambio, m.pago]),
                [[8.10, 0.01, 8.09, 1.91, 8.09]]);
            assert.deepEqual(await allQuery(`SELECT cantidad_insumo, precio_adicional, costo_adicional
                FROM detalle_movimientos_modificadores`),
            [{ cantidad_insumo: 0.0004, precio_adicional: 0.1, costo_adicional: -0.746 }]);
            const leerDetalle = async () => (await leerHojas(await reportes.generarReporteExcel(caja)))['Detalle Ventas (CMV)'];
            const deTicket = (filas, venta) => filas.filter((f) => f[1] === Number(venta.movimientoId))
                .sort((a, b) => a[0] - b[0]).map((f) => [f[5], ...f.slice(12, 17)]);
            // Descuento al mayor bruto. Dos costos de 0,004 empatan y la porción tiene el primer detalle.
            const inicial = [
                ['Combo', 0.01, 4.99, 0.75, 0.75, 4.24],
                ['Porción', 0, 2.10, 0.004, 0.01, 2.09],
                ['Muestra', 0, 1, 0.004, 0, 1]
            ];
            assert.deepEqual(deTicket(await leerDetalle(), primera), inicial);

            const anulada = await ventas.registrarVentaCompleta(caja, [items[0]], 'efectivo', 5, 'Devolución', operador);
            // Los dos combos agotaron los 200 g. La porción sustituida no consumió harina.
            const compra = await inventario.registrarCompraInsumo(harina, 200, 2.50);
            assert.deepEqual([compra.nuevoStock, compra.nuevoCostoUnitario], [200, 0.0125]);
            await ventas.anularMovimientoConPermiso(admin, anulada.movimientoId, 'Devolución del combo');
            const kardex = await allQuery(`SELECT tipo, cantidad, stock_resultante, costo_unitario,
                costo_promedio_resultante, monto_total_compra FROM movimientos_insumos
                WHERE movimiento_id = $1 ORDER BY id`, [anulada.movimientoId]);
            assert.deepEqual(kardex.map((k) => [k.tipo, k.cantidad, k.stock_resultante, k.costo_unitario,
                k.costo_promedio_resultante, k.monto_total_compra]), [
                ['consumo_venta', 100, 0, 0.0075, 0.0075, 0.75],
                ['reingreso_anulacion', 100, 300, 0.0075, 0.0125, 0.75]
            ]);
            assert.deepEqual(deTicket(await leerDetalle(), primera), inicial);
            const vigentes = await allQuery('SELECT costo FROM productos WHERE id IN ($1, $2)', [porcion.id, combo.id]);
            assert.deepEqual(vigentes.map((p) => p.costo), [1.25, 1.25]);
            const segunda = await vender();
            assert.deepEqual(await leerCobro(primera), original);
            assert.deepEqual(await leerCobro(segunda), original);
            assert.deepEqual((await allQuery(`SELECT costo_unitario_congelado FROM detalle_movimientos_combos
                ORDER BY detalle_movimiento_id`)).map((c) => c.costo_unitario_congelado), [0.75, 0.75, 1.25]);

            // Tres tickets de 0,004 por separado aportan cero. Redondear 2,028 por turno daría 2,03.
            for (let i = 0; i < 3; i++) {
                await ventas.registrarVentaCompleta(caja, [items[2]], 'efectivo', 1, 'Muestra', operador);
            }
            await ventas.registrarEgreso(caja, 0.50, 'Otro egreso', 'efectivo', operador, { categoriaContable: 'otro' });
            const turno = await reportes.obtenerEstadisticasCaja(caja);
            assert.deepEqual([turno.cantidadTickets, turno.ventasTotales, turno.costoTotalVentas, turno.gananciaBruta,
                turno.totalEgresos, turno.flujoNeto, turno.resultadoOperativoEstimado, turno.flujoNetoCaja],
            [5, 19.18, 2.02, 17.16, 0.50, 16.66, 17.16, 18.68]);
            const hojas = await leerHojas(await reportes.generarReporteExcel(caja));
            const detalle = hojas['Detalle Ventas (CMV)'];
            assert.deepEqual(deTicket(detalle, primera), inicial);
            assert.deepEqual(deTicket(detalle, segunda), [['Combo', 0.01, 4.99, 1.25, 1.25, 3.74], ...inicial.slice(1)]);
            assert.equal(detalle.find((f) => f[1] === Number(anulada.movimientoId))[18], 'anulado');
            const completas = detalle.filter((f) => f[18] === 'completado');
            assert.deepEqual([13, 15, 16].map((i) => completas.reduce((s, f) => s + centavos(f[i]), 0)), [1918, 202, 1716]);
            assert.deepEqual(hojas.Movimientos.find((f) => f[0] === 'TOTAL VENTAS').slice(20, 22), [2.02, 17.16]);
            const rentabilidad = hojas['Rentabilidad por Producto'];
            assert.deepEqual(rentabilidad.find((f) => f[0] === 'TOTAL').slice(7, 10), [19.18, 2.02, 17.16]);
            for (const [nombre, neto, costo, margen] of [
                ['Combo', 9.98, 2, 7.98], ['Porción', 4.20, 0.02, 4.18], ['Muestra', 5, 0, 5]
            ]) {
                assert.deepEqual(rentabilidad.find((f) => f[1] === nombre).slice(7, 10), [neto, costo, margen]);
                assert.equal(turno.productosMasVendidos.find((p) => p.nombre === nombre).ganancia_generada, margen);
            }
            assert.equal(hojas['Resumen Contable'].find((f) => f[0] === 'Flujo neto (ganancia bruta - egresos)')[1], 16.66);

            // 0,25 × 0,004 + 0,004 = 0,005. El mayor resto prevalece sobre el ID menor.
            const fraccion = await ventas.registrarVentaCompleta(caja,
                [{ ...items[2], cantidad: 0.25 }, items[1]], 'efectivo', 2.35, 'Fracción', operador);
            assert.deepEqual(deTicket(await leerDetalle(), fraccion), [
                ['Muestra', 0, 0.25, 0.004, 0, 0.25],
                ['Porción', 0, 2.10, 0.004, 0.01, 2.09]
            ]);
            const csv = await reportes.generarReporteCSV(caja);
            const fila = csv.split('\r\n').map((r) => r.split(';')).find((r) => Number(r[0]) === Number(fraccion.movimientoId));
            assert.deepEqual(fila.slice(20, 22), ['0.01', '2.34']);
            assert.equal((await reportes.obtenerEstadisticasCaja(caja)).costoTotalVentas, 2.03);
        });
    });
});
