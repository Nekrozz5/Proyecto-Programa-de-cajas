
/**
 * server/repositories/ventas.repo.js
 * Repositorio para la gestión de ventas, cobros mixtos (efectivo + QR),
 * egresos operativos, ingresos/aportes de sencillo, anulaciones y movimientos de turno.
 * Asegura atomicidad transaccional, inmutabilidad fiscal y control estricto de caja.
 */

const {
    runQuery,
    getQuery,
    allQuery,
    enTransaccion,
    redondear2
} = require('./db');
const {
    bolivianosACentavos, centavosABolivianos, sumarCentavos, restarCentavos, proporcionRedondeadaCentavos
} = require('../../lib/dinero');
const { randomUUID, createHash } = require('node:crypto');
const { normalizarPropina, errorPropina } = require('../domain/propinas');
const { verificarAnulacionPropina } = require('./propinas.repo');
const { sincronizarAvisoStock } = require('./avisos.repo');
const { sedeOperacion, exigirTurno, exigirSedeUnica, denegar } = require('./sucursales.repo');
const { obtenerUsuarioPorId, esRolAdministrativo } = require('./auth.repo');
const { emitirDescuento, prepararConsumoDescuento, verificarReintento } = require('./supervisor.repo');
const {
    solicitudDescuento, validarDescuentoExcepcional, validarAutorizacionId, errorSupervisor
} = require('../domain/supervisor');
const { validarFormatoFechaYYYYMMDD } = require('../domain/fechas');
const { agruparItemsVenta, validarVigenciaCombo, planificarLineaConsumo, finalizarConsumos, consumoPorDetalle } = require('../domain/consumo');
const { valorarCantidad } = require('../domain/costos');
const {
    validarRegimenYPermisosVenta,
    validarRegimenYPermisosEgreso,
    calcularSnapshotFiscalVenta,
    calcularSnapshotFiscalEgreso
} = require('../domain/fiscal');

const redondearStock = (expresion) => `ROUND(CAST(${expresion} AS numeric), 4)::double precision`;
const fechaLocal = (columna) => `TO_CHAR(${columna} AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD HH24:MI:SS')`;

// La configuración inicial se crea desde su repositorio. El POS puede usar los
// valores por defecto sin abrir otra transacción mientras tiene bloqueado el turno.
const obtenerConfiguracionParaMovimiento = () => getQuery('SELECT * FROM configuracion_negocio WHERE id = 1');

async function validarDisponibilidadVenta(consumoAcumuladoInsumos, itemsProcesados, origenOffline = false, division = false) {
    await sedeOperacion();
    // Validar stock total requerido antes de descontar nada
    if (!origenOffline) {
        for (const iId in consumoAcumuladoInsumos) {
            const req = consumoAcumuladoInsumos[iId];
            const insActual = await getQuery(`SELECT stock_actual, nombre, unidad_medida FROM insumos WHERE id = $1`, [req.insumoId]);
            if (!insActual || Number(insActual.stock_actual) < req.cantidadTotalRequerida) {
                const disponible = insActual ? insActual.stock_actual : 0;
                const unidad = insActual ? insActual.unidad_medida : req.unidad;
                throw new Error(
                    `Stock insuficiente de insumo "${req.nombre}": se requieren ${req.cantidadTotalRequerida} ${unidad} pero solo hay ${disponible} ${unidad} en inventario.`
                );
            }
        }
    }

    // Validar límite restante de combos si corresponde
    for (const it of itemsProcesados) {
        if (it.tipoInventario === 'combo' && it.limiteMaximoActivo) {
            const pCombo = await getQuery(`SELECT limite_unidades_restante, nombre FROM productos WHERE id = $1`, [it.productoId]);
            const disponible = Math.max(0, pCombo?.limite_unidades_restante ?? 0);
            const restante = division ? disponible : Math.floor(disponible);
            if (restante < it.cantidad) {
                throw new Error(`Límite de venta alcanzado para la promoción "${pCombo.nombre}". Quedan solo ${restante} combos disponibles.`);
            }
        }
    }
}

function importeOpcionalCentavos(valor, campo) {
    if (valor == null || valor === '') return null;
    try {
        return bolivianosACentavos(valor);
    } catch (error) {
        throw new Error(`${campo}: ${error.message}`, { cause: error });
    }
}

function calcularCobroVenta({ brutoCentavos, opcionesExtra, operador, metodoPago, montoRecibido, cambioEntregado, canalVenta, supervisada = false, propina }) {
    // La pausa solo afecta cobros nuevos. Los reintentos confirmados se recuperan antes.
    if (metodoPago === 'pedidos_ya' || canalVenta === 'pedidos_ya') {
        throw Object.assign(new Error('Las ventas de PedidosYa están desactivadas temporalmente.'), { status: 422 });
    }
    const descuento = importeOpcionalCentavos(opcionesExtra?.descuentoTotal ?? opcionesExtra?.descuento, 'Descuento') ?? 0;
    const descuentoTotal = centavosABolivianos(descuento);
    const subtotalBruto = centavosABolivianos(brutoCentavos);
    if (descuento > brutoCentavos) {
        throw new Error(`El descuento (Bs ${descuentoTotal}) no puede superar el subtotal de la venta (Bs ${subtotalBruto}).`);
    }
    if (!supervisada && !esRolAdministrativo(operador.rol)) {
        const maximo = proporcionRedondeadaCentavos(brutoCentavos, 15, 100);
        if (descuento > maximo) {
            throw new Error(`Permiso denegado: como cajero no puedes aplicar más del 15% de descuento (Bs ${centavosABolivianos(maximo).toFixed(2)} máximo) sin autorización administrativa.`);
        }
    }
    const neto = restarCentavos(brutoCentavos, descuento);
    if (neto === 0) throw new Error('El total debe ser mayor a Bs 0.00 para confirmar el cobro.');

    const efectivoDeclarado = importeOpcionalCentavos(opcionesExtra?.montoEfectivo, 'Porción en efectivo');
    const qrDeclarado = importeOpcionalCentavos(opcionesExtra?.montoQr, 'Porción en QR');
    let efectivo = metodoPago === 'efectivo' ? neto : 0;
    let qr = metodoPago === 'qr' ? neto : 0;
    let recibidoDeclarado = montoRecibido;
    let referenciaQr = String(opcionesExtra?.referenciaQr ?? '').trim() || null;

    if (metodoPago === 'mixto') {
        efectivo = efectivoDeclarado;
        qr = qrDeclarado;
        if (Array.isArray(opcionesExtra?.pagos) && opcionesExtra.pagos.length > 0) {
            const pagoEf = opcionesExtra.pagos.find((pago) => pago?.metodo === 'efectivo');
            const pagoQr = opcionesExtra.pagos.find((pago) => pago?.metodo === 'qr');
            if (opcionesExtra.pagos.length !== 2 || !pagoEf || !pagoQr) {
                throw new Error('El pago mixto debe incluir un pago en efectivo y un pago en QR.');
            }
            efectivo = importeOpcionalCentavos(pagoEf.monto, 'Porción en efectivo');
            qr = importeOpcionalCentavos(pagoQr.monto, 'Porción en QR');
            recibidoDeclarado = pagoEf.recibido ?? montoRecibido;
            referenciaQr = String(pagoQr.referencia ?? '').trim() || referenciaQr;
        }
        if (!(efectivo > 0 && qr > 0)) {
            throw new Error('Cada porción del pago mixto debe ser positiva.');
        }
        if (sumarCentavos(efectivo, qr) !== neto) {
            throw new Error('En pago mixto, la suma de Efectivo y QR debe ser exactamente igual al monto neto a cobrar.');
        }
    }

    if ((efectivoDeclarado !== null && efectivoDeclarado !== efectivo) ||
        (qrDeclarado !== null && qrDeclarado !== qr)) {
        throw new Error(opcionesExtra?.origen_offline
            ? 'El importe cobrado sin conexión difiere del catálogo vigente. Revisa el ticket original.'
            : 'El importe enviado difiere del cobro calculado. Revisa el total de la venta.');
    }

    let recibidoEfectivo = null;
    let cambioCalculado = 0;
    const requerido = propina?.medio === 'efectivo' ? sumarCentavos(efectivo, bolivianosACentavos(propina.importe)) : efectivo;
    if (requerido > 0) {
        const recibido = importeOpcionalCentavos(recibidoDeclarado, 'Efectivo recibido') ?? requerido;
        if (recibido < requerido) throw new Error('El efectivo recibido es menor a la porción de efectivo del cobro.');
        const cambio = restarCentavos(recibido, requerido);
        const vuelto = importeOpcionalCentavos(cambioEntregado, 'Vuelto declarado');
        if (vuelto !== null && vuelto !== cambio) {
            throw new Error(`El vuelto debe ser Bs ${centavosABolivianos(cambio).toFixed(2)}.`);
        }
        recibidoEfectivo = centavosABolivianos(recibido);
        cambioCalculado = centavosABolivianos(cambio);
    }
    if ((metodoPago === 'pedidos_ya' || metodoPago === 'yango') && (!canalVenta || canalVenta === 'local')) {
        canalVenta = metodoPago;
    }

    return {
        descuentoTotal, montoNeto: centavosABolivianos(neto),
        montoEfectivo: centavosABolivianos(efectivo), montoQr: centavosABolivianos(qr),
        referenciaQr, recibidoEfectivo, cambioCalculado, canalVenta
    };
}

