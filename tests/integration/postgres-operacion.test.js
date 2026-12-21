const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { allQuery, getQuery, runQuery, ejecutarConContextoTenant } = require('../../server/repositories/db');
const catalogo = require('../../server/repositories/catalogo.repo');
const cajas = require('../../server/repositories/cajas.repo');
const inventario = require('../../server/repositories/inventario.repo');
const ventas = require('../../server/repositories/ventas.repo');
const { consultarEstadoComercial } = require('../e2e/helpers/datos-comerciales');

async function crearUsuario(nombre, rol, tenantId) {
    const pin = randomUUID();
    const insercion = await runQuery(
        'INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [tenantId, nombre, nombre, pin, rol]
    );
    assert.ok(insercion.lastID);
    return insercion.lastID;
}

const campo = async (sql, params) => Object.values(await getQuery(sql, params))[0];
const stockInsumo = (id) => campo('SELECT stock_actual FROM insumos WHERE id = $1', [id]);
const cupoCombo = (id) => campo('SELECT limite_unidades_restante FROM productos WHERE id = $1', [id]);
const formatoFecha = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

async function comprobarOperacion(tenantId) {
    const admin = await crearUsuario('Responsable', 'admin', tenantId);
    const operador = await crearUsuario('Operador', 'user', tenantId);
    await runQuery(`
        INSERT INTO configuracion_negocio
            (id, regimen_tributario, emite_factura, iva_porcentaje, it_porcentaje, usa_vencimiento, usa_recetas_ensamblaje)
        VALUES (1, 'regimen_general', 1, 13, 3, 1, 1)
        ON CONFLICT (id) DO UPDATE SET regimen_tributario = excluded.regimen_tributario,
            emite_factura = 1, iva_porcentaje = 13, it_porcentaje = 3, usa_vencimiento = 1, usa_recetas_ensamblaje = 1
    `);

    const categoria = await catalogo.crearCategoria('Artículos compuestos');
    assert.ok(categoria.id);
    assert.deepEqual(await catalogo.crearCategoria(categoria.nombre), categoria);
    const base = await inventario.crearInsumo('Componente base', 'unidades', 12, 2);
    const alternativo = await inventario.crearInsumo('Componente alternativo', 'unidades', 10, 3);
    assert.equal((await inventario.obtenerInsumos()).length, 2);

    const insumoDirecto = await inventario.crearInsumo('Reventa física', 'unidades', 3, 4, 0, 1, '2090-08-01', null, admin);
    const directo = (await catalogo.crearProductoConInsumos({ nombre: 'Artículo de reventa', precio: 8, categoria: categoria.nombre, tipoComposicion: 'unitario', insumoUnitarioId: insumoDirecto })).id;
    const insumoSinVencimiento = await inventario.crearInsumo('Reventa sin fecha', 'unidades', 1, 1);
    const sinVencimiento = (await catalogo.crearProductoConInsumos({ nombre: 'Artículo sin fecha', precio: 5, categoria: categoria.nombre, tipoComposicion: 'unitario', insumoUnitarioId: insumoSinVencimiento })).id;
    const receta = await catalogo.crearProductoConInsumos({
        nombre: 'Artículo ensamblado', precio: 10, categoria: categoria.nombre,
        tipoComposicion: 'receta', insumosReceta: [{ insumoId: base, cantidad: 1 }]
    });
    const asignacion = await catalogo.asignarIngredienteReceta(receta.id, base, 2);
    assert.equal(asignacion.nuevoCostoProducto, 4);
    await assert.rejects(catalogo.crearProductoConInsumos({
        nombre: 'Producto incompleto', precio: 10, categoria: 'Categoría transitoria', tipoComposicion: 'receta',
        insumosReceta: [{ insumoId: base, cantidad: 1 }, { insumoId: base, cantidad: 1 }]
    }), /duplicado/);
    assert.deepEqual(await catalogo.obtenerCategorias(), [categoria]);

    const combo = await catalogo.crearProductoConInsumos({
        nombre: 'Paquete promocional', precio: 22, categoria: categoria.nombre, tipoComposicion: 'combo',
        componentesCombo: [{ productoId: receta.id, cantidad: 1 }, { productoId: directo, cantidad: 1 }],
        limiteMaximoActivo: true, limiteUnidadesTotal: 3
    });
    const grupo = await catalogo.crearGrupoModificadores({
        nombre: 'Variante',
        opciones: [{ nombre: 'Sustitución', insumoId: alternativo, insumoReemplazadoId: base, cantidadInsumo: 1, precioAdicional: 2 }]
    }, admin);
    await catalogo.asignarModificadoresAProducto(receta.id, [grupo, grupo], admin);
    const productos = await catalogo.obtenerProductos();
    assert.equal(productos.length, 4);
    const fichaReceta = productos.find((producto) => producto.id === receta.id);
    assert.equal(fichaReceta.unidades_disponibles, 6);
    assert.deepEqual(fichaReceta.grupos_modificadores_ids, [grupo]);
    const [opcion] = fichaReceta.grupos_modificadores[0].opciones;
    assert.equal(productos.find((producto) => producto.id === combo.id).unidades_disponibles, 3);

    const estacion = await cajas.crearCajaFisica('Terminal principal', admin);
    const caja = await cajas.abrirCaja(operador, 50, estacion);
    const venta = (items, metodoPago, datos = {}) => ventas.registrarVentaCompleta({
        cajaId: caja, usuarioId: operador, items, metodoPago, ...datos
    });
    const efectivo = await venta([{ productoId: receta.id, cantidad: 1, modificadores: [opcion.id] }], 'efectivo', {
        montoRecibido: 20, opcionesExtra: { tipoComprobante: 'factura', clienteTipoDocumento: 'CI', clienteNitCi: '1234567' }
    });
    assert.equal(efectivo.nroFactura, null);
    assert.equal(efectivo.cambio, 8);
    const qr = await venta([{ productoId: directo, cantidad: 1 }], 'qr', { opcionesExtra: { referenciaQr: 'QR-001' } });
    const mixta = await venta([{ productoId: combo.id, cantidad: 1 }], 'mixto', {
        opcionesExtra: { descuentoTotal: 2, montoEfectivo: 7, montoQr: 13, referenciaQr: 'QR-002' }, montoRecibido: 10
    });
    assert.equal(mixta.cambio, 3);
    assert.equal(mixta.montoTotal, 20);
    const pagos = (id) => allQuery('SELECT metodo_pago, monto, referencia FROM movimientos_pagos WHERE movimiento_id = $1 ORDER BY id', [id]);
    assert.deepEqual(await pagos(efectivo.movimientoId), [{ metodo_pago: 'efectivo', monto: 12, referencia: null }]);
    assert.deepEqual(await pagos(qr.movimientoId), [{ metodo_pago: 'qr', monto: 8, referencia: 'QR-001' }]);
    assert.deepEqual(await pagos(mixta.movimientoId), [
        { metodo_pago: 'efectivo', monto: 7, referencia: null },
        { metodo_pago: 'qr', monto: 13, referencia: 'QR-002' }
    ]);

    assert.equal(await stockInsumo(base), 10);
    assert.equal(await stockInsumo(alternativo), 9);
    assert.equal(await stockInsumo(insumoDirecto), 1);
    assert.equal(await cupoCombo(combo.id), 2);
    await assert.rejects(venta([{ productoId: directo, cantidad: 2 }], 'qr'), /stock insuficiente/i);
    assert.equal((await ventas.obtenerMovimientosCaja(caja)).length, 3);

    await inventario.registrarCompraInsumo(base, 10, 40);
    await inventario.registrarCompraInsumo(alternativo, 1, 9);
    await inventario.registrarCompraInsumo(insumoDirecto, 2, 20, 'Reposición', null, {}, '2090-08-01');
    assert.equal(await campo('SELECT costo FROM productos WHERE id = $1', [combo.id]), 14);
    await runQuery('UPDATE configuracion_negocio SET iva_porcentaje = 10, it_porcentaje = 2 WHERE id = 1');
    const ticket = await getQuery(`
        SELECT regimen_tributario, iva_porcentaje, it_porcentaje, iva_monto, it_monto
        FROM movimientos WHERE id = $1
    `, [efectivo.movimientoId]);
    assert.deepEqual(ticket, {
        regimen_tributario: 'regimen_general', iva_porcentaje: 13, it_porcentaje: 3, iva_monto: 1.56, it_monto: 0.36
    });
    assert.deepEqual(await allQuery(`
        SELECT precio_unitario, costo_unitario FROM detalle_movimientos WHERE movimiento_id IN ($1, $2, $3) ORDER BY id
    `, [efectivo.movimientoId, qr.movimientoId, mixta.movimientoId]), [
        { precio_unitario: 12, costo_unitario: 3 },
        { precio_unitario: 8, costo_unitario: 4 },
        { precio_unitario: 22, costo_unitario: 8 }
    ]);
    assert.equal(await campo('SELECT costo_adicional FROM detalle_movimientos_modificadores'), -1);
    assert.deepEqual(await allQuery('SELECT costo_unitario_congelado FROM detalle_movimientos_combos ORDER BY id'), [
        { costo_unitario_congelado: 4 }, { costo_unitario_congelado: 4 }
    ]);

    await ventas.anularMovimientoConPermiso(admin, mixta.movimientoId, 'Devolución del paquete');
    assert.equal(await stockInsumo(base), 22);
    assert.equal(await stockInsumo(insumoDirecto), 4);
    assert.equal(await cupoCombo(combo.id), 3);
    await assert.rejects(ventas.anularMovimientoConPermiso(admin, mixta.movimientoId, 'Reintento de devolución'), /ya fue anulado/);

    // Ambas líneas pasan la primera validación por separado. La segunda agota el cupo
    // durante la escritura y debe revertir el ticket, los pagos y el primer descuento.
    const grupoPaquete = await catalogo.crearGrupoModificadores({
        nombre: 'Presentación', opciones: [{ nombre: 'Separar artículos' }]
    }, admin);
    await catalogo.asignarModificadoresAProducto(combo.id, [grupoPaquete], admin);
    const presentacion = (await catalogo.obtenerGruposModificadores()).find((fila) => fila.id === grupoPaquete).opciones[0];
    await assert.rejects(venta([
        { productoId: combo.id, cantidad: 2 },
        { productoId: combo.id, cantidad: 2, modificadores: [presentacion.id] }
    ], 'qr'), /Error de concurrencia: Límite de venta/);
    assert.equal((await ventas.obtenerMovimientosCaja(caja)).length, 3);
    assert.equal(Number(await campo('SELECT COUNT(*) FROM movimientos_pagos')), 4);
    assert.equal(Number(await campo('SELECT COUNT(*) FROM detalle_movimientos')), 3);
    assert.equal(await cupoCombo(combo.id), 3);
    assert.equal(await stockInsumo(insumoDirecto), 4);
    assert.equal(await stockInsumo(base), 22);

    const unitaria = await venta([{ productoId: sinVencimiento, cantidad: 1 }], 'efectivo');
    assert.equal(await stockInsumo(insumoSinVencimiento), 0);
    await ventas.anularMovimientoConPermiso(admin, unitaria.movimientoId, 'Devolución unitaria');
    assert.equal(await stockInsumo(insumoSinVencimiento), 1);
    await ventas.registrarIngresoEfectivo(caja, 5, 'Cambio', operador);
    await ventas.registrarEgreso(caja, 3, 'Gasto operativo', 'efectivo', operador);

    const abierta = await cajas.obtenerCajaAbierta(operador);
    assert.equal(abierta.id, caja);
    assert.equal(abierta.efectivo_esperado, null);
    assert.equal(abierta.efectivo_real, null);
    assert.equal(abierta.qr_esperado, 0);
    assert.equal(abierta.qr_real, null);
    assert.match(abierta.fecha_apertura, formatoFecha);
    assert.equal((await cajas.obtenerCajasAbiertas()).length, 1);
    assert.equal((await cajas.obtenerResumenCaja(caja)).total_ventas, 20);
    const cierre = await cajas.cerrarCaja(caja, 63, operador, 8, 'Faltante de Bs 1 en efectivo');
    assert.deepEqual([cierre.efectivoEsperado, cierre.diferenciaEfectivo, cierre.qrEsperado, cierre.diferenciaQr], [64, -1, 8, 0]);
    const [cerrada] = await cajas.obtenerHistorialCajas(estacion);
    assert.equal(cerrada.estado, 'cerrada');
    assert.match(cerrada.fecha_cierre, formatoFecha);
    await assert.rejects(venta([{ productoId: directo, cantidad: 1 }], 'qr'), /no está abierta/);
    const anulada = (await ventas.obtenerMovimientosCaja(caja)).find((mov) => mov.id === mixta.movimientoId);
    assert.equal(anulada.estado, 'anulado');
    assert.match(anulada.fecha_anulacion, formatoFecha);
    assert.equal(await ventas.obtenerSiguienteNumeroFactura(), null);

    await assert.rejects(inventario.registrarMermaInsumo(base, 23, 'Control de merma', admin), /stock insuficiente/i);
    await assert.rejects(inventario.registrarMermaInsumo(insumoDirecto, 5, 'Control de merma', admin), /stock insuficiente/i);
    await inventario.registrarMermaInsumo(base, 0.25, 'Ajuste físico de insumo', admin);
    await inventario.registrarMermaInsumo(insumoDirecto, 0.5, 'Ajuste físico de artículo', admin);
    assert.equal(await stockInsumo(base), 21.75);
    assert.equal(await stockInsumo(insumoDirecto), 3.5);

    const dia = abierta.fecha_apertura.slice(0, 10);
    const kardex = await inventario.obtenerKardexDetallado({ productoId: directo, insumoId: base, desde: dia, hasta: dia });
    assert.ok(kardex.kardexInsumos.some((fila) => fila.tipo === 'reingreso_anulacion'));
    assert.ok(kardex.kardexInsumos.some((fila) => fila.tipo === 'merma'));
    assert.ok(kardex.kardexInsumos.every((fila) => formatoFecha.test(fila.fecha_hora)));
    assert.ok((await inventario.obtenerPrediccionComprasInsumos()).length > 0);
    assert.equal((await inventario.verificarIntegridadKardexInsumos()).integridadOk, true);
}

