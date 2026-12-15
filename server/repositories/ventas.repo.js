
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
    redondear2,
    numeroPositivo,
    numeroNoNegativo
} = require('./db');
const { randomUUID } = require('node:crypto');
const { obtenerUsuarioPorId, esRolAdministrativo } = require('./auth.repo');
const { validarFormatoFechaYYYYMMDD } = require('../domain/fechas');
const { agruparItemsVenta, validarVigenciaCombo, planificarLineaConsumo } = require('../domain/consumo');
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

async function validarDisponibilidadVenta(consumoAcumuladoInsumos, itemsProcesados, origenOffline = false) {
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
            const restante = Math.max(0, Math.floor(pCombo?.limite_unidades_restante ?? 0));
            if (restante < it.cantidad) {
                throw new Error(`Límite de venta alcanzado para la promoción "${pCombo.nombre}". Quedan solo ${restante} combos disponibles.`);
            }
        }
    }
}

function calcularCobroVenta({ subtotalBruto, opcionesExtra, operador, metodoPago, montoRecibido, cambioEntregado, canalVenta }) {
    // Calcular descuentos y total a pagar
    const descuentoTotal = opcionesExtra?.descuentoTotal !== undefined
        ? redondear2(numeroNoNegativo(opcionesExtra.descuentoTotal, 'El descuento total'))
        : (opcionesExtra?.descuento !== undefined
            ? redondear2(numeroNoNegativo(opcionesExtra.descuento, 'El descuento'))
            : 0);
    if (descuentoTotal > subtotalBruto) {
        throw new Error(`El descuento (Bs ${descuentoTotal}) no puede superar el subtotal de la venta (Bs ${subtotalBruto}).`);
    }
    if (!esRolAdministrativo(operador.rol) && descuentoTotal > 0) {
        const maxPermitido = redondear2(subtotalBruto * 0.15);
        if (descuentoTotal > maxPermitido) {
            throw new Error(`Permiso denegado: como cajero no puedes aplicar más del 15% de descuento (Bs ${maxPermitido.toFixed(2)} máximo) sin autorización administrativa.`);
        }
    }
    const montoNeto = redondear2(subtotalBruto - descuentoTotal);

    // Validar método de pago y montos según desglose
    let montoEfectivo = 0;
    let montoQr = 0;
    let referenciaQr = opcionesExtra?.referenciaQr && String(opcionesExtra.referenciaQr).trim() !== ''
        ? String(opcionesExtra.referenciaQr).trim()
        : null;
    let recibidoEfectivo = null;
    let cambioCalculado = 0;

    if (metodoPago === 'efectivo') {
        montoEfectivo = montoNeto;
        recibidoEfectivo = montoRecibido !== null && montoRecibido !== undefined && montoRecibido !== ''
            ? redondear2(numeroNoNegativo(montoRecibido, 'El monto recibido en efectivo'))
            : montoNeto;
        if (recibidoEfectivo < montoNeto) {
            throw new Error(`El efectivo recibido (Bs ${recibidoEfectivo.toFixed(2)}) es menor al total a cobrar (Bs ${montoNeto.toFixed(2)}).`);
        }
        cambioCalculado = redondear2(recibidoEfectivo - montoNeto);
        if (cambioEntregado !== null && cambioEntregado !== undefined && cambioEntregado !== '') {
            const cambioFront = redondear2(Number(cambioEntregado));
            if (Math.abs(cambioFront - cambioCalculado) > 0.05) {
                console.warn(`[Venta] Diferencia en cálculo de cambio. Esperado: ${cambioCalculado}, Recibido front: ${cambioFront}`);
            }
        }
    } else if (metodoPago === 'qr') {
        montoQr = montoNeto;
        recibidoEfectivo = null;
        cambioCalculado = 0;
    } else if (metodoPago === 'pedidos_ya' || metodoPago === 'yango') {
        montoEfectivo = 0;
        montoQr = 0;
        recibidoEfectivo = null;
        cambioCalculado = 0;
        if (!canalVenta || canalVenta === 'local') {
            canalVenta = metodoPago;
        }
    } else if (metodoPago === 'mixto') {
        let desgloses = Array.isArray(opcionesExtra?.pagos) ? opcionesExtra.pagos : [];
        if (desgloses.length === 0 && (opcionesExtra?.montoEfectivo !== undefined || opcionesExtra?.montoQr !== undefined)) {
            desgloses = [
                {
                    metodo: 'efectivo',
                    monto: opcionesExtra?.montoEfectivo !== undefined ? Number(opcionesExtra.montoEfectivo) : 0,
                    recibido: montoRecibido !== null && montoRecibido !== undefined ? Number(montoRecibido) : (opcionesExtra?.montoEfectivo || 0)
                },
                {
                    metodo: 'qr',
                    monto: opcionesExtra?.montoQr !== undefined ? Number(opcionesExtra.montoQr) : 0,
                    referencia: opcionesExtra?.referenciaQr || null
                }
            ];
        }

        const pagoEf = desgloses.find((p) => p && p.metodo === 'efectivo');
        const pagoQr = desgloses.find((p) => p && p.metodo === 'qr');

        montoEfectivo = pagoEf ? redondear2(numeroNoNegativo(pagoEf.monto, 'La porción en efectivo')) : 0;
        montoQr = pagoQr ? redondear2(numeroNoNegativo(pagoQr.monto, 'La porción en QR')) : 0;
        if (pagoQr?.referencia) {
            referenciaQr = String(pagoQr.referencia).trim();
        }

        const sumaPartes = redondear2(montoEfectivo + montoQr);
        if (Math.abs(sumaPartes - montoNeto) > 0.0001) {
            throw new Error(`En pago mixto, la suma de Efectivo (Bs ${montoEfectivo.toFixed(2)}) y QR (Bs ${montoQr.toFixed(2)}) debe ser exactamente igual al monto neto a cobrar (Bs ${montoNeto.toFixed(2)}). Suma actual: Bs ${sumaPartes.toFixed(2)}`);
        }

        if (pagoEf && pagoEf.recibido !== undefined && pagoEf.recibido !== null && pagoEf.recibido !== '') {
            recibidoEfectivo = redondear2(numeroNoNegativo(pagoEf.recibido, 'El efectivo recibido en pago mixto'));
            if (recibidoEfectivo < montoEfectivo) {
                throw new Error(`El efectivo recibido (Bs ${recibidoEfectivo.toFixed(2)}) es menor a la porción de efectivo acordada (Bs ${montoEfectivo.toFixed(2)}).`);
            }
            cambioCalculado = redondear2(recibidoEfectivo - montoEfectivo);
        } else {
            recibidoEfectivo = montoEfectivo;
            cambioCalculado = 0;
        }
    }

    return { descuentoTotal, montoNeto, montoEfectivo, montoQr, referenciaQr, recibidoEfectivo, cambioCalculado, canalVenta };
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
        if (montoEfectivo > 0) {
            await runQuery(
                `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, 'efectivo', $2, NULL)`,
                [movimientoId, montoEfectivo]
            );
        }
        if (montoQr > 0) {
            await runQuery(
                `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, 'qr', $2, $3)`,
                [movimientoId, montoQr, referenciaQr]
            );
        }
        if (montoEfectivo === 0 && montoQr === 0) {
            await runQuery(
                `INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, referencia) VALUES ($1, 'efectivo', 0, NULL)`,
                [movimientoId]
            );
        }
    }
}