async function prepararDatosFiscalesVenta({ opcionesExtra, montoNeto, operador, caja }) {
    // Validaciones fiscales y snapshot congelado
    const configNegocio = await obtenerConfiguracionParaMovimiento();
    const regimenConfig = configNegocio?.regimen_tributario || 'simplificado_control_interno';

    const tipoComprobante = opcionesExtra?.tipoComprobante === 'factura' ? 'factura' : 'recibo';
    const conFactura = tipoComprobante === 'factura';

    validarRegimenYPermisosVenta({
        conFactura,
        regimen: regimenConfig,
        emiteFacturaConfig: configNegocio?.emite_factura,
        operador,
        caja
    });

    const clienteNitCi = opcionesExtra?.clienteNitCi && String(opcionesExtra.clienteNitCi).trim() !== ''
        ? String(opcionesExtra.clienteNitCi).trim()
        : null;
    const clienteRazonSocial = opcionesExtra?.clienteRazonSocial && String(opcionesExtra.clienteRazonSocial).trim() !== ''
        ? String(opcionesExtra.clienteRazonSocial).trim()
        : null;
    const nroFactura = null; // Solo el proveedor puede asignar el número fiscal.
    const tipoDocumento = conFactura ? (opcionesExtra?.clienteTipoDocumento || null) : null;
    if (conFactura && tipoDocumento && !['NIT', 'CI', 'EXCEPCION'].includes(tipoDocumento)) {
        throw new Error('Tipo de documento del comprador inválido.');
    }
    const motivoExcepcion = opcionesExtra?.clienteExcepcionIdentificacion?.trim() || null;
    if (conFactura && tipoDocumento === 'EXCEPCION' &&
        (!clienteNitCi || !motivoExcepcion || montoNeto > 1000 || clienteNitCi === '0' || clienteNitCi.toUpperCase() === 'S/N')) {
        throw new Error('La excepción requiere código individualizador y motivo, y solo puede solicitarse hasta Bs 1.000 sujeto a validación del proveedor.');
    }
    if (conFactura && tipoDocumento !== 'EXCEPCION' && (!clienteNitCi || clienteNitCi === '0' || clienteNitCi.toUpperCase() === 'S/N')) {
        throw new Error('Para solicitar factura ingresa un NIT o CI real del comprador.');
    }

    const snapshotFiscal = calcularSnapshotFiscalVenta({
        montoTotal: montoNeto,
        conFactura,
        regimen: regimenConfig,
        ivaPorcentaje: configNegocio?.iva_porcentaje,
        itPorcentaje: configNegocio?.it_porcentaje,
        itBase: configNegocio?.it_base
    });

    return { configNegocio, tipoComprobante, conFactura, clienteNitCi, clienteRazonSocial, nroFactura, tipoDocumento, motivoExcepcion, snapshotFiscal };
}

async function persistirCabeceraVenta({ cajaId, operador, subtotalBruto, descuentoTotal, montoNeto, metodoPago, montoEfectivo, montoQr, referenciaQr, recibidoEfectivo, cambioCalculado, snapshotFiscal, nroFactura, clienteNitCi, clienteRazonSocial, tipoDocumento, opcionesExtra, motivoExcepcion, configNegocio, descripcion, canalVenta, datosEntrega, referenciaExterna, claveVenta, conFactura, origenOffline, fechaVenta }) {
    // Insertar cabecera de movimiento
    const metodoPagoCabecera = (metodoPago === 'pedidos_ya' || metodoPago === 'yango') ? 'qr' : metodoPago;
    const resMov = await runQuery(
        `INSERT INTO movimientos (
            caja_id, usuario_id, tipo, categoria_contable,
            subtotal_bruto, descuento_total, monto,
            metodo_pago, monto_efectivo, monto_qr, referencia_qr,
            monto_recibido, cambio,
            tipo_comprobante, nro_factura, cliente_nit_ci, cliente_razon_social,
            cliente_tipo_documento, cliente_complemento, cliente_correo, cliente_excepcion_identificacion, motivo_descuento,
            regimen_tributario, iva_porcentaje, it_porcentaje, iva_monto, it_monto, iva_modo,
            descripcion, estado,
            canal_venta, datos_entrega, referencia_externa, clave_venta,
            origen_offline, sincronizado_en, fecha_hora
         )
         VALUES ($1, $2, 'ingreso', 'venta', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, 'completado', $28, $29, $30, $31, $32, CASE WHEN $32 THEN NOW() ELSE NULL END, COALESCE($33::timestamptz, NOW())) RETURNING id`,
        [
            cajaId,
            operador.id,
            subtotalBruto,
            descuentoTotal,
            montoNeto,
            metodoPagoCabecera,
            montoEfectivo,
            montoQr,
            referenciaQr,
            recibidoEfectivo,
            cambioCalculado,
            snapshotFiscal.tipoComprobante,
            nroFactura,
            clienteNitCi,
            clienteRazonSocial,
            tipoDocumento,
            opcionesExtra?.clienteComplemento?.trim() || null,
            opcionesExtra?.clienteCorreo?.trim() || null,
            motivoExcepcion,
            descuentoTotal > 0 ? (opcionesExtra?.motivoDescuento?.trim() || null) : null,
            snapshotFiscal.regimenTributario,
            snapshotFiscal.ivaPorcentaje,
            snapshotFiscal.itPorcentaje,
            snapshotFiscal.ivaMonto,
            snapshotFiscal.itMonto,
            configNegocio?.iva_modo || 'incluido',
            descripcion.trim(),
            canalVenta,
            datosEntrega,
            referenciaExterna,
            claveVenta,
            origenOffline,
            fechaVenta
        ]
    );
    const movimientoId = resMov.lastID;
    if (conFactura) {
        await runQuery(
            `INSERT INTO solicitudes_fiscales (movimiento_id, proveedor, idempotencia)
             VALUES ($1, $2, $3)`,
            [movimientoId, configNegocio?.proveedor_fiscal || 'pendiente_configuracion', randomUUID()]
        );
    }
    return movimientoId;
}

async function persistirPagosVenta({ movimientoId, metodoPago, montoEfectivo, montoQr, referenciaQr, canalVenta, montoNeto, referenciaExterna }) {
    // Insertar fuente de verdad del dinero: movimientos_pagos
    if (metodoPago === 'efectivo') {
        await runQuery(
            `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, 'efectivo', $2, NULL)`,
            [movimientoId, montoEfectivo]
        );
    } else if (metodoPago === 'qr') {
        await runQuery(
            `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, 'qr', $2, $3)`,
            [movimientoId, montoQr, referenciaQr]
        );
    } else if (metodoPago === 'pedidos_ya' || metodoPago === 'yango') {
        await runQuery(
            `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, $2, $3, $4)`,
            [movimientoId, canalVenta, montoNeto, referenciaExterna]
        );
    } else if (metodoPago === 'mixto') {
        await runQuery(
            `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia)
             VALUES ($1, 'efectivo', $2, NULL), ($1, 'qr', $3, $4)`,
            [movimientoId, montoEfectivo, montoQr, referenciaQr]
        );
    }
}