async function comprobarArqueoCentavos(tenantId) {
    const admin = await crearUsuario('Responsable de arqueo', 'admin', tenantId);
    const operador = await crearUsuario('Cajero de arqueo', 'user', tenantId);
    const estacion = await cajas.crearCajaFisica('Terminal de arqueo', admin);
    await assert.rejects(cajas.abrirCaja(operador, '100.001', estacion), /centavo/);
    const cajaId = await cajas.abrirCaja(operador, '100.00', estacion);

    for (const importe of [0, '0.004', '1.00000000000000001']) {
        await assert.rejects(ventas.registrarIngresoEfectivo(cajaId, importe, 'Cambio', operador), /mayor|centavo/);
        await assert.rejects(ventas.registrarEgreso(cajaId, importe, 'Gasto', 'efectivo', operador), /mayor|centavo/);
    }
    await assert.rejects(ventas.registrarIngresoEfectivo(cajaId, 1, ' ', operador), /motivo/);
    await assert.rejects(ventas.registrarEgreso(cajaId, 1, ' ', 'efectivo', operador), /motivo/);
    await assert.rejects(ventas.registrarEgreso(cajaId, 0.50, 'Banco', 'qr', operador), /Permiso denegado/);

    const insumo = await inventario.crearInsumo('Artículo para arqueo', 'unidades', 3, 1);
    const producto = await catalogo.crearProductoConInsumos({
        nombre: 'Venta para arqueo', precio: 35.90, tipoComposicion: 'unitario', insumoUnitarioId: insumo
    });
    const venta = { cajaId, usuarioId: operador, items: [{ productoId: producto.id, cantidad: 1 }] };
    const mixta = await ventas.registrarVentaCompleta({
        ...venta, metodoPago: 'mixto', descuentoTotal: 2.50, montoEfectivo: 13.40, montoQr: 20, montoRecibido: 20
    });
    assert.equal(mixta.cambio, 6.60);
    await ventas.registrarIngresoEfectivo(cajaId, '10.00', 'Cambio', operador);
    await ventas.registrarEgreso(cajaId, '3.25', 'Gasto de caja', 'efectivo', operador);
    await ventas.registrarEgreso(cajaId, '0.50', 'Gasto bancario', 'qr', admin);
    await comprobarPausaPedidosYa(venta);
    const anulada = await ventas.registrarVentaCompleta({ ...venta, metodoPago: 'qr' });
    await ventas.anularMovimientoConPermiso(admin, anulada.movimientoId, 'Devolución antes del cierre');

    const verificarCierre = async (cierre, efectivo, diferencia, qr, diferenciaQr) => {
        const esperado = {
            efectivo_esperado: 120.15, efectivo_real: efectivo, diferencia_efectivo: diferencia,
            qr_esperado: 19.50, qr_real: qr, diferencia_qr: diferenciaQr
        };
        const guardado = await getQuery(`
            SELECT efectivo_esperado, efectivo_real, diferencia_efectivo, qr_esperado, qr_real, diferencia_qr
            FROM cajas WHERE id = $1 AND estado = 'cerrada'
        `, [cajaId]);
        assert.deepEqual(guardado, esperado);
        assert.deepEqual({
            efectivo_esperado: cierre.efectivoEsperado, efectivo_real: cierre.efectivoReal,
            diferencia_efectivo: cierre.diferenciaEfectivo, qr_esperado: cierre.qrEsperado,
            qr_real: cierre.qrReal, diferencia_qr: cierre.diferenciaQr
        }, guardado);
        assert.equal(cierre.ventasTotalesTurno, 69.30);
        assert.equal(cierre.ventas_apps_total, 35.90);

        const resumen = await cajas.obtenerResumenCaja(cajaId);
        assert.partialDeepStrictEqual(resumen, {
            ...guardado, fondo_inicial: 100, ventas_efectivo: 13.40, ventas_qr: 20,
            ingresos_efectivo: 23.40, reposiciones_efectivo: 10, egresos_efectivo: 3.25, egresos_qr: 0.50,
            ventas_locales: 33.40, ventas_pedidos_ya: 35.90, ventas_yango: 0, ventas_apps_total: 35.90,
            total_ventas: 69.30, total_descuentos: 2.50, total_egresos: 3.75, cantidad_ventas: 2, cantidad_egresos: 2
        });
        const { metricas } = await cajas.obtenerDatosCierreParaNotificacion(cajaId);
        assert.partialDeepStrictEqual(metricas, {
            efectivoEsperado: 120.15, efectivoReal: efectivo, diferenciaEfectivo: diferencia,
            qrEsperado: 19.50, qrReal: qr, diferenciaQr, totalInyeccionSencillo: 10,
            totalVentas: 69.30, ventas_apps_total: 35.90, cantidadVentasMixtas: 1
        });
    };

    await assert.rejects(cajas.cerrarCaja(cajaId, '120.151', operador), /centavo/);
    await assert.rejects(cajas.cerrarCaja(cajaId, 120.15, operador, '19.50000000000000001'), /centavo/);
    await assert.rejects(cajas.cerrarCaja(cajaId, 120.14, operador), /motivo/);
    const notificar = { notificarCierre: true };
    const leerTurno = () => campo('SELECT to_jsonb(c) FROM cajas c WHERE c.id = $1', [cajaId]);
    const leerEventos = () => allQuery(`
        SELECT evento, actor_id, motivo, antes, despues FROM eventos_auditoria
        WHERE entidad = 'cajas' AND entidad_id = $1 ORDER BY id
    `, [cajaId]);
    const leerCorreos = () => allQuery(`
        SELECT caja_id, veces_reabierta, message_id, datos FROM correos_cierre
        ORDER BY caja_id, veces_reabierta
    `);

    const antesPrimerCierre = await leerTurno();
    const primero = await cajas.cerrarCaja(cajaId, '120.14', operador, '', 'Falta un centavo', notificar);
    await verificarCierre(primero, 120.14, -0.01, null, null);
    const primerArqueo = await leerTurno();
    const eventosIniciales = await leerEventos();
    const correosIniciales = await leerCorreos();
    assert.partialDeepStrictEqual(primerArqueo, { estado: 'cerrada', veces_reabierta: 0, historial_reaperturas: '' });
    assert.deepEqual(eventosIniciales, [{
        evento: 'cierre', actor_id: operador, motivo: 'Falta un centavo', antes: antesPrimerCierre, despues: primerArqueo
    }]);
    assert.equal(correosIniciales.length, 1);
    assert.partialDeepStrictEqual(correosIniciales[0], { caja_id: cajaId, veces_reabierta: 0 });

    const verificarRechazo = async (intento, error) => {
        await assert.rejects(intento, error);
        assert.deepEqual(await leerTurno(), primerArqueo);
        assert.deepEqual(await leerEventos(), eventosIniciales);
        assert.deepEqual(await leerCorreos(), correosIniciales);
    };
    await verificarRechazo(() => cajas.reabrirCajaConPermiso(operador, cajaId, 'Revisar QR'), /Permiso denegado/);
    await verificarRechazo(() => cajas.reabrirCajaConPermiso(admin, cajaId, ' '), /motivo/);

    const suplente = await crearUsuario('Cajero suplente de arqueo', 'user', tenantId);
    const turnoSuplente = await cajas.abrirCaja(suplente, 0, estacion);
    await verificarRechazo(() => cajas.reabrirCajaConPermiso(admin, cajaId, 'Estación ocupada'),
        new RegExp(`la estación .*Turno #${turnoSuplente} abierto`));
    assert.equal((await cajas.obtenerCajaAbierta(suplente)).id, turnoSuplente);
    await cajas.cerrarCaja(turnoSuplente, 0, suplente);

    const barra = await cajas.crearCajaFisica('Caja 2 - Barra', admin);
    const turnoBarra = await cajas.abrirCaja(operador, 0, barra);
    await verificarRechazo(() => cajas.reabrirCajaConPermiso(admin, cajaId, 'Titular ocupado'),
        new RegExp(`su operador titular ya tiene abierto el Turno #${turnoBarra} en "Caja 2 - Barra"`));
    assert.equal((await cajas.obtenerCajaAbierta(operador)).id, turnoBarra);
    await cajas.cerrarCaja(turnoBarra, 0, operador);

    await cajas.reabrirCajaConPermiso(admin, cajaId, 'Revisar QR');
    const reabierta = await cajas.obtenerCajaAbierta(operador);
    assert.equal(reabierta.id, cajaId);
    assert.equal(reabierta.veces_reabierta, 1);
    const primeraNota = 'Reapertura #1 por Responsable de arqueo (Revisar QR) — Arqueo previo: Esperado Bs 120.15, Real Bs 120.14, Dif: Bs -0.01';
    assert.equal(reabierta.historial_reaperturas, primeraNota);
    assert.equal(reabierta.efectivo_esperado, null);
    const trasReapertura = await leerTurno();
    assert.partialDeepStrictEqual(trasReapertura, {
        estado: 'abierta', fecha_cierre: null, efectivo_esperado: null, efectivo_real: null,
        diferencia_efectivo: null, qr_esperado: 0, qr_real: null, diferencia_qr: null
    });
    const eventosReapertura = await leerEventos();
    assert.deepEqual(eventosReapertura, [...eventosIniciales, {
        evento: 'reapertura', actor_id: admin, motivo: 'Revisar QR', antes: primerArqueo, despues: trasReapertura
    }]);
    assert.deepEqual(await leerCorreos(), correosIniciales);

    await assert.rejects(cajas.cerrarCaja(cajaId, 120.15, operador, 0), /motivo/);
    const segundo = await cajas.cerrarCaja(cajaId, '120.15', operador, '0', 'QR declarado en cero', notificar);
    await verificarCierre(segundo, 120.15, 0, 0, -19.50);
    const segundoArqueo = await leerTurno();
    const eventosSegundoCierre = await leerEventos();
    assert.partialDeepStrictEqual(segundoArqueo, { veces_reabierta: 1, historial_reaperturas: primeraNota });
    assert.deepEqual(eventosSegundoCierre, [...eventosReapertura, {
        evento: 'cierre', actor_id: operador, motivo: 'QR declarado en cero', antes: trasReapertura, despues: segundoArqueo
    }]);
    const correosSegundoCierre = await leerCorreos();
    assert.equal(correosSegundoCierre.length, 2);
    assert.deepEqual(correosSegundoCierre[0], correosIniciales[0]);
    assert.partialDeepStrictEqual(correosSegundoCierre[1], { caja_id: cajaId, veces_reabierta: 1 });
    assert.notEqual(correosSegundoCierre[1].message_id, correosIniciales[0].message_id);
    assert.partialDeepStrictEqual(correosSegundoCierre[0].datos.cierre.metricas, {
        efectivoEsperado: 120.15, efectivoReal: 120.14, diferenciaEfectivo: -0.01,
        qrEsperado: 19.50, qrReal: null, diferenciaQr: null
    });
    assert.partialDeepStrictEqual(correosSegundoCierre[1].datos.cierre.metricas, {
        efectivoEsperado: 120.15, efectivoReal: 120.15, diferenciaEfectivo: 0,
        qrEsperado: 19.50, qrReal: 0, diferenciaQr: -19.50
    });

    await cajas.reabrirCajaConPermiso(admin, cajaId, 'Contrastar extracto');
    const segundaNota = 'Reapertura #2 por Responsable de arqueo (Contrastar extracto) — Arqueo previo: Esperado Bs 120.15, Real Bs 120.15, Dif: Bs 0.00';
    const trasSegundaReapertura = await leerTurno();
    assert.partialDeepStrictEqual(trasSegundaReapertura, {
        estado: 'abierta', veces_reabierta: 2, historial_reaperturas: `${primeraNota} | ${segundaNota}`
    });
    const eventosSegundaReapertura = await leerEventos();
    assert.deepEqual(eventosSegundaReapertura, [...eventosSegundoCierre, {
        evento: 'reapertura', actor_id: admin, motivo: 'Contrastar extracto', antes: segundoArqueo, despues: trasSegundaReapertura
    }]);
    assert.deepEqual(await leerCorreos(), correosSegundoCierre);
    const tercero = await cajas.cerrarCaja(cajaId, 120.15, operador, '19.51', 'Sobra un centavo en QR');
    await verificarCierre(tercero, 120.15, 0, 19.51, 0.01);
    assert.deepEqual(await leerEventos(), [...eventosSegundaReapertura, {
        evento: 'cierre', actor_id: operador, motivo: 'Sobra un centavo en QR', antes: trasSegundaReapertura, despues: await leerTurno()
    }]);
    assert.deepEqual(await getQuery(`
        SELECT COUNT(DISTINCT m.id)::int AS movimientos, COUNT(p.movimiento_id)::int AS pagos
        FROM movimientos m LEFT JOIN movimientos_pagos p ON p.movimiento_id = m.id WHERE m.caja_id = $1
    `, [cajaId]), { movimientos: 6, pagos: 7 });
}