async function persistirDetalleVenta(movimientoId, itemsProcesados) {
    // Insertar líneas de venta (detalle_movimientos), modificadores y componentes de combo
    for (const it of itemsProcesados) {
        const resDet = await runQuery(
            `INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [movimientoId, it.productoId, it.cantidad, it.precioUnitario, it.costoUnitario, it.subtotal]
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
                redondear2(req.cantidadTotalRequerida * req.costoUnitario),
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
    }
    return { stockInsuficiente };
}

async function prepararLineasVenta(mapaItemsAgrupados) {
    let subtotalBruto = 0;
    const itemsProcesados = [];
    let consumoAcumuladoInsumos = {};

    for (const itemAgrupado of mapaItemsAgrupados.values()) {
        const { productoId: prodId, modificadoresIds } = itemAgrupado;
        const prod = await getQuery(`SELECT * FROM productos WHERE id = $1 AND activo = 1`, [prodId]);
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
                `SELECT o.*, g.nombre as grupo_nombre, g.tipo_seleccion, g.es_obligatorio,
                        i.nombre as insumo_nombre, i.stock_actual as insumo_stock, i.costo_por_unidad as insumo_costo, i.unidad_medida as insumo_unidad,
                        ir.costo_por_unidad as insumo_reemplazado_costo, ir.nombre as insumo_reemplazado_nombre
                 FROM modificadores_opciones o
                 INNER JOIN grupos_modificadores g ON o.grupo_id = g.id
                 LEFT JOIN insumos i ON o.insumo_id = i.id
                 LEFT JOIN insumos ir ON o.insumo_reemplazado_id = ir.id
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
        }, { consumoAcumuladoInsumos });
        consumoAcumuladoInsumos = plan.consumoAcumuladoInsumos;
        subtotalBruto = redondear2(subtotalBruto + plan.lineaProcesada.subtotal);
        itemsProcesados.push(plan.lineaProcesada);
    }

    return { subtotalBruto, itemsProcesados, consumoAcumuladoInsumos };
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