async function persistirDetalleVenta(movimientoId, itemsProcesados, consumosDetalle) {
    // Insertar líneas de venta (detalle_movimientos), modificadores y componentes de combo
    const conConsumo = consumosDetalle.some(d => d.cupo || Object.keys(d.insumos).length);
    for (const [indice, it] of itemsProcesados.entries()) {
        const valores = [movimientoId, it.productoId, it.cantidad, it.precioUnitario, it.costoUnitario, it.subtotal];
        if (conConsumo) valores.push(consumosDetalle[indice]);
        const resDet = await runQuery(
            `INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal${conConsumo ? ', consumo_congelado' : ''})
             VALUES ($1, $2, $3, $4, $5, $6${conConsumo ? ', $7' : ''}) RETURNING id`,
            valores
        );
        const detalleMovimientoId = resDet.lastID;

        // Modificadores congelados para auditoría y anulación
        for (const mod of it.modificadoresDetalle) {
            await runQuery(
                `INSERT INTO detalle_movimientos_modificadores (
                    detalle_movimiento_id, modificador_opcion_id, nombre, precio_adicional, costo_adicional,
                    insumo_id, cantidad_insumo, insumo_reemplazado_id
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                    detalleMovimientoId,
                    mod.modificadorOpcionId,
                    mod.nombre,
                    mod.precioAdicional,
                    mod.costoAdicional,
                    mod.insumoId,
                    mod.cantidadInsumo,
                    mod.insumoReemplazadoId
                ]
            );
        }

        // Componentes de combo congelados
        for (const comp of it.componentesDetalleCombo) {
            await runQuery(
                `INSERT INTO detalle_movimientos_combos (
                    detalle_movimiento_id, componente_producto_id, cantidad_unitaria, cantidad_total, costo_unitario_congelado
                 ) VALUES ($1, $2, $3, $4, $5)`,
                [
                    detalleMovimientoId,
                    comp.componenteProductoId,
                    comp.cantidadUnitaria,
                    comp.cantidadTotal,
                    comp.costoUnitario
                ]
            );
        }

        // Si es combo con límite activo, decrementar el contador restante de combos
        if (it.tipoInventario === 'combo' && it.limiteMaximoActivo) {
            const rCombo = await runQuery(
                `UPDATE productos
                 SET limite_unidades_restante = ${redondearStock('limite_unidades_restante - $1')}
                 WHERE id = $2 AND limite_unidades_restante >= $3`,
                [it.cantidad, it.productoId, it.cantidad]
            );
            if (rCombo.changes === 0) {
                throw new Error(`Error de concurrencia: Límite de venta alcanzado o insuficiente para la promoción "${it.nombre}".`);
            }
        }
    }
}

async function descontarStockYRegistrarConsumo(movimientoId, operador, consumoAcumuladoInsumos, origenOffline = false) {
    const sede = await sedeOperacion();
    // Descontar inventario atómicamente y asentar en Kardex
    // Insumos
    let stockInsuficiente = false;
    for (const iId in consumoAcumuladoInsumos) {
        const req = consumoAcumuladoInsumos[iId];
        const insActualizado = await getQuery(
            `UPDATE insumos SET stock_actual = ${redondearStock('stock_actual - $1')}
             WHERE id = $2 AND ($3::boolean OR stock_actual >= $1)
             RETURNING stock_actual, costo_por_unidad`,
            [req.cantidadTotalRequerida, req.insumoId, origenOffline]
        );
        if (!insActualizado) {
            if (origenOffline) throw new Error(`El insumo ${req.nombre} ya no existe.`);
            throw new Error(`Error de concurrencia: Stock insuficiente de ${req.nombre} durante la venta.`);
        }
        const stockResult = Number(insActualizado.stock_actual);
        const cppResult = Number(insActualizado.costo_por_unidad ?? req.costoUnitario);

        await runQuery(
            `INSERT INTO movimientos_insumos (
                insumo_id, movimiento_id, usuario_id, tipo, cantidad, stock_resultante,
                costo_unitario, costo_promedio_resultante, monto_total_compra, motivo
             ) VALUES ($1, $2, $3, 'consumo_venta', $4, $5, $6, $7, $8, $9)`,
            [
                req.insumoId,
                movimientoId,
                operador.id,
                req.cantidadTotalRequerida,
                stockResult,
                req.costoUnitario,
                cppResult,
                valorarCantidad(req.cantidadTotalRequerida, req.costoUnitario),
                `Consumo Venta Ticket #${movimientoId}`
            ]
        );
        if (origenOffline && stockResult < 0) {
            stockInsuficiente = true;
            // Solo consumo_venta mueve unidades. La segunda fila documenta el conflicto.
            await runQuery(
                `INSERT INTO movimientos_insumos (
                    insumo_id, movimiento_id, usuario_id, tipo, cantidad, stock_resultante,
                    costo_unitario, costo_promedio_resultante, monto_total_compra, motivo, observacion
                 ) VALUES ($1, $2, $3, 'ajuste_offline', $4, $5, $6, $7, 0, $8, $9)`,
                [
                    req.insumoId,
                    movimientoId,
                    operador.id,
                    0,
                    stockResult,
                    req.costoUnitario,
                    cppResult,
                    `Conflicto offline Ticket #${movimientoId}`,
                    `Conflicto offline en Ticket #${movimientoId}. Consumo de ${req.cantidadTotalRequerida} ya registrado en consumo_venta.`
                ]
            );
        }
        if (!sede?.operativa) await sincronizarAvisoStock(req.insumoId, 'venta');
    }
    return { stockInsuficiente };
}

function planificarVenta(items) {
    return prepararLineasVenta(agruparItemsVenta(items));
}

async function cotizarLineasVenta(items) {
    const { brutoCentavos, itemsProcesados } = await planificarVenta(items);
    return { brutoCentavos, itemsProcesados };
}

async function prepararLineasVenta(mapaItemsAgrupados) {
    await sedeOperacion();
    let brutoCentavos = 0;
    const itemsProcesados = [];
    const consumosDetalle = [];
    let consumoAcumuladoInsumos = {};

    for (const itemAgrupado of mapaItemsAgrupados.values()) {
        const { productoId: prodId, modificadoresIds } = itemAgrupado;
        const prod = await getQuery(
            `SELECT id, nombre, tipo_inventario, precio::text AS precio, costo::text AS costo,
                    limite_maximo_activo, limite_unidades_total, fecha_inicio_vigencia, fecha_fin_vigencia
             FROM productos WHERE id = $1 AND activo = 1`,
            [prodId]
        );
        if (!prod) throw new Error(`Producto con ID ${prodId} no existe.`);

        // Validar vigencia temporal en caso de combos
        if (prod.tipo_inventario === 'combo') validarVigenciaCombo(prod, new Date());

        // Cargar componentes si es combo
        let componentesCombo = [];
        if (prod.tipo_inventario === 'combo') {
            componentesCombo = await allQuery(
                `SELECT cc.componente_producto_id, cc.cantidad,
                        p.nombre as componente_nombre, p.tipo_inventario as componente_tipo,
                        p.costo as componente_costo
                  FROM combo_componentes cc
                  INNER JOIN productos p ON cc.componente_producto_id = p.id
                  WHERE cc.combo_producto_id = $1 AND p.activo = 1`,
                [prod.id]
            );
            if (componentesCombo.length === 0) {
                throw new Error(`El combo "${prod.nombre}" no tiene componentes válidos configurados.`);
            }
        }

        // Cargar receta base si corresponde
        let recetaBase = [];
        if (prod.tipo_inventario === 'receta') {
            recetaBase = await allQuery(
                `SELECT r.insumo_id, r.cantidad_requerida, i.nombre, i.stock_actual, i.unidad_medida, i.costo_por_unidad
                 FROM recetas r
                 INNER JOIN insumos i ON r.insumo_id = i.id
                 WHERE r.producto_id = $1`,
                [prod.id]
            );
            if (recetaBase.length === 0) {
                throw new Error(`El producto "${prod.nombre}" no tiene ingredientes en su receta.`);
            }
        }

        // Validar y cargar modificadores
        let opcionesModificadores = [];
        if (modificadoresIds.length > 0) {
            opcionesModificadores = await allQuery(
                `SELECT o.id, o.nombre, o.insumo_id, o.insumo_reemplazado_id, o.cantidad_insumo,
                        o.precio_adicional::text AS precio_adicional,
                        i.nombre AS insumo_nombre, i.costo_por_unidad AS insumo_costo, i.unidad_medida AS insumo_unidad
                 FROM modificadores_opciones o
                 INNER JOIN grupos_modificadores g ON o.grupo_id = g.id
                 LEFT JOIN insumos i ON o.insumo_id = i.id
                 WHERE o.id = ANY($1::bigint[]) AND o.activo = 1 AND g.activo = 1`,
                [modificadoresIds]
            );
        }

        // Cargar recetas de componentes en el mismo orden que el recorrido del combo.
        const recetasComponentes = new Map();
        if (prod.tipo_inventario === 'combo') {
            for (const comp of componentesCombo) {
                if (comp.componente_tipo === 'receta') {
                    const recComp = await allQuery(
                        `SELECT r.insumo_id, r.cantidad_requerida, i.nombre, i.unidad_medida, i.costo_por_unidad
                         FROM recetas r
                         INNER JOIN insumos i ON r.insumo_id = i.id
                         WHERE r.producto_id = $1`,
                        [comp.componente_producto_id]
                    );
                    if (recComp.length === 0) {
                        throw new Error(`El componente "${comp.componente_nombre}" del combo "${prod.nombre}" no tiene ingredientes en su receta.`);
                    }
                    recetasComponentes.set(comp.componente_producto_id, recComp);
                }
            }
        }

        const plan = planificarLineaConsumo({
            itemAgrupado, prod, recetaBase, opcionesModificadores, componentesCombo, recetasComponentes
        }, { consumoAcumuladoInsumos, diferirRedondeo: true });
        const cupo = prod.tipo_inventario === 'combo' && plan.lineaProcesada.limiteMaximoActivo;
        consumosDetalle.push({
            insumos: consumoPorDetalle(consumoAcumuladoInsumos, plan.consumoAcumuladoInsumos),
            cupo,
            ...(cupo ? { limite: prod.limite_unidades_total, inicio: prod.fecha_inicio_vigencia, fin: prod.fecha_fin_vigencia } : {})
        });
        consumoAcumuladoInsumos = plan.consumoAcumuladoInsumos;
        brutoCentavos = sumarCentavos(brutoCentavos, bolivianosACentavos(plan.lineaProcesada.subtotal));
        itemsProcesados.push(plan.lineaProcesada);
    }

    return { brutoCentavos, itemsProcesados, consumosDetalle, consumoAcumuladoInsumos: finalizarConsumos(consumoAcumuladoInsumos) };
}