async function comprobarConcurrencia(tenantId) {
    const admin = await crearUsuario('Supervisor', 'admin', tenantId);
    const operadorA = await crearUsuario('Operador A', 'user', tenantId);
    const operadorB = await crearUsuario('Operador B', 'user', tenantId);
    const estacionA = await cajas.crearCajaFisica('Terminal A', admin);
    const estacionB = await cajas.crearCajaFisica('Terminal B', admin);
    const aperturas = await Promise.allSettled([
        cajas.abrirCaja(operadorA, 0, estacionA),
        cajas.abrirCaja(operadorA, 0, estacionA)
    ]);
    const abiertas = aperturas.filter((r) => r.status === 'fulfilled');
    assert.equal(abiertas.length, 1);
    assert.match(aperturas.find((r) => r.status === 'rejected').reason.message, /turno abierto/i);
    const cajaA = abiertas[0].value;
    const cajaB = await cajas.abrirCaja(operadorB, 0, estacionB);
    const insumoProducto = await inventario.crearInsumo('Última unidad física', 'unidades', 1, 3);
    const producto = (await catalogo.crearProductoConInsumos({ nombre: 'Última unidad', precio: 8, tipoComposicion: 'unitario', insumoUnitarioId: insumoProducto })).id;
    const item = [{ productoId: producto, cantidad: 1 }];
    const intentos = await Promise.allSettled([
        ventas.registrarVentaCompleta(cajaA, item, 'efectivo', 8, 'Venta A', operadorA),
        ventas.registrarVentaCompleta(cajaB, item, 'efectivo', 8, 'Venta B', operadorB)
    ]);
    assert.equal(intentos.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(intentos.find((r) => r.status === 'rejected').reason.message, /stock insuficiente/i);
    assert.equal(await stockInsumo(insumoProducto), 0);
    assert.equal(Number(await campo('SELECT COUNT(*) FROM movimientos WHERE caja_id IN ($1, $2)', [cajaA, cajaB])), 1);
    const movimiento = intentos.find((r) => r.status === 'fulfilled').value.movimientoId;
    const anulaciones = await Promise.allSettled([
        ventas.anularMovimientoConPermiso(admin, movimiento, 'Devolución concurrente'),
        ventas.anularMovimientoConPermiso(admin, movimiento, 'Devolución concurrente')
    ]);
    assert.equal(anulaciones.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(anulaciones.find((r) => r.status === 'rejected').reason.message, /ya fue anulado/);
    assert.equal(await stockInsumo(insumoProducto), 1);

    const [ventaFinal, cierre] = await Promise.allSettled([
        ventas.registrarVentaCompleta(cajaA, item, 'efectivo', 8, 'Última venta', operadorA),
        cajas.cerrarCaja(cajaA, 0, operadorA, 0, 'Conciliación de prueba')
    ]);
    assert.equal(cierre.status, 'fulfilled', cierre.reason?.message);
    assert.equal(cierre.value.efectivoEsperado, ventaFinal.status === 'fulfilled' ? 8 : 0);
    if (ventaFinal.status === 'rejected') assert.match(ventaFinal.reason.message, /no está abierta/);
    await cajas.cerrarCaja(cajaB, 0, operadorB, 0, 'Conciliación de prueba');

    const mismoOperador = await Promise.allSettled([
        cajas.abrirCaja(operadorA, 0, estacionA),
        cajas.abrirCaja(operadorA, 0, estacionB)
    ]);
    const turnosDelOperador = mismoOperador.filter(({ status }) => status === 'fulfilled');
    assert.equal(turnosDelOperador.length, 1);
    const [{ value: turnoGanador }] = turnosDelOperador;
    assert.match(mismoOperador.find(({ status }) => status === 'rejected').reason.message,
        new RegExp(`ya tiene activo el Turno #${turnoGanador} en`));
    assert.deepEqual((await cajas.obtenerCajasAbiertas()).filter(({ usuario_id }) => usuario_id === operadorA).map(({ id }) => id), [turnoGanador]);
    await cajas.cerrarCaja(turnoGanador, 0, operadorA);
}

test('PostgreSQL completa el turno y protege la operación concurrente', { timeout: 60_000 }, () =>
    conBasesPostgres(['operativa'], async ({ operativa }) => {
        await ejecutarMigracionesEnPool(operativa);
        const contexto = contextoOperativo(operativa);
        await ejecutarConContextoTenant(contexto, async () => {
            await comprobarOperacion(contexto.tenantId);
            await comprobarConcurrencia(contexto.tenantId);
            await comprobarArqueoCentavos(contexto.tenantId);
        });
    })
);

test('PostgreSQL liquida líneas fraccionarias y valida el cobro exacto', { timeout: 60_000 }, () =>
    conBasesPostgres(['centavos'], async ({ centavos }) => {
        await ejecutarMigracionesEnPool(centavos);
        const contexto = contextoOperativo(centavos);
        await ejecutarConContextoTenant(contexto, async () => {
            const admin = await crearUsuario('Responsable de cobro', 'admin', contexto.tenantId);
            const operador = await crearUsuario('Cajero de cobro', 'user', contexto.tenantId);
            const estacion = await cajas.crearCajaFisica('Terminal de cobro', admin);
            const cajaId = await cajas.abrirCaja(operador, 0, estacion);
            const producto = await catalogo.crearProductoConInsumos({
                nombre: 'Porción', precio: 35.87, tipoComposicion: 'libre'
            });
            const grupo = await catalogo.crearGrupoModificadores({
                nombre: 'Recargo', opciones: [{ nombre: 'Especial', precioAdicional: 0.04 }]
            }, admin);
            await catalogo.asignarModificadoresAProducto(producto.id, [grupo], admin);
            const opcion = await getQuery('SELECT id FROM modificadores_opciones WHERE grupo_id = $1', [grupo]);
            const venta = {
                cajaId, usuarioId: operador, metodoPago: 'mixto',
                items: [
                    { productoId: producto.id, cantidad: '0.5' },
                    { productoId: producto.id, cantidad: '0.5', modificadores: [opcion.id] }
                ],
                descuentoTotal: '2.50', montoEfectivo: '13.40', montoQr: '20.00',
                montoRecibido: '20.00', cambioEntregado: '6.60'
            };
            const registrada = await ventas.registrarVentaCompleta(venta);
            assert.partialDeepStrictEqual(registrada, {
                subtotalBruto: 35.90, descuentoTotal: 2.50, montoTotal: 33.40,
                montoEfectivo: 13.40, montoQr: 20, recibido: 20, cambio: 6.60
            });
            assert.deepEqual(await allQuery(
                'SELECT cantidad, subtotal FROM detalle_movimientos WHERE movimiento_id = $1 ORDER BY id',
                [registrada.movimientoId]
            ), [{ cantidad: 0.5, subtotal: 17.94 }, { cantidad: 0.5, subtotal: 17.96 }]);
            assert.deepEqual(await allQuery(
                'SELECT metodo_pago, monto FROM movimientos_pagos WHERE movimiento_id = $1 ORDER BY id',
                [registrada.movimientoId]
            ), [{ metodo_pago: 'efectivo', monto: 13.40 }, { metodo_pago: 'qr', monto: 20 }]);

            for (const montoQr of ['19.99', '20.01']) {
                await assert.rejects(ventas.registrarVentaCompleta({ ...venta, montoQr }), /suma.+exactamente/i);
            }
            await assert.rejects(ventas.registrarVentaCompleta({
                ...venta, montoEfectivo: '0.00', montoQr: '33.40'
            }), /porci[oó]n.+positiv/i);
            await assert.rejects(ventas.registrarVentaCompleta({ ...venta, cambioEntregado: '6.59' }), /vuelto/i);
            await assert.rejects(ventas.registrarVentaCompleta({
                ...venta, montoRecibido: '20.00000000000000001'
            }), /centavo/i);
            const estadoAntesDelTope = await consultarEstadoComercial(allQuery);
            await assert.rejects(ventas.registrarVentaCompleta({
                ...venta, descuentoTotal: '5.40'
            }), /15%/i);
            assert.deepEqual(await consultarEstadoComercial(allQuery), estadoAntesDelTope);
            const alLimite = await ventas.registrarVentaCompleta({
                ...venta, metodoPago: 'qr', descuentoTotal: '5.39',
                montoEfectivo: null, montoQr: '30.51'
            });
            assert.equal(alLimite.montoTotal, 30.51);
            const estadoAntesDelNetoCero = await consultarEstadoComercial(allQuery);
            await assert.rejects(ventas.registrarVentaCompleta({
                ...venta, usuarioId: admin, descuentoTotal: '35.90'
            }), /mayor a (Bs )?0/i);
            assert.deepEqual(await consultarEstadoComercial(allQuery), estadoAntesDelNetoCero);
            await assert.rejects(ventas.registrarVentaCompleta({
                ...venta, metodoPago: 'qr', montoEfectivo: 0, montoQr: '33.39'
            }), /importe/i);
            assert.equal(await campo('SELECT COUNT(*)::int FROM movimientos WHERE caja_id = $1', [cajaId]), 2);
        });
    })
);

test('VENTA-004 y VENTA-007 · descuentos por rol y anulaciones denegadas conservan la operación', { timeout: 60_000 }, () =>
    conBasesPostgres(['permisos'], async ({ permisos }) => {
        await ejecutarMigracionesEnPool(permisos);
        const contexto = contextoOperativo(permisos);
        await ejecutarConContextoTenant(contexto, async () => {
            const cajero = await crearUsuario('Cajero de prueba', 'user', contexto.tenantId);
            const admin = await crearUsuario('Administrador de prueba', 'admin', contexto.tenantId);
            const propietario = await crearUsuario('Titular de prueba', 'propietario', contexto.tenantId);
            const tecnico = await crearUsuario('Técnico de prueba', 'developer', contexto.tenantId);
            const inactivo = await crearUsuario('Cajero dado de baja', 'user', contexto.tenantId);
            await runQuery('UPDATE usuarios SET activo = 0 WHERE id = $1', [inactivo]);

            const estacion = await cajas.crearCajaFisica('Terminal de permisos', admin);
            const cajaId = await cajas.abrirCaja(cajero, 0, estacion);
            const insumo = await inventario.crearInsumo('Insumo para descuentos', 'unidades', 10, 2);
            const producto = await catalogo.crearProductoConInsumos({
                nombre: 'Artículo de Bs 10', precio: 10, tipoComposicion: 'receta',
                insumosReceta: [{ insumoId: insumo, cantidad: 1 }]
            });
            const cobrar = (usuarioId, descuentoTotal) => ventas.registrarVentaCompleta({
                cajaId, usuarioId, descuentoTotal, metodoPago: 'efectivo',
                items: [{ productoId: producto.id, cantidad: 1 }],
                motivoDescuento: 'Promoción de prueba'
            });
            async function comprobarCobro(usuarioId, descuento, neto) {
                const venta = await cobrar(usuarioId, descuento);
                assert.partialDeepStrictEqual(venta, { subtotalBruto: 10, descuentoTotal: descuento, montoTotal: neto });
                assert.deepEqual(await allQuery(`
                    SELECT m.usuario_id, m.monto, p.metodo_pago, p.monto AS pago
                    FROM movimientos m JOIN movimientos_pagos p ON p.movimiento_id = m.id
                    WHERE m.id = $1
                `, [venta.movimientoId]), [{ usuario_id: usuarioId, monto: neto, metodo_pago: 'efectivo', pago: neto }]);
                return venta.movimientoId;
            }
            async function comprobarDenegacion(operacion, motivo) {
                const antes = await consultarEstadoComercial(allQuery);
                await assert.rejects(operacion, motivo);
                assert.deepEqual(await consultarEstadoComercial(allQuery), antes);
            }

            const movimiento = await comprobarCobro(cajero, 1.50, 8.50);
            await comprobarDenegacion(() => cobrar(cajero, 1.51), /15%.*1\.50/);
            await comprobarDenegacion(() => cobrar(inactivo, 1.50), /inactivo/);
            for (const autorizado of [admin, propietario, tecnico]) {
                await comprobarCobro(autorizado, 1.50, 8.50);
                await comprobarCobro(autorizado, 1.51, 8.49);
            }
            await comprobarCobro(admin, 9.99, 0.01);
            await comprobarDenegacion(() => cobrar(admin, 10.01), /no puede superar el subtotal/);
            await comprobarDenegacion(() => cobrar(admin, 10), /total debe ser mayor a Bs 0\.00/);
            assert.equal(await stockInsumo(insumo), 2);

            const anular = (usuarioId, motivo) => ventas.anularMovimientoConPermiso(usuarioId, movimiento, motivo);
            await comprobarDenegacion(() => anular(cajero, 'Duplicado'), /solo el administrador/);
            await comprobarDenegacion(() => anular(inactivo, 'Duplicado'), /solo el administrador/);
            await comprobarDenegacion(() => anular(admin, ' ab '), /motivo descriptivo/);
            await cajas.cerrarCaja(cajaId, 59.48, cajero);
            await comprobarDenegacion(() => anular(admin, 'Duplicado'), /caja cerrada/);
        });
    })
);

async function comprobarPausaPedidosYa(venta) {
    const antes = await consultarEstadoComercial(allQuery);
    for (const datos of [
        { metodoPago: 'pedidos_ya' },
        { metodoPago: 'pedidos_ya', canalVenta: 'local' },
        { metodoPago: 'qr', canalVenta: 'pedidos_ya' },
        { metodoPago: 'efectivo', canal_venta: 'pedidos_ya', origen_offline: true,
            claveVenta: randomUUID(), created_at: new Date().toISOString() }
    ]) {
        await assert.rejects(ventas.registrarVentaCompleta({ ...venta, ...datos }),
            { status: 422, message: /PedidosYa.*desactivadas/ });
    }
    assert.deepEqual(await consultarEstadoComercial(allQuery), antes);

    // Simular un ticket previo a la pausa sin modificar movimientos ya confirmados.
    const claveVenta = randomUUID();
    const { lastID } = await runQuery(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, monto, metodo_pago, canal_venta, clave_venta)
        VALUES ($1, $2, 'ingreso', 35.90, 35.90, 'qr', 'pedidos_ya', $3) RETURNING id
    `, [venta.cajaId, venta.usuarioId, claveVenta]);
    await runQuery("INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES ($1, 'pedidos_ya', 35.90)", [lastID]);
    await runQuery(`INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
        VALUES ($1, $2, 1, 35.90, 1, 35.90)`, [lastID, venta.items[0].productoId]);
    const conHistorica = await consultarEstadoComercial(allQuery);
    const repetida = await ventas.registrarVentaCompleta({ ...venta, metodoPago: 'pedidos_ya', claveVenta });
    assert.equal(repetida.repetida, true);
    assert.equal(repetida.movimientoId, lastID);
    assert.deepEqual(await consultarEstadoComercial(allQuery), conHistorica);
}