async function buscarVentaRepetida(claveVenta, usuarioId, cajaId) {
    if (claveVenta) {
        await runQuery('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [claveVenta]);
        const existente = await getQuery(`SELECT id, usuario_id, caja_id, monto, metodo_pago, monto_efectivo, monto_qr,
            cambio, tipo_comprobante, nro_factura FROM movimientos WHERE clave_venta = $1`, [claveVenta]);
        if (existente && (String(existente.usuario_id) !== String(usuarioId) || String(existente.caja_id) !== String(cajaId))) {
            throw new Error('La clave de venta no corresponde al operador y turno indicados.');
        }
        if (existente) return {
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
    const operador = await obtenerUsuarioPorId(usuarioId);
    if (!operador) {
        throw new Error('El usuario que intenta registrar la venta no existe o está inactivo.');
    }

    // Verificar que la caja exista, esté abierta y quien vende sea el dueño de la caja o un administrador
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
        throw new Error('No se puede registrar una venta porque la caja no está abierta.');
    }
    if (Number(caja.usuario_id) !== Number(operador.id) && !esRolAdministrativo(operador.rol)) {
        throw new Error('Permiso denegado: solo el cajero titular de la caja abierta o un Administrador puede registrar ventas en este turno.');
    }

    return { operador, caja };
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
    const origenOffline = opcionesExtra?.origen_offline === true;
    const fechaVenta = origenOffline ? (opcionesExtra?.created_at || null) : null;
    if (origenOffline && !claveVenta) throw new Error('La venta offline requiere una clave de venta.');
    if (origenOffline && (typeof fechaVenta !== 'string' || !Number.isFinite(Date.parse(fechaVenta)))) {
        throw new Error('La fecha de creación de la venta offline no es válida.');
    }

    return await enTransaccion(async () => {
        const ventaRepetida = await buscarVentaRepetida(claveVenta, usuarioId, cajaId);
        if (ventaRepetida) return ventaRepetida;

        const { operador, caja } = await validarOperadorYCajaVenta(usuarioId, cajaId);

        const { subtotalBruto, itemsProcesados, consumoAcumuladoInsumos } = await prepararLineasVenta(mapaItemsAgrupados);

        await validarDisponibilidadVenta(consumoAcumuladoInsumos, itemsProcesados, origenOffline);

        const {
            descuentoTotal, montoNeto, montoEfectivo, montoQr, referenciaQr,
            recibidoEfectivo, cambioCalculado, canalVenta: canalVentaCobro
        } = calcularCobroVenta({
            subtotalBruto, opcionesExtra, operador, metodoPago, montoRecibido, cambioEntregado, canalVenta: canalVentaInicial
        });
        if (origenOffline && (
            (opcionesExtra.montoQr != null && redondear2(Number(opcionesExtra.montoQr)) !== montoQr) ||
            (opcionesExtra.montoEfectivo != null && redondear2(Number(opcionesExtra.montoEfectivo)) !== montoEfectivo)
        )) {
            throw new Error('El importe cobrado sin conexión difiere del catálogo vigente. Revisa el ticket original.');
        }
        const canalVenta = canalVentaCobro;
        const { datosEntrega, referenciaExterna } = prepararDatosCanalVenta(
            canalVenta,
            datosEntregaParam ?? opcionesExtra?.datosEntrega ?? opcionesExtra?.datos_entrega ?? null,
            referenciaExternaParam ?? opcionesExtra?.referenciaExterna ?? opcionesExtra?.referencia_externa ?? null
        );

        const {
            configNegocio, tipoComprobante, conFactura, clienteNitCi, clienteRazonSocial,
            nroFactura, tipoDocumento, motivoExcepcion, snapshotFiscal
        } = await prepararDatosFiscalesVenta({ opcionesExtra, montoNeto, operador, caja });

        const movimientoId = await persistirCabeceraVenta({
            cajaId, operador, subtotalBruto, descuentoTotal, montoNeto, metodoPago,
            montoEfectivo, montoQr, referenciaQr, recibidoEfectivo, cambioCalculado,
            snapshotFiscal, nroFactura, clienteNitCi, clienteRazonSocial, tipoDocumento,
            opcionesExtra, motivoExcepcion, configNegocio, descripcion, canalVenta,
            datosEntrega, referenciaExterna, claveVenta, conFactura, origenOffline, fechaVenta
        });

        await persistirPagosVenta({
            movimientoId, metodoPago, montoEfectivo, montoQr, referenciaQr,
            canalVenta, montoNeto, referenciaExterna
        });

        await persistirDetalleVenta(movimientoId, itemsProcesados);

        const { stockInsuficiente } = await descontarStockYRegistrarConsumo(movimientoId, operador, consumoAcumuladoInsumos, origenOffline);

        return {
            movimientoId,
            claveVenta,
            subtotalBruto,
            descuentoTotal,
            montoTotal: montoNeto,
            metodoPago,
            montoEfectivo,
            montoQr,
            recibido: recibidoEfectivo,
            cambio: cambioCalculado,
            tipoComprobante,
            nroFactura,
            canalVenta,
            datosEntrega,
            referenciaExterna,
            stockInsuficiente,
            items: itemsProcesados
        };
    });
}

async function registrarEgreso(cajaId, monto, descripcion, metodoPago = 'efectivo', usuarioId = null, opcionesFiscales = {}) {
    const montoValidado = redondear2(numeroPositivo(monto, 'El monto del egreso'));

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
    const montoValidado = redondear2(numeroPositivo(monto, 'El monto a ingresar'));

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
        if (mov.estado === 'anulado') throw new Error('Este movimiento ya fue anulado.');

        const caja = await getQuery(`SELECT id, estado FROM cajas WHERE id = $1 FOR NO KEY UPDATE`, [mov.caja_id]);
        if (!caja) {
            throw new Error('La caja asociada al movimiento no existe.');
        }
        if (caja.estado !== 'abierta') {
            throw new Error('No se puede anular un movimiento de una caja cerrada. Reabre la caja primero.');
        }

        const detalles = await allQuery(
            `SELECT d.*, p.tipo_inventario
             FROM detalle_movimientos d
             INNER JOIN productos p ON d.producto_id = p.id
             WHERE d.movimiento_id = $1`,
            [movimientoId]
        );

        const consumosInsumos = await allQuery(
            `SELECT id, insumo_id, cantidad, costo_unitario
             FROM movimientos_insumos
             WHERE movimiento_id = $1 AND tipo = 'consumo_venta'`,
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
                    redondear2(cons.cantidad * cons.costo_unitario),
                    `Anulación Ticket #${movimientoId}: ${motivoLimpio}`
                ]
            );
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
         WHERE m.caja_id = $1
         ORDER BY m.id DESC`,
        [cajaId]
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
    registrarVenta: registrarVentaCompleta,
    registrarVentaCompleta,
    registrarEgreso,
    registrarIngresoEfectivo,
    anularMovimientoConPermiso,
    obtenerMovimientosCaja,
    confirmarFacturaEmitida,
    obtenerSiguienteNumeroFactura
};