function normalizarDatosEntregaMototaxi(datos) {
    if (datos == null) return null;
    if (Object.prototype.toString.call(datos) !== '[object Object]') {
        throw new Error('Los datos de entrega de mototaxi deben ser un objeto.');
    }

    const entrega = {};
    for (const campo of ['cliente', 'direccion', 'telefono']) {
        const valor = datos[campo];
        if (valor == null) continue;
        if (typeof valor !== 'string') {
            throw new Error('El nombre, la dirección y el teléfono en los datos de entrega deben ser texto.');
        }
        const texto = valor.trim();
        if (texto) entrega[campo] = texto;
    }
    return Object.keys(entrega).length ? entrega : null;
}

function prepararDatosCanalVenta(canalVenta, datosEntregaRaw, referenciaExternaRaw) {
    if (canalVenta === 'local') return { datosEntrega: null, referenciaExterna: null };

    const datos = canalVenta === 'mototaxi' ? normalizarDatosEntregaMototaxi(datosEntregaRaw) : datosEntregaRaw;
    const datosEntrega = typeof datos === 'object' && datos !== null
        ? JSON.stringify(datos)
        : (datos ? String(datos).trim() : null);
    const referenciaExterna = referenciaExternaRaw ? String(referenciaExternaRaw).trim() : null;
    return { datosEntrega, referenciaExterna };
}

function validarYPrepararEntradaVenta({ items, usuarioId, metodoPago, opcionesExtra, canalVentaParam }) {
    if (!items || !Array.isArray(items) || items.length === 0) {
        throw new Error('La venta debe incluir al menos un producto.');
    }

    if (usuarioId === null || usuarioId === undefined || usuarioId === '') {
        throw new Error('El usuario que registra la venta es obligatorio.');
    }

    const METODOS_PAGO_VALIDOS = ['efectivo', 'qr', 'mixto', 'pedidos_ya', 'yango'];
    if (!METODOS_PAGO_VALIDOS.includes(metodoPago)) {
        throw new Error("Método de pago inválido. Debe ser 'efectivo', 'qr', 'mixto', 'pedidos_ya' o 'yango'.");
    }

    const CANALES_VENTA_VALIDOS = ['local', 'mototaxi', 'pedidos_ya', 'yango'];
    const canalVenta = canalVentaParam
        || opcionesExtra?.canalVenta
        || opcionesExtra?.canal_venta
        || (metodoPago === 'pedidos_ya' ? 'pedidos_ya' : (metodoPago === 'yango' ? 'yango' : 'local'));

    if (!CANALES_VENTA_VALIDOS.includes(canalVenta)) {
        throw new Error(`Canal de venta inválido: "${canalVenta}". Debe ser 'local', 'mototaxi', 'pedidos_ya' o 'yango'.`);
    }

    // Validar ítems y agrupar por (productoId + modificadores) sumando cantidades
    const mapaItemsAgrupados = agruparItemsVenta(items);
    const claveVenta = opcionesExtra?.claveVenta || null;
    if (claveVenta && (typeof claveVenta !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claveVenta))) {
        throw new Error('Clave de venta inválida.');
    }

    // El bloqueo debe tener la misma igualdad que la columna UUID.
    return { canalVenta, mapaItemsAgrupados, claveVenta: claveVenta?.toLowerCase() ?? null };
}

function detallePropina(monto, propina, receptorId) {
    const total = sumarCentavos(bolivianosACentavos(monto), bolivianosACentavos(propina.importe));
    return { propina: { ...propina, receptorId }, totalConPropina: centavosABolivianos(total) };
}

async function buscarVentaRepetida(claveVenta, usuarioId, cajaId, huella = null) {
    const sede = await sedeOperacion(usuarioId);
    if (sede) await exigirTurno(cajaId, usuarioId);
    if (claveVenta) {
        await runQuery('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [claveVenta]);
        const existente = await getQuery(`SELECT id, usuario_id, caja_id, monto, metodo_pago, monto_efectivo, monto_qr,
            cambio, monto_recibido, tipo_comprobante, nro_factura FROM movimientos WHERE clave_venta = $1`, [claveVenta]);
        if (!existente) {
            // Clave única por negocio. Nunca recuperar el identificador de otra sede
            // ni depender de un error de índice que incluya datos del cobro.
            if (sede?.operativa && await getQuery('SELECT FROM operacion.movimientos WHERE clave_venta = $1', [claveVenta])) {
                throw denegar();
            }
            return null;
        }
        if (String(existente.usuario_id) !== String(usuarioId) || String(existente.caja_id) !== String(cajaId)) {
            throw new Error('La clave de venta no corresponde al operador y turno indicados.');
        }
        const original = await getQuery('SELECT huella, importe, medio, receptor_id FROM propinas WHERE venta_id = $1', [existente.id]);
        if ((original?.huella ?? null) !== huella) {
            throw errorPropina(409, 'La clave ya corresponde a una venta con otros datos de cobro o propina.');
        }
        return {
            ...(original && {
                ...detallePropina(existente.monto, { importe: original.importe, medio: original.medio }, original.receptor_id),
                recibido: existente.monto_recibido
            }),
            claveVenta,
            movimientoId: existente.id, montoTotal: existente.monto,
            metodoPago: existente.metodo_pago, montoEfectivo: existente.monto_efectivo,
            montoQr: existente.monto_qr, cambio: existente.cambio,
            tipoComprobante: existente.tipo_comprobante, nroFactura: existente.nro_factura,
            repetida: true
        };
    }
    return null;
}

async function validarOperadorYCajaVenta(usuarioId, cajaId) {
    await exigirTurno(cajaId, usuarioId);
    const operador = await obtenerUsuarioPorId(usuarioId);
    if (!operador) {
        throw new Error('El usuario que intenta registrar la venta no existe o está inactivo.');
    }

    // Verificar que la caja exista, esté abierta y quien vende sea el dueño de la caja o un administrador
    const caja = await getQuery(
        `SELECT c.id, c.usuario_id, c.estado, c.caja_fisica_id, c.veces_reabierta,
                COALESCE(cf.nombre, 'Caja Principal') as caja_fisica_nombre,
                COALESCE(cf.habilita_respaldo_fiscal, 1) as habilita_respaldo_fiscal
         FROM cajas c
         LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
         WHERE c.id = $1 FOR NO KEY UPDATE OF c`,
        [cajaId]
    );
    if (!caja) {
        throw new Error('La caja indicada no existe.');
    }
    if (caja.estado !== 'abierta') {
        throw new Error('No se puede registrar una venta porque la caja no está abierta.');
    }
    if (Number(caja.usuario_id) !== Number(operador.id) && !esRolAdministrativo(operador.rol)) {
        throw new Error('Permiso denegado: solo el cajero titular de la caja abierta o un Administrador puede registrar ventas en este turno.');
    }

    return { operador, caja };
}

async function solicitarAutorizacionDescuento(usuarioId, deviceId, { venta, nombreUsuario, pin, subtotalBruto }) {
    await exigirSedeUnica();
    if (normalizarPropina(venta.propina)) throw errorPropina(422, 'La aprobación con PIN no admite propinas.');
    const { cajaId, items, metodoPago, montoRecibido = null, cambioEntregado = null,
        descripcion = 'Venta en mostrador', datosEntrega, referenciaExterna } = venta;
    const entrada = validarYPrepararEntradaVenta({ items, usuarioId, metodoPago, opcionesExtra: venta });
    const solicitud = solicitudDescuento({
        ...entrada, items, metodoPago, montoRecibido, cambioEntregado, descripcion, datosEntrega,
        referenciaExterna, opcionesExtra: venta
    });
    const resultado = await enTransaccion(async () => {
        if (await buscarVentaRepetida(entrada.claveVenta, usuarioId, cajaId)) {
            throw errorSupervisor(409, 'La venta ya está registrada.');
        }
        const { operador, caja } = await validarOperadorYCajaVenta(usuarioId, cajaId);
        if (operador.rol !== 'user') throw errorSupervisor(403, 'Solo el cajero puede solicitar aprobación.');
        const lineas = await prepararLineasVenta(entrada.mapaItemsAgrupados);
        if (lineas.brutoCentavos !== bolivianosACentavos(subtotalBruto)) {
            throw errorSupervisor(409, 'El subtotal cambió. Revisa el carrito.');
        }
        const detalle = validarDescuentoExcepcional(solicitud, lineas);
        calcularCobroVenta({
            brutoCentavos: lineas.brutoCentavos, opcionesExtra: venta, operador, metodoPago,
            montoRecibido, cambioEntregado, canalVenta: entrada.canalVenta, supervisada: true
        });
        return emitirDescuento({ caja, deviceId, solicitud: detalle, nombreUsuario, pin });
    });
    if (!resultado) throw errorSupervisor(403, 'Credenciales de aprobación inválidas o no vigentes.');
    return resultado;
}

// La clave identifica un intento, no autoriza recuperar una venta con otro
// carrito o cobro. El turno, actor y terminal se comprueban por separado.
function huellaCobro(items, metodo, recibido, cambio, descripcion, opciones, canal, entrega, referencia) {
    return createHash('sha256').update(JSON.stringify([
        [...agruparItemsVenta(items).values()], metodo, recibido, cambio, descripcion,
        opciones.montoEfectivo, opciones.montoQr, opciones.referenciaQr, opciones.pagos,
        opciones.descuentoTotal ?? opciones.descuento, opciones.motivoDescuento, canal, entrega, referencia,
        opciones.origen_offline === true, opciones.created_at, opciones.clienteNitCi, opciones.clienteRazonSocial,
        opciones.apertura
    ])).digest('hex');
}

async function comprobarCobro(id, firma, sede) {
    const registro = await getQuery('SELECT huella, terminal_id FROM operacion.cobros WHERE movimiento_id=$1', [id]);
    if (registro) {
        if (registro.huella !== firma || String(registro.terminal_id) !== String(sede.terminalId)) throw denegar();
        return;
    }
    // v28 no guardaba huella. Solo reconstruir un recibo simple a partir del
    // detalle y pagos originales. Ante ambigüedad se requiere conciliación.
    const m = await getQuery(`
        SELECT m.*, (SELECT json_agg(json_build_object('productoId', d.producto_id,
                'cantidad', d.cantidad) ORDER BY d.id) FROM detalle_movimientos d WHERE d.movimiento_id=m.id) AS items
        FROM movimientos m CROSS JOIN sucursal_corte c JOIN sucursal_operacion o USING (tenant_id)
        WHERE m.id=$1 AND operacion.sede()=1 AND c.tenant_id=$2 AND m.fecha_hora<=o.aplicado_en
          AND ($3::bigint IS NULL OR (jsonb_array_length(c.declaracion->'terminales')=1
            AND (c.declaracion->'terminales'->>0)::bigint=$3))
          AND m.tipo='ingreso' AND m.categoria_contable='venta' AND m.tipo_comprobante='recibo'
          AND m.canal_venta='local' AND m.descuento_total=0 AND m.monto=m.monto_efectivo+m.monto_qr
          AND m.monto=(SELECT sum(monto) FROM movimientos_pagos WHERE movimiento_id=m.id)
          AND m.monto_efectivo=(SELECT COALESCE(sum(monto),0) FROM movimientos_pagos
              WHERE movimiento_id=m.id AND metodo_pago='efectivo')
          AND m.monto=(SELECT sum(subtotal) FROM detalle_movimientos WHERE movimiento_id=m.id)
          AND NOT EXISTS (SELECT FROM detalle_movimientos d JOIN detalle_movimientos_modificadores x
              ON x.detalle_movimiento_id=d.id WHERE d.movimiento_id=m.id)
          AND NOT EXISTS (SELECT FROM detalle_movimientos d JOIN detalle_movimientos_combos x
              ON x.detalle_movimiento_id=d.id WHERE d.movimiento_id=m.id)
    `, [id, sede.tenantId, sede.terminalId]);
    if (!m?.items || firma !== huellaCobro(m.items, m.metodo_pago, m.monto_recibido, m.cambio, m.descripcion, {
        montoEfectivo: m.monto_efectivo, montoQr: m.monto_qr, referenciaQr: m.referencia_qr,
        clienteNitCi: m.cliente_nit_ci, clienteRazonSocial: m.cliente_razon_social,
        origen_offline: m.origen_offline, created_at: m.origen_offline ? m.fecha_hora.toISOString() : null
    }, m.canal_venta, m.datos_entrega || null, m.referencia_externa || null)) throw denegar();
}

// Uso interno de conciliación. El propietario registra el ticket ya cobrado,
// conservando su instante y apertura. No se expone como acción de navegador.
async function acreditarPendiente(datos) {
    const sede = await sedeOperacion(undefined, true);
    if (sede?.rol !== 'propietario' || !sede.operativa || datos.tenantId !== sede.tenantId ||
        datos.origen_offline !== true || !datos.claveVenta || !Number.isFinite(Date.parse(datos.created_at)) ||
        (datos.metodoPago !== 'qr' && !(datos.montoEfectivo > 0)) ||
        (datos.metodoPago !== 'efectivo' && !(datos.montoQr > 0)) ||
        (datos.sedeId != null && String(datos.sedeId) !== sede.id)) throw denegar();
    await exigirTurno(datos.cajaId);
    const { claveVenta, canalVenta } = validarYPrepararEntradaVenta({ ...datos, opcionesExtra: datos });
    const firma = huellaCobro(datos.items, datos.metodoPago, datos.montoRecibido, datos.cambioEntregado,
        datos.descripcion ?? 'Venta en mostrador', datos, canalVenta, datos.datosEntrega, datos.referenciaExterna);
    const alta = await runQuery(`
        INSERT INTO operacion.pendientes (clave, turno_id, usuario_id, terminal_id, apertura, huella, responsable_id)
        SELECT $1, c.id, c.usuario_id, $2, c.veces_reabierta, $3, $4 FROM cajas c
        JOIN usuarios u ON u.id=c.usuario_id JOIN sucursal_operacion o ON o.tenant_id=u.tenant_id
        WHERE c.id=$5 AND c.usuario_id=$6 AND c.veces_reabierta=$7
          AND $8::timestamptz BETWEEN c.fecha_apertura AND LEAST(o.aplicado_en, c.fecha_cierre)
          AND NOT EXISTS (SELECT FROM operacion.movimientos WHERE clave_venta=$1)
          AND ((u.rol IN ('admin','propietario') AND $2::bigint IS NULL) OR
              (u.rol='user' AND EXISTS (SELECT FROM sucursal_terminales
                WHERE sede_id=operacion.sede() AND dispositivo_id=$2)))
        ON CONFLICT DO NOTHING`, [claveVenta, datos.deviceId, firma, sede.usuarioId, datos.cajaId,
        datos.usuarioId, datos.apertura, datos.created_at]);
    if (!alta.changes) throw denegar();
}

async function registrarVentaCompleta(
    cajaId,
    items,
    metodoPago,
    montoRecibido = null,
    descripcion = 'Venta en mostrador',
    usuarioId = null,
    cambioEntregado = null,
    opcionesExtra = {},
    canalVentaParam = null,
    datosEntregaParam = null,
    referenciaExternaParam = null
) {
    // Soporte para invocación mediante objeto único de parámetros
    if (typeof cajaId === 'object' && cajaId !== null && !Array.isArray(cajaId)) {
        const obj = cajaId;
        return await registrarVentaCompleta(
            obj.cajaId ?? obj.caja_id,
            obj.items,
            obj.metodoPago ?? obj.metodo_pago,
            obj.montoRecibido ?? obj.monto_recibido ?? null,
            obj.descripcion ?? 'Venta en mostrador',
            obj.usuarioId ?? obj.usuario_id ?? null,
            obj.cambioEntregado ?? obj.cambio ?? null,
            obj.opcionesExtra ?? obj,
            obj.canalVenta ?? obj.canal_venta ?? null,
            obj.datosEntrega ?? obj.datos_entrega ?? null,
            obj.referenciaExterna ?? obj.referencia_externa ?? null
        );
    }

    const { canalVenta: canalVentaInicial, mapaItemsAgrupados, claveVenta } = validarYPrepararEntradaVenta({
        items, usuarioId, metodoPago, opcionesExtra, canalVentaParam
    });
    opcionesExtra ??= {};
    const origenOffline = opcionesExtra.origen_offline === true;
    const { autorizacionId, deviceId } = opcionesExtra;
    const propina = normalizarPropina(opcionesExtra.propina);
    if (propina && (!claveVenta || origenOffline || canalVentaInicial !== 'local' ||
        !['efectivo', 'qr', 'mixto'].includes(metodoPago) || autorizacionId != null ||
        opcionesExtra.conFactura || opcionesExtra.tipoComprobante === 'factura')) {
        throw errorPropina(422, 'La propina requiere venta local en línea con clave, recibo interno y sin PIN.');
    }
    const huella = propina && createHash('sha256').update(JSON.stringify([
        propina, items, metodoPago, montoRecibido, cambioEntregado, opcionesExtra.montoEfectivo,
        opcionesExtra.montoQr, opcionesExtra.pagos, opcionesExtra.referenciaQr,
        opcionesExtra.descuentoTotal ?? opcionesExtra.descuento, opcionesExtra.motivoDescuento
    ])).digest('hex');
    const datosEntregaRaw = datosEntregaParam ?? opcionesExtra.datosEntrega ?? opcionesExtra.datos_entrega;
    const referenciaRaw = referenciaExternaParam ?? opcionesExtra.referenciaExterna ?? opcionesExtra.referencia_externa;
    let solicitud;
    if (autorizacionId != null) {
        validarAutorizacionId(autorizacionId);
        solicitud = solicitudDescuento({
            claveVenta, items, metodoPago, montoRecibido, cambioEntregado, descripcion,
            canalVenta: canalVentaInicial, datosEntrega: datosEntregaRaw, referenciaExterna: referenciaRaw, opcionesExtra
        });
    }
    const fechaVenta = origenOffline ? (opcionesExtra?.created_at || null) : null;
    if (origenOffline && !claveVenta) throw new Error('La venta offline requiere una clave de venta.');
    if (origenOffline && (typeof fechaVenta !== 'string' || !Number.isFinite(Date.parse(fechaVenta)))) {
        throw new Error('La fecha de creación de la venta offline no es válida.');
    }

    return await enTransaccion(async () => {
        const sede = await sedeOperacion(usuarioId);
        if (sede?.operativa && (!claveVenta || autorizacionId != null || propina || opcionesExtra.conFactura ||
            (deviceId != null && Number(deviceId) !== sede.terminalId) ||
            (opcionesExtra.usuarioId != null && Number(opcionesExtra.usuarioId) !== sede.usuarioId) ||
            opcionesExtra.tipoComprobante === 'factura' || !['local','mototaxi'].includes(canalVentaInicial) ||
            !['efectivo','qr','mixto'].includes(metodoPago) ||
            (opcionesExtra.sedeId != null && String(opcionesExtra.sedeId) !== sede.id) ||
            (opcionesExtra.tenantId != null && opcionesExtra.tenantId !== sede.tenantId))) throw denegar();
        const firma = sede?.operativa && huellaCobro(items, metodoPago, montoRecibido, cambioEntregado,
            descripcion, opcionesExtra, canalVentaInicial, datosEntregaRaw, referenciaRaw);
        const ventaRepetida = await buscarVentaRepetida(claveVenta, usuarioId, cajaId, huella);
        if (ventaRepetida) {
            if (sede?.operativa) await comprobarCobro(ventaRepetida.movimientoId, firma, sede);
            await verificarReintento(ventaRepetida.movimientoId, usuarioId, deviceId, autorizacionId, solicitud);
            return ventaRepetida;
        }

        const { operador, caja } = await validarOperadorYCajaVenta(usuarioId, cajaId);

        let apertura = caja.veces_reabierta;
        if (sede?.operativa) {
            if (!origenOffline && opcionesExtra.apertura != null && opcionesExtra.apertura !== apertura) throw denegar();
            const pendiente = await getQuery(`SELECT apertura, turno_id, usuario_id, terminal_id, huella
                FROM operacion.pendientes WHERE clave=$1`, [claveVenta]);
            if (origenOffline || pendiente) {
                if (!origenOffline || pendiente?.huella !== firma || Number(pendiente.turno_id) !== Number(cajaId) ||
                    Number(pendiente.usuario_id) !== sede.usuarioId ||
                    String(pendiente.terminal_id) !== String(sede.terminalId)) throw denegar();
                apertura = pendiente.apertura;
            }
        }

        if (propina && !['user', 'admin', 'propietario'].includes(operador.rol)) {
            throw errorPropina(403, 'El perfil técnico no puede recibir propinas.');
        }
        const { brutoCentavos, itemsProcesados, consumosDetalle, consumoAcumuladoInsumos } = await prepararLineasVenta(mapaItemsAgrupados);
        // El retiro contrasta exactamente las líneas que se van a persistir, antes de escribir.
        if (opcionesExtra.verificarCotizacion) {
            await opcionesExtra.verificarCotizacion({ brutoCentavos, itemsProcesados, consumoAcumuladoInsumos });
        }
        let consumirDescuento;
        if (solicitud) {
            if (operador.rol !== 'user') throw errorSupervisor(403, 'La autorización pertenece al cajero.');
            consumirDescuento = await prepararConsumoDescuento({
                caja, deviceId, autorizacionId,
                solicitud: validarDescuentoExcepcional(solicitud, { brutoCentavos, itemsProcesados })
            });
        }

        const resultado = await persistirVentaPlanificada({
            caja, operador, brutoCentavos, itemsProcesados, consumosDetalle, consumoAcumuladoInsumos,
            opcionesExtra, metodoPago, montoRecibido, cambioEntregado, canalVentaInicial, descripcion,
            datosEntregaRaw, referenciaRaw, claveVenta, origenOffline, fechaVenta, supervisada: Boolean(consumirDescuento), propina
        });
        if (propina) {
            await runQuery(`INSERT INTO propinas (venta_id, receptor_id, importe, medio, huella)
                            VALUES ($1, $2, $3, $4, $5)`,
                [resultado.movimientoId, operador.id, propina.importe, propina.medio, huella]);
            Object.assign(resultado, detallePropina(resultado.montoTotal, propina, operador.id));
        }
        if (sede?.operativa) await runQuery(`INSERT INTO operacion.cobros
            (movimiento_id, huella, terminal_id, apertura_origen, apertura_registro) VALUES ($1,$2,$3,$4,$5)`,
        [resultado.movimientoId, firma, sede.terminalId, apertura, caja.veces_reabierta]);
        if (consumirDescuento) await consumirDescuento(resultado.movimientoId);
        return resultado;
    });
}

// El llamador de división ya bloqueó la cuenta y autorizó el descuento sobre
// el bruto completo. Solo se aceptan líneas planificadas dentro del servidor.
async function registrarVentaDivision({ cajaId, usuarioId, pago, parte, planificada, motivoDescuento }) {
    await exigirSedeUnica();
    const { operador, caja } = await validarOperadorYCajaVenta(usuarioId, cajaId);
    return persistirVentaPlanificada({
        ...planificada, caja, operador, metodoPago: pago.metodoPago, montoRecibido: pago.montoRecibido,
        cambioEntregado: pago.cambioEntregado, claveVenta: pago.claveVenta, canalVentaInicial: 'local',
        opcionesExtra: { ...pago, descuentoTotal: centavosABolivianos(parte.descuentoCentavos), motivoDescuento },
        descripcion: 'Venta en mesa dividida · Parte ' + parte.parte, division: true
    });
}

async function persistirVentaPlanificada({
    caja, operador, brutoCentavos, itemsProcesados, consumosDetalle, consumoAcumuladoInsumos,
    opcionesExtra, metodoPago, montoRecibido, cambioEntregado, canalVentaInicial, descripcion,
    datosEntregaRaw, referenciaRaw, claveVenta, origenOffline = false, fechaVenta = null, supervisada, division = false, propina
}) {
    await validarDisponibilidadVenta(consumoAcumuladoInsumos, itemsProcesados, origenOffline, division);

    const subtotalBruto = centavosABolivianos(brutoCentavos);
    const {
        descuentoTotal, montoNeto, montoEfectivo, montoQr, referenciaQr,
        recibidoEfectivo, cambioCalculado, canalVenta
    } = calcularCobroVenta({
        brutoCentavos, opcionesExtra, operador, metodoPago, montoRecibido, cambioEntregado,
        canalVenta: canalVentaInicial, supervisada: supervisada || division, propina
    });
    const { datosEntrega, referenciaExterna } = prepararDatosCanalVenta(
        canalVenta, datosEntregaRaw ?? null, referenciaRaw ?? null
    );

    const {
        configNegocio, tipoComprobante, conFactura, clienteNitCi, clienteRazonSocial,
        nroFactura, tipoDocumento, motivoExcepcion, snapshotFiscal
    } = await prepararDatosFiscalesVenta({ opcionesExtra, montoNeto, operador, caja });

    const movimientoId = await persistirCabeceraVenta({
        cajaId: caja.id, operador, subtotalBruto, descuentoTotal, montoNeto, metodoPago,
        montoEfectivo, montoQr, referenciaQr, recibidoEfectivo, cambioCalculado,
        snapshotFiscal, nroFactura, clienteNitCi, clienteRazonSocial, tipoDocumento,
        opcionesExtra, motivoExcepcion, configNegocio, descripcion, canalVenta,
        datosEntrega, referenciaExterna, claveVenta, conFactura, origenOffline, fechaVenta
    });

    await persistirPagosVenta({
        movimientoId, metodoPago, montoEfectivo, montoQr, referenciaQr,
        canalVenta, montoNeto, referenciaExterna
    });
    await persistirDetalleVenta(movimientoId, itemsProcesados, consumosDetalle);
    const { stockInsuficiente } = await descontarStockYRegistrarConsumo(movimientoId, operador, consumoAcumuladoInsumos, origenOffline);

    return {
        movimientoId, claveVenta, subtotalBruto, descuentoTotal, montoTotal: montoNeto, metodoPago,
        montoEfectivo, montoQr, recibido: recibidoEfectivo, cambio: cambioCalculado, tipoComprobante,
        nroFactura, canalVenta, datosEntrega, referenciaExterna, stockInsuficiente, items: itemsProcesados
    };
}

function validarMontoMovimiento(monto, nombre) {
    const centavos = bolivianosACentavos(monto);
    if (centavos === 0) throw new Error(`${nombre} debe ser mayor a 0.`);
    return centavosABolivianos(centavos);
}

async function registrarEgreso(cajaId, monto, descripcion, metodoPago = 'efectivo', usuarioId = null, opcionesFiscales = {}) {
    const sede = await sedeOperacion(usuarioId);
    if (sede) await exigirTurno(cajaId, usuarioId);
    if (sede?.operativa && (opcionesFiscales.conFactura || opcionesFiscales.tipoComprobante === 'factura')) throw denegar();
    const montoValidado = validarMontoMovimiento(monto, 'El monto del egreso');

    if (!descripcion || descripcion.trim() === '') {
        throw new Error('Debes indicar el motivo del egreso.');
    }

    if (usuarioId === null || usuarioId === undefined || usuarioId === '') {
        throw new Error('El usuario que registra el egreso es obligatorio.');
    }

    if (!['efectivo', 'qr'].includes(metodoPago)) {
        throw new Error("Método de pago de egreso inválido. Debe ser 'efectivo' o 'qr'.");
    }

    return await enTransaccion(async () => {
        const ejecutor = await obtenerUsuarioPorId(usuarioId);
        if (!ejecutor) {
            throw new Error('El usuario que intenta registrar el egreso no existe o está inactivo.');
        }

        if (!esRolAdministrativo(ejecutor.rol) && metodoPago !== 'efectivo') {
            throw new Error('Permiso denegado: un cajero solo puede registrar egresos de efectivo físico del cajón.');
        }

        const caja = await getQuery(
            `SELECT c.id, c.usuario_id, c.estado, c.caja_fisica_id,
                    COALESCE(cf.nombre, 'Caja Principal') as caja_fisica_nombre,
                    COALESCE(cf.habilita_respaldo_fiscal, 1) as habilita_respaldo_fiscal
             FROM cajas c
             LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
             WHERE c.id = $1 FOR NO KEY UPDATE OF c`,
            [cajaId]
        );
        if (!caja) {
            throw new Error('La caja indicada no existe.');
        }
        if (caja.estado !== 'abierta') {
            throw new Error('No se puede registrar un egreso porque la caja no está abierta.');
        }
        if (Number(caja.usuario_id) !== Number(ejecutor.id) && !esRolAdministrativo(ejecutor.rol)) {
            throw new Error('Permiso denegado: solo el cajero titular de la caja abierta o un Administrador puede registrar egresos en este turno.');
        }

        const configNegocio = await obtenerConfiguracionParaMovimiento();
        const regimenSnapshot = configNegocio?.regimen_tributario === 'regimen_general'
            ? 'regimen_general'
            : 'simplificado_control_interno';

        const CATEGORIAS_EGRESO_VALIDAS = ['gasto_operativo', 'compra_insumo', 'pago_proveedor', 'retiro_dueno', 'otro'];
        const categoriaContable = CATEGORIAS_EGRESO_VALIDAS.includes(opcionesFiscales?.categoriaContable)
            ? opcionesFiscales.categoriaContable
            : 'gasto_operativo';

        const conFactura = opcionesFiscales?.tipoComprobante === 'factura' || Boolean(opcionesFiscales?.conFactura);
        if (conFactura) {
            if (Number(configNegocio?.usa_respaldo_compras_egresos ?? 1) !== 1) {
                throw new Error('Operación no permitida: El registro de respaldo fiscal en compras y egresos está deshabilitado en la configuración del negocio.');
            }
            if (Number(ejecutor.puede_registrar_respaldo_fiscal ?? 1) !== 1) {
                throw new Error(`Permiso denegado: El usuario "${ejecutor.nombre}" no tiene autorización para registrar facturas en egresos.`);
            }
            if (Number(caja.habilita_respaldo_fiscal ?? 1) !== 1) {
                throw new Error(`Operación no permitida: La estación "${caja.caja_fisica_nombre}" tiene deshabilitado el registro de respaldo fiscal.`);
            }
        }

        const tipoComprobante = conFactura
            ? 'factura'
            : (opcionesFiscales?.tipoComprobante === 'sin_respaldo' ? 'sin_respaldo' : 'recibo');
        const nroFactura = opcionesFiscales?.nroFactura && String(opcionesFiscales.nroFactura).trim() !== ''
            ? String(opcionesFiscales.nroFactura).trim()
            : null;
        const cufAutorizacion = conFactura && (opcionesFiscales?.cufAutorizacion || opcionesFiscales?.nroAutorizacionCuf)
            ? String(opcionesFiscales.cufAutorizacion || opcionesFiscales.nroAutorizacionCuf).trim()
            : '';
        const codigoControl = conFactura && opcionesFiscales?.codigoControl
            ? String(opcionesFiscales.codigoControl).trim()
            : '0';
        const proveedorNit = opcionesFiscales?.proveedorNit && String(opcionesFiscales.proveedorNit).trim() !== ''
            ? String(opcionesFiscales.proveedorNit).trim()
            : null;
        const proveedorNombre = opcionesFiscales?.proveedorNombre && String(opcionesFiscales.proveedorNombre).trim() !== ''
            ? String(opcionesFiscales.proveedorNombre).trim()
            : null;
        const proveedorId = conFactura && proveedorNombre
            ? (await runQuery('INSERT INTO proveedores (nit, nombre) VALUES ($1, $2) RETURNING id',
                [proveedorNit, proveedorNombre])).lastID
            : null;
        const referenciaQr = opcionesFiscales?.referenciaQr && String(opcionesFiscales.referenciaQr).trim() !== ''
            ? String(opcionesFiscales.referenciaQr).trim()
            : null;

        const montoEfectivo = metodoPago === 'efectivo' ? montoValidado : 0;
        const montoQr = metodoPago === 'qr' ? montoValidado : 0;

        const ivaPorcCfg = Number(configNegocio?.iva_porcentaje ?? 13);
        const ivaPorcSnapshot = (regimenSnapshot === 'regimen_general' && tipoComprobante === 'factura')
            ? ivaPorcCfg
            : 0;
        const ivaMontoSnapshot = ivaPorcSnapshot > 0
            ? redondear2(montoValidado * (ivaPorcSnapshot / 100))
            : 0;

        const res = await runQuery(
            `INSERT INTO movimientos (
                caja_id, usuario_id, tipo, categoria_contable,
                subtotal_bruto, descuento_total, monto,
                metodo_pago, monto_efectivo, monto_qr, referencia_qr,
                tipo_comprobante, nro_factura, cuf_autorizacion, codigo_control,
                proveedor_id, proveedor_nit_snapshot, proveedor_nombre_snapshot, fecha_factura, subcategoria_gasto,
                regimen_tributario, iva_porcentaje, it_porcentaje, iva_monto, it_monto,
                descripcion, estado
             )
             VALUES ($1, $2, 'egreso', $3, $4, 0, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, 0, $21, 0, $22, 'completado') RETURNING id`,
            [
                cajaId,
                ejecutor.id,
                categoriaContable,
                montoValidado,
                montoValidado,
                metodoPago,
                montoEfectivo,
                montoQr,
                referenciaQr,
                tipoComprobante,
                nroFactura,
                cufAutorizacion,
                codigoControl,
                proveedorId,
                proveedorNit,
                proveedorNombre,
                conFactura ? validarFormatoFechaYYYYMMDD(opcionesFiscales?.fechaFactura) : null,
                opcionesFiscales?.subcategoriaGasto?.trim() || null,
                regimenSnapshot,
                ivaPorcSnapshot,
                ivaMontoSnapshot,
                descripcion.trim()
            ]
        );
        const movId = res.lastID;
        await runQuery(
            `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, $2, $3, $4)`,
            [movId, metodoPago === 'qr' ? 'qr' : 'efectivo', montoValidado, referenciaQr]
        );
        return movId;
    });
}

// Inyección / Reposición de efectivo a la caja (ej. cambio o sencillo provisto por administrador o dueño)
async function registrarIngresoEfectivo(cajaId, monto, motivo, usuarioId = null) {
    if (await sedeOperacion(usuarioId)) await exigirTurno(cajaId, usuarioId);
    const montoValidado = validarMontoMovimiento(monto, 'El monto a ingresar');

    if (!motivo || String(motivo).trim() === '') {
        throw new Error('Debes indicar el motivo de la reposición de efectivo (ej. Aporte de sencillo para cambio).');
    }

    if (usuarioId === null || usuarioId === undefined || usuarioId === '') {
        throw new Error('El usuario que registra el ingreso de efectivo es obligatorio.');
    }

    const descripcionFinal = `[REPOSICIÓN DE EFECTIVO] ${String(motivo).trim()}`;
    return await enTransaccion(async () => {
        const ejecutor = await obtenerUsuarioPorId(usuarioId);
        if (!ejecutor) {
            throw new Error('El usuario que intenta registrar el ingreso no existe o está inactivo.');
        }

        const caja = await getQuery(`SELECT id, usuario_id, estado FROM cajas WHERE id = $1 FOR NO KEY UPDATE`, [cajaId]);
        if (!caja) {
            throw new Error('La caja indicada no existe.');
        }
        if (caja.estado !== 'abierta') {
            throw new Error('No se puede ingresar efectivo porque la caja no está abierta.');
        }
        if (Number(caja.usuario_id) !== Number(ejecutor.id) && !esRolAdministrativo(ejecutor.rol)) {
            throw new Error('Permiso denegado: solo el cajero titular o un Administrador puede ingresar efectivo en este turno.');
        }

        const configNegocio = await obtenerConfiguracionParaMovimiento();
        const regimenSnapshot = configNegocio?.regimen_tributario === 'regimen_general'
            ? 'regimen_general'
            : 'simplificado_control_interno';

        const res = await runQuery(
            `INSERT INTO movimientos (
                caja_id, usuario_id, tipo, categoria_contable,
                subtotal_bruto, descuento_total, monto,
                metodo_pago, monto_efectivo, monto_qr,
                monto_recibido, cambio, tipo_comprobante,
                regimen_tributario, iva_porcentaje, it_porcentaje, iva_monto, it_monto,
                descripcion, estado
             )
             VALUES ($1, $2, 'ingreso', 'aporte_cambio', $3, 0, $4, 'efectivo', $5, 0, $6, 0, 'recibo', $7, 0, 0, 0, 0, $8, 'completado') RETURNING id`,
            [cajaId, ejecutor.id, montoValidado, montoValidado, montoValidado, montoValidado, regimenSnapshot, descripcionFinal]
        );
        const movId = res.lastID;
        await runQuery(
            `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, 'efectivo', $2, NULL)`,
            [movId, montoValidado]
        );
        return movId;
    });
}

// Anular movimiento con reversión atómica de stock e insumos
async function anularMovimientoConPermiso(adminId, movimientoId, motivoAnulacion) {
    const sede = await sedeOperacion(adminId, true);
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo el administrador puede anular movimientos.');
    }

    if (!motivoAnulacion || String(motivoAnulacion).trim().length < 3) {
        throw new Error('Debes ingresar un motivo descriptivo y justificado para realizar la anulación.');
    }

    const motivoLimpio = String(motivoAnulacion).trim();

    return await enTransaccion(async () => {
        const mov = await getQuery(`SELECT * FROM movimientos WHERE id = $1 FOR NO KEY UPDATE`, [movimientoId]);
        if (!mov) throw new Error('Movimiento no encontrado.');
        if (sede?.operativa && (mov.tipo_comprobante === 'factura' ||
            await getQuery('SELECT FROM propinas WHERE venta_id = $1', [movimientoId]))) throw denegar();
        if (mov.estado === 'anulado') throw new Error('Este movimiento ya fue anulado.');
        if (mov.categoria_contable === 'devolucion' ||
            await getQuery('SELECT 1 FROM devoluciones WHERE venta_id = $1 LIMIT 1', [movimientoId])) {
            throw new Error('No se puede anular una devolución ni una venta con devoluciones.');
        }

        const caja = await getQuery(`SELECT id, estado FROM cajas WHERE id = $1 FOR NO KEY UPDATE`, [mov.caja_id]);
        if (!caja) {
            throw new Error('La caja asociada al movimiento no existe.');
        }
        if (caja.estado !== 'abierta') {
            throw new Error('No se puede anular un movimiento de una caja cerrada. Reabre la caja primero.');
        }
        await verificarAnulacionPropina(movimientoId);

        const detalles = await allQuery(
            `SELECT d.*, p.tipo_inventario
             FROM detalle_movimientos d
             INNER JOIN productos p ON d.producto_id = p.id
             WHERE d.movimiento_id = $1`,
            [movimientoId]
        );

        const consumosInsumos = await allQuery(
            `SELECT id, insumo_id, cantidad, costo_unitario,
                    COALESCE(monto_total_compra, ROUND(cantidad::text::numeric * costo_unitario::numeric, 2)) AS valor_consumido
             FROM movimientos_insumos
             WHERE movimiento_id = $1 AND tipo = 'consumo_venta'
             ORDER BY insumo_id, id`,
            [movimientoId]
        );
        const requiereInsumos = detalles.some((det) => det.tipo_inventario === 'receta');
        const comboConReceta = await getQuery(
            `SELECT EXISTS (
                SELECT 1 FROM detalle_movimientos d
                JOIN detalle_movimientos_combos dmc ON dmc.detalle_movimiento_id = d.id
                JOIN productos p ON p.id = dmc.componente_producto_id
                WHERE d.movimiento_id = $1 AND p.tipo_inventario = 'receta'
             ) AS existe`,
            [movimientoId]
        );
        if ((requiereInsumos || comboConReceta?.existe) && consumosInsumos.length === 0) {
            throw new Error('No se puede anular: faltan movimientos de consumo de insumos del ticket.');
        }

        for (const det of detalles) {
            if (det.tipo_inventario === 'combo') {
                await runQuery(
                    `UPDATE productos
                     SET limite_unidades_restante = ${redondearStock('limite_unidades_restante + $1')}
                     WHERE id = $2 AND limite_maximo_activo = 1`,
                    [det.cantidad, det.producto_id]
                );
            }
        }

        for (const cons of consumosInsumos) {
            await runQuery(
                `UPDATE insumos SET stock_actual = ${redondearStock('stock_actual + $1')} WHERE id = $2`,
                [cons.cantidad, cons.insumo_id]
            );
            const insAct = await getQuery(`SELECT stock_actual, costo_por_unidad FROM insumos WHERE id = $1`, [cons.insumo_id]);
            await runQuery(
                `INSERT INTO movimientos_insumos (
                    insumo_id, movimiento_id, usuario_id, tipo, cantidad, stock_resultante,
                    costo_unitario, costo_promedio_resultante, monto_total_compra, motivo
                 ) VALUES ($1, $2, $3, 'reingreso_anulacion', $4, $5, $6, $7, $8, $9)`,
                [
                    cons.insumo_id,
                    movimientoId,
                    ejecutor.id,
                    cons.cantidad,
                    Number(insAct?.stock_actual || 0),
                    cons.costo_unitario,
                    Number(insAct?.costo_por_unidad ?? cons.costo_unitario),
                    cons.valor_consumido,
                    `Anulación Ticket #${movimientoId}: ${motivoLimpio}`
                ]
            );
            if (!sede?.operativa) await sincronizarAvisoStock(cons.insumo_id, 'anulacion');
        }

        await runQuery(`SELECT set_config('app.actor_id', $1, true)`, [String(ejecutor.id)]);
        await runQuery(
            `UPDATE movimientos
             SET estado = 'anulado',
                 anulado_por = $1,
                 fecha_anulacion = CURRENT_TIMESTAMP,
                 motivo_anulacion = $2
             WHERE id = $3`,
            [ejecutor.id, motivoLimpio, movimientoId]
        );
        return true;
    });
}

async function obtenerMovimientosCaja(cajaId) {
    const sede = await sedeOperacion();
    await exigirTurno(cajaId);
    return await allQuery(
        `SELECT m.*, sf.estado AS estado_emision, sf.url_comprobante,
                sf.iva_proveedor, sf.iva_diferencia, sf.ultimo_error AS error_fiscal,
                ${fechaLocal('m.fecha_hora')} as fecha_hora,
                m.fecha_hora as created_at,
                ${fechaLocal('m.fecha_anulacion')} as fecha_anulacion,
                u.nombre as usuario_nombre,
                ua.nombre as anulado_por_nombre
         FROM movimientos m
         LEFT JOIN solicitudes_fiscales sf ON sf.movimiento_id = m.id
         LEFT JOIN usuarios u ON m.usuario_id = u.id
         LEFT JOIN usuarios ua ON m.anulado_por = ua.id
         WHERE m.caja_id = $1 ${sede?.rol === 'user' ? 'AND m.usuario_id = $2' : ''}
         ORDER BY m.id DESC`,
        sede?.rol === 'user' ? [cajaId, sede.usuarioId] : [cajaId]
    );
}

/**
 * La identidad fiscal la asigna el proveedor externo, nunca una secuencia local.
 */
async function consultarNumeroFactura() {
    return null;
}

// Punto de entrada para el emisor fiscal futuro. El número ingresado durante
// el cobro sigue siendo provisional hasta que el emisor entregue los tres datos.
async function confirmarFacturaEmitida(movimientoId, { fiscalAmbito, nroFactura, cufAutorizacion }, actorId = null) {
    await exigirSedeUnica();
    const datos = [fiscalAmbito, nroFactura, cufAutorizacion].map((valor) => String(valor ?? '').trim());
    if (datos.some((valor) => !valor || valor === '0')) {
        throw new Error('La confirmación fiscal requiere ámbito, número y CUF válidos del emisor.');
    }
    const id = Number(movimientoId);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Movimiento inválido para confirmación fiscal.');

    return enTransaccion(async () => {
        if (actorId != null) {
            const actor = Number(actorId);
            if (!Number.isSafeInteger(actor) || actor < 1) throw new Error('Actor inválido para confirmación fiscal.');
            await runQuery("SELECT set_config('app.actor_id', $1, true)", [String(actor)]);
        }
        await runQuery("SELECT set_config('app.audit_reason', 'Identidad confirmada por el emisor fiscal', true)");
        const actualizado = await getQuery(`
            UPDATE movimientos SET fiscal_ambito = $2, nro_factura = $3, cuf_autorizacion = $4
            WHERE id = $1 AND tipo = 'ingreso' AND tipo_comprobante = 'factura' AND estado = 'completado'
              AND NOT (fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
                  AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
                  AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0'))
            RETURNING id, fiscal_ambito, nro_factura, cuf_autorizacion
        `, [id, ...datos]);
        if (!actualizado) throw new Error('La venta no está pendiente de confirmación fiscal.');
        return actualizado;
    });
}

async function obtenerSiguienteNumeroFactura() {
    return await consultarNumeroFactura();
}

module.exports = {
    acreditarPendiente,
    cotizarLineasVenta,
    planificarVenta,
    validarDisponibilidadVenta,
    registrarVentaDivision,
    buscarVentaRepetida,
    registrarVenta: registrarVentaCompleta,
    solicitarAutorizacionDescuento,
    registrarVentaCompleta,
    registrarEgreso,
    registrarIngresoEfectivo,
    anularMovimientoConPermiso,
    obtenerMovimientosCaja,
    confirmarFacturaEmitida,
    obtenerSiguienteNumeroFactura
};
