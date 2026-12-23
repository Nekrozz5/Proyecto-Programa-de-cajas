/** Construcción de los libros Excel a partir de datos preparados por reportes.repo. */
const ExcelJS = require('exceljs');
const { agregarHojasServicios } = require('./servicios');
const { protegerEfectivoHistorico } = require('../domain/cobro-comercial');
const { redondear2 } = require('../repositories/db');
const { bolivianosACentavos, centavosABolivianos, sumarCentavos, restarCentavos, proporcionRedondeadaCentavos } = require('../../lib/dinero');

const centavos = (importe) => bolivianosACentavos(importe, { permitirNegativos: true });
const sumarImportes = (a, b) => centavosABolivianos(sumarCentavos(centavos(a), centavos(b)));
const restarImportes = (a, b) => centavosABolivianos(restarCentavos(centavos(a), centavos(b)));
const margenPorcentaje = (ganancia, ingreso) => ingreso > 0
    ? proporcionRedondeadaCentavos(centavos(ganancia), 10000, centavos(ingreso)) / 100 : 0;

const ZONA_REPORTES = 'America/La_Paz';

function informarCobertura(hoja, movimientos, detalles) {
    // Cada cabecera cuenta una vez, aunque tenga varios pagos o líneas. Las devoluciones son egresos.
    const ventas = movimientos.filter(m => m.estado === 'completado' && m.tipo === 'ingreso' && m.categoria_contable === 'venta');
    const conDetalle = new Set(detalles.map(d => String(d.movimiento_id)));
    const excluidas = ventas.filter(v => !conDetalle.has(String(v.id)));
    // Los adjuntos guardados antes de esta medición no distinguen pagos de importes de respaldo.
    const pagosMedibles = ventas.every(v => v.pagos_registrados != null);
    const sinConciliar = pagosMedibles && ventas.filter(v => centavos(v.pagos_registrados) !== centavos(v.monto)).length;
    if (!sinConciliar && !excluidas.length) return;

    const sumar = (filas, campo) => filas.reduce((suma, fila) => sumarImportes(suma, fila[campo]), 0);
    const total = sumar(ventas, 'monto');
    const titulo = hoja.addRow(['COBERTURA DE VENTAS', 'Desglose incompleto']);
    titulo.font = { bold: true };
    hoja.addRow(['Tickets de venta completados', ventas.length]);
    hoja.addRow(['Ventas antes de devoluciones (Bs)', total]);
    if (pagosMedibles) {
        const pagos = sumar(ventas, 'pagos_registrados');
        hoja.addRow(['Pagos registrados de esas ventas (Bs)', pagos]);
        hoja.addRow(['Tickets con pagos sin conciliar', sinConciliar]);
        hoja.addRow(['Diferencia ventas menos pagos (Bs)', restarImportes(total, pagos)]);
        if (sinConciliar) hoja.addRow(['Importes por medio de pago', 'Pueden usar la cabecera']);
    }
    if (excluidas.length) {
        hoja.addRow(['Tickets excluidos del detalle por producto', excluidas.length]);
        hoja.addRow(['Ventas excluidas del detalle (Bs)', sumar(excluidas, 'monto')]);
        hoja.addRow(['CMV excluido del detalle (Bs)', sumar(excluidas, 'costo_cmv')]);
        hoja.addRow(['Totales de detalle y rentabilidad', 'Incluyen los excluidos']);
    }
}

async function generarReporteExcelDesdeDatos({
    mesesServicios = [], margen,
    negocio, usuarioGenerador, periodoTexto, movimientos, cajas, detallesVentas,
    rentabilidadPorProducto, comprasYMermasInsumos, kardexCronologicoInsumos, insumosKardex, comprasRCV = [], pendientesRCV = []
}) {
    const ivaPorc = Number(negocio?.iva_porcentaje ?? 13);
    const itPorc = Number(negocio?.it_porcentaje ?? 3);
    const workbook = new ExcelJS.Workbook();
    workbook.creator = `Sistema POS - ${negocio?.nombre_negocio || 'Mi Negocio'}`;
    workbook.lastModifiedBy = usuarioGenerador;
    workbook.created = new Date();
    workbook.modified = new Date();

    const estiloCabecera = (fila, colorHex = 'FF1E293B') => {
        fila.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        fila.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colorHex } };
        fila.alignment = { vertical: 'middle', horizontal: 'center' };
    };

    const estiloTotales = (fila) => {
        fila.font = { bold: true, color: { argb: 'FF0F172A' } };
        fila.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    };

    // =========================================================================
    // HOJA 1: MOVIMIENTOS Y LIBRO DE VENTAS / EGRESOS
    // =========================================================================
    const hojaMov = workbook.addWorksheet('Movimientos');
    hojaMov.columns = [
        { header: 'ID', key: 'id', width: 10 },
        { header: 'N° Turno', key: 'caja_id', width: 11 },
        { header: 'Estación / Caja', key: 'caja_nombre', width: 20 },
        { header: 'Fecha y Hora', key: 'fecha_hora', width: 20 },
        { header: 'Operador', key: 'operador', width: 16 },
        { header: 'Tipo', key: 'tipo', width: 11 },
        { header: 'Categoría Contable', key: 'categoria_contable', width: 18 },
        { header: 'Método Pago', key: 'metodo_pago', width: 14 },
        { header: 'Comprobante', key: 'tipo_comprobante', width: 13 },
        { header: 'N° Factura', key: 'nro_factura', width: 14 },
        { header: 'NIT / CI', key: 'cliente_nit_ci', width: 15 },
        { header: 'Razón Social / Proveedor', key: 'cliente_razon_social', width: 24 },
        { header: 'Subtotal (Bs)', key: 'subtotal_bruto', width: 14 },
        { header: 'Descuento (Bs)', key: 'descuento_total', width: 14 },
        { header: 'Monto Total (Bs)', key: 'monto', width: 16 },
        { header: 'Efectivo (Bs)', key: 'monto_efectivo', width: 14 },
        { header: 'QR (Bs)', key: 'monto_qr', width: 14 },
        { header: 'Referencia QR', key: 'referencia_qr', width: 16 },
        { header: 'Recibido (Bs)', key: 'monto_recibido', width: 14 },
        { header: 'Cambio (Bs)', key: 'cambio', width: 13 },
        { header: 'Costo CMV (Bs)', key: 'costo_cmv', width: 15 },
        { header: 'Utilidad Bruta (Bs)', key: 'utilidad_bruta', width: 17 },
        { header: 'IVA (Bs)', key: 'iva_monto', width: 13 },
        { header: 'IT (Bs)', key: 'it_monto', width: 13 },
        { header: 'Régimen Snapshot', key: 'regimen_tributario', width: 18 },
        { header: 'Estado', key: 'estado', width: 13 },
        { header: 'Anulado Por', key: 'anulado_por_nombre', width: 15 },
        { header: 'Fecha Anulación', key: 'fecha_anulacion', width: 19 },
        { header: 'Motivo Anulación', key: 'motivo_anulacion', width: 24 },
        { header: 'Descripción', key: 'descripcion', width: 34 }
    ];
    estiloCabecera(hojaMov.getRow(1));

    let sumSubtotalVentas = 0;
    let sumDescuentoVentas = 0;
    let sumMontoVentas = 0;
    let sumEfectivoVentas = 0;
    let sumQrVentas = 0;
    let sumCostoVentas = 0;
    let sumUtilidadVentas = 0;
    let sumEgresos = 0;
    let sumDevoluciones = 0;
    let efectivoDevuelto = 0;
    let qrDevuelto = 0;
    let sumGastosOperativos = 0;
    let sumAportesCambio = 0;
    let sumIvaVentas = 0;
    let sumItVentas = 0;
    let sumCfIvaEgresos = 0;

    for (const movimiento of movimientos) {
        const m = protegerEfectivoHistorico(movimiento);
        const esCompletado = m.estado === 'completado';
        const esVenta = m.tipo === 'ingreso' && m.categoria_contable === 'venta';
        const esVentaCompletada = esCompletado && esVenta;
        const montoNum = Number(m.monto || 0);
        const subtotalNum = Number(m.subtotal_bruto || m.monto || 0);
        const descNum = Number(m.descuento_total || 0);
        const efNum = Number(m.monto_efectivo || 0);
        const qrNum = Number(m.monto_qr || 0);
        const esDevolucion = esCompletado && m.categoria_contable === 'devolucion';
        const costoNum = esVentaCompletada || esDevolucion ? redondear2(m.costo_cmv) : 0;
        const utilidadNum = esVentaCompletada || esDevolucion ? restarImportes(esDevolucion ? -montoNum : montoNum, costoNum) : 0;

        const tieneSnapshot = m.regimen_tributario !== null && m.regimen_tributario !== undefined;
        let ivaNum = 0;
        let itNum = 0;
        if (esCompletado) {
            if (tieneSnapshot) {
                ivaNum = redondear2(m.iva_monto || 0);
                itNum = redondear2(m.it_monto || 0);
            } else if (m.tipo_comprobante === 'factura') {
                ivaNum = redondear2(montoNum * (ivaPorc / 100));
                itNum = esVenta ? redondear2(montoNum * (itPorc / 100)) : 0;
            }
        }

        if (esVentaCompletada || esDevolucion) {
            const signo = esDevolucion ? -1 : 1;
            sumSubtotalVentas = sumarImportes(sumSubtotalVentas, signo * subtotalNum);
            sumDescuentoVentas = sumarImportes(sumDescuentoVentas, signo * descNum);
            sumMontoVentas = sumarImportes(sumMontoVentas, signo * montoNum);
            sumEfectivoVentas = sumarImportes(sumEfectivoVentas, signo * efNum);
            sumQrVentas = sumarImportes(sumQrVentas, signo * qrNum);
            if (esDevolucion) {
                sumDevoluciones = sumarImportes(sumDevoluciones, montoNum);
                efectivoDevuelto = sumarImportes(efectivoDevuelto, efNum);
                qrDevuelto = sumarImportes(qrDevuelto, qrNum);
            }
            sumCostoVentas = sumarImportes(sumCostoVentas, costoNum);
            sumUtilidadVentas = sumarImportes(sumUtilidadVentas, utilidadNum);
            sumIvaVentas = redondear2(sumIvaVentas + ivaNum);
            sumItVentas = redondear2(sumItVentas + itNum);
        }
        if (esCompletado && m.tipo === 'egreso') {
            sumEgresos = sumarImportes(sumEgresos, montoNum);
            if (m.categoria_contable === 'gasto_operativo') sumGastosOperativos = sumarImportes(sumGastosOperativos, montoNum);
        } else if (esCompletado && m.tipo === 'ingreso' && m.categoria_contable === 'aporte_cambio') {
            sumAportesCambio = redondear2(sumAportesCambio + montoNum);
        }

        hojaMov.addRow({
            id: Number(m.id),
            caja_id: Number(m.caja_id),
            caja_nombre: m.caja_nombre || 'Caja Principal',
            fecha_hora: m.fecha_hora,
            operador: m.operador,
            tipo: m.tipo,
            categoria_contable: m.categoria_contable,
            metodo_pago: m.metodo_pago,
            tipo_comprobante: m.tipo_comprobante,
            nro_factura: m.nro_factura || '—',
            cliente_nit_ci: m.cliente_nit_ci || '—',
            cliente_razon_social: m.cliente_razon_social || '—',
            subtotal_bruto: subtotalNum,
            descuento_total: descNum,
            monto: montoNum,
            monto_efectivo: efNum,
            monto_qr: qrNum,
            referencia_qr: m.referencia_qr || '—',
            monto_recibido: m.monto_recibido == null ? null : Number(m.monto_recibido),
            cambio: m.cambio == null ? null : Number(m.cambio),
            costo_cmv: costoNum,
            utilidad_bruta: utilidadNum,
            iva_monto: ivaNum,
            it_monto: itNum,
            regimen_tributario: m.regimen_tributario || 'simplificado_control_interno',
            estado: m.estado,
            anulado_por_nombre: m.anulado_por_nombre || '—',
            fecha_anulacion: m.fecha_anulacion || '—',
            motivo_anulacion: m.motivo_anulacion || '—',
            descripcion: m.descripcion || ''
        });
    }

    if (movimientos.length > 0) {
        const filaTotMov = hojaMov.addRow({
            id: 'TOTAL VENTAS',
            caja_nombre: `${movimientos.filter((m) => m.estado === 'completado' && m.tipo === 'ingreso' && m.categoria_contable === 'venta').length} ventas completadas`,
            subtotal_bruto: sumSubtotalVentas,
            descuento_total: sumDescuentoVentas,
            monto: sumMontoVentas,
            monto_efectivo: sumEfectivoVentas,
            monto_qr: sumQrVentas,
            costo_cmv: sumCostoVentas,
            utilidad_bruta: sumUtilidadVentas,
            iva_monto: sumIvaVentas,
            it_monto: sumItVentas
        });
        estiloTotales(filaTotMov);
    }
    ['M', 'N', 'O', 'P', 'Q', 'S', 'T', 'U', 'V', 'W', 'X'].forEach((col) => {
        hojaMov.getColumn(col).numFmt = '#,##0.00';
    });

    // =========================================================================
    // HOJA 2: ARQUEOS Y TURNOS DE CAJA
    // =========================================================================
    const hojaCajas = workbook.addWorksheet('Arqueos de Caja');
    hojaCajas.columns = [
        { header: 'N° Turno', key: 'id', width: 11 },
        { header: 'Estación', key: 'caja_nombre', width: 20 },
        { header: 'Cajero', key: 'cajero', width: 16 },
        { header: 'Apertura', key: 'fecha_apertura', width: 20 },
        { header: 'Cierre', key: 'fecha_cierre', width: 20 },
        { header: 'Estado', key: 'estado', width: 12 },
        { header: 'Monto Inicial (Bs)', key: 'monto_inicial', width: 18 },
        { header: 'Ef. Esperado (Bs)', key: 'efectivo_esperado', width: 18 },
        { header: 'Ef. Real Contado (Bs)', key: 'efectivo_real', width: 20 },
        { header: 'Diferencia Ef. (Bs)', key: 'diferencia_efectivo', width: 19 },
        { header: 'QR Esperado (Bs)', key: 'qr_esperado', width: 18 },
        { header: 'QR Real Banco (Bs)', key: 'qr_real', width: 18 },
        { header: 'Diferencia QR (Bs)', key: 'diferencia_qr', width: 18 },
        { header: 'Reaperturas', key: 'veces_reabierta', width: 13 },
        { header: 'Observaciones de Cierre', key: 'observaciones_cierre', width: 34 }
    ];
    estiloCabecera(hojaCajas.getRow(1), 'FF0369A1');

    for (const c of cajas) {
        hojaCajas.addRow({
            id: Number(c.id),
            caja_nombre: c.caja_nombre || 'Caja Principal',
            cajero: c.cajero,
            fecha_apertura: c.fecha_apertura,
            fecha_cierre: c.fecha_cierre || 'En curso (Abierta)',
            estado: c.estado,
            monto_inicial: Number(c.monto_inicial || 0),
            efectivo_esperado: c.efectivo_esperado !== null ? Number(c.efectivo_esperado) : 0,
            efectivo_real: c.efectivo_real !== null ? Number(c.efectivo_real) : 0,
            diferencia_efectivo: c.diferencia_efectivo !== null ? Number(c.diferencia_efectivo) : 0,
            qr_esperado: c.qr_esperado !== null ? Number(c.qr_esperado) : 0,
            qr_real: c.qr_real == null ? null : Number(c.qr_real),
            diferencia_qr: c.qr_real == null || c.diferencia_qr == null ? null : Number(c.diferencia_qr),
            veces_reabierta: Number(c.veces_reabierta || 0),
            observaciones_cierre: c.observaciones_cierre || '—'
        });
    }
    ['G', 'H', 'I', 'J', 'K', 'L', 'M'].forEach((col) => {
        hojaCajas.getColumn(col).numFmt = '#,##0.00';
    });

    // =========================================================================
    // HOJA 3: DETALLE DE VENTAS (CMV - NIC 2 CPP Y PRORRATEO EXACTO)
    // =========================================================================
    const hojaDet = workbook.addWorksheet('Detalle Ventas (CMV)');
    hojaDet.columns = [
        { header: 'ID Detalle', key: 'detalle_id', width: 12 },
        { header: 'ID Movimiento', key: 'movimiento_id', width: 14 },
        { header: 'N° Turno', key: 'caja_id', width: 11 },
        { header: 'Fecha y Hora', key: 'fecha_hora', width: 20 },
        { header: 'Operador', key: 'operador', width: 16 },
        { header: 'Producto', key: 'producto_nombre', width: 28 },
        { header: 'Categoría', key: 'producto_categoria', width: 18 },
        { header: 'Tipo Inventario', key: 'tipo_inventario', width: 15 },
        { header: 'Modificadores Aplicados', key: 'modificadores_aplicados', width: 28 },
        { header: 'Cantidad', key: 'cantidad', width: 12 },
        { header: 'Precio Unit. (Bs)', key: 'precio_unitario', width: 16 },
        { header: 'Subtotal Bruto (Bs)', key: 'subtotal', width: 18 },
        { header: 'Descuento Prorr. (Bs)', key: 'descuento_prorrateado', width: 20 },
        { header: 'Ingreso Neto (Bs)', key: 'ingreso_neto', width: 17 },
        { header: 'Costo Unit. (Bs)', key: 'costo_unitario', width: 16 },
        { header: 'Costo Total CMV (Bs)', key: 'costo_total', width: 20 },
        { header: 'Utilidad Bruta (Bs)', key: 'utilidad_bruta', width: 18 },
        { header: 'Método Pago', key: 'metodo_pago', width: 14 },
        { header: 'Estado Ticket', key: 'estado', width: 13 }
    ];
    estiloCabecera(hojaDet.getRow(1), 'FF047857');

    for (const d of detallesVentas) {
        hojaDet.addRow({
            detalle_id: Number(d.detalle_id),
            movimiento_id: Number(d.movimiento_id),
            caja_id: Number(d.caja_id),
            fecha_hora: d.fecha_hora,
            operador: d.operador,
            producto_nombre: d.producto_nombre,
            producto_categoria: d.producto_categoria || 'Sin categoría',
            tipo_inventario: d.tipo_inventario,
            modificadores_aplicados: d.modificadores_aplicados || '—',
            cantidad: Number(d.cantidad || 0),
            precio_unitario: Number(d.precio_unitario || 0),
            subtotal: Number(d.subtotal || 0),
            descuento_prorrateado: Number(d.descuento_prorrateado || 0),
            ingreso_neto: Number(d.ingreso_neto || 0),
            costo_unitario: Number(d.costo_unitario || 0),
            costo_total: Number(d.costo_total || 0),
            utilidad_bruta: Number(d.utilidad_bruta || 0),
            metodo_pago: d.metodo_pago,
            estado: d.estado
        });
    }
    if (detallesVentas.length > 0) {
        const filaTotDet = hojaDet.addRow({
            detalle_id: 'TOTAL VENTAS',
            producto_nombre: `${detallesVentas.filter((d) => d.estado === 'completado').length} líneas completadas`,
            subtotal: sumSubtotalVentas,
            descuento_prorrateado: sumDescuentoVentas,
            ingreso_neto: sumMontoVentas,
            costo_total: sumCostoVentas,
            utilidad_bruta: sumUtilidadVentas
        });
        estiloTotales(filaTotDet);
    }
    hojaDet.getColumn('J').numFmt = '#,##0.00##';
    hojaDet.getColumn('O').numFmt = '#,##0.0000##';
    ['K', 'L', 'M', 'N', 'P', 'Q'].forEach((col) => {
        hojaDet.getColumn(col).numFmt = '#,##0.00';
    });

    // =========================================================================
    // HOJA 4: RENTABILIDAD POR PRODUCTO (NETA DE DESCUENTOS Y CMV)
    // =========================================================================
    const hojaRent = workbook.addWorksheet('Rentabilidad por Producto');
    hojaRent.columns = [
        { header: 'ID', key: 'producto_id', width: 10 },
        { header: 'Producto', key: 'producto_nombre', width: 28 },
        { header: 'Categoría', key: 'categoria', width: 20 },
        { header: 'Tipo Inventario', key: 'tipo_inventario', width: 16 },
        { header: 'Unidades Vendidas', key: 'unidades_vendidas', width: 18 },
        { header: 'Subtotal Bruto (Bs)', key: 'subtotal_bruto', width: 19 },
        { header: 'Descuento Prorrateado (Bs)', key: 'descuento_prorrateado', width: 25 },
        { header: 'Ingreso Neto (Bs)', key: 'ingreso_neto', width: 18 },
        { header: 'Costo CMV Total (Bs)', key: 'costo_cmv', width: 20 },
        { header: 'Ganancia Bruta (Bs)', key: 'ganancia_bruta', width: 19 },
        { header: 'Margen Bruto (%)', key: 'margen_porcentaje', width: 17 }
    ];
    estiloCabecera(hojaRent.getRow(1), 'FF7C3AED');

    for (const r of rentabilidadPorProducto) {
        const margen = margenPorcentaje(r.ganancia_bruta, r.ingreso_neto);
        hojaRent.addRow({
            producto_id: Number(r.producto_id),
            producto_nombre: r.producto_nombre,
            categoria: r.categoria,
            tipo_inventario: r.tipo_inventario,
            unidades_vendidas: r.unidades_vendidas,
            subtotal_bruto: r.subtotal_bruto,
            descuento_prorrateado: r.descuento_prorrateado,
            ingreso_neto: r.ingreso_neto,
            costo_cmv: r.costo_cmv,
            ganancia_bruta: r.ganancia_bruta,
            margen_porcentaje: margen
        });
    }
    if (rentabilidadPorProducto.length > 0) {
        const margenGlobal = margenPorcentaje(sumUtilidadVentas, sumMontoVentas);
        const filaTotRent = hojaRent.addRow({
            producto_id: 'TOTAL',
            producto_nombre: `${rentabilidadPorProducto.length} producto(s) comercializado(s)`,
            subtotal_bruto: sumSubtotalVentas,
            descuento_prorrateado: sumDescuentoVentas,
            ingreso_neto: sumMontoVentas,
            costo_cmv: sumCostoVentas,
            ganancia_bruta: sumUtilidadVentas,
            margen_porcentaje: margenGlobal
        });
        estiloTotales(filaTotRent);
    }
    hojaRent.getColumn('E').numFmt = '#,##0.00##';
    ['F', 'G', 'H', 'I', 'J'].forEach((col) => {
        hojaRent.getColumn(col).numFmt = '#,##0.00';
    });
    hojaRent.getColumn('K').numFmt = '0.00"%"';

    // =========================================================================
    // HOJA 5: COMPRAS Y MERMAS DE INVENTARIO
    // =========================================================================
    const hojaComp = workbook.addWorksheet('Compras y Mermas');
    hojaComp.columns = [
        { header: 'Código', key: 'id', width: 14 },
        { header: 'Origen Almacén', key: 'origen', width: 22 },
        { header: 'Artículo / Insumo', key: 'item_nombre', width: 28 },
        { header: 'Unidad', key: 'unidad_medida', width: 12 },
        { header: 'Operación', key: 'tipo', width: 13 },
        { header: 'Fecha y Hora', key: 'fecha_hora', width: 20 },
        { header: 'Cantidad', key: 'cantidad', width: 13 },
        { header: 'Costo Unit. (Bs)', key: 'costo_unitario', width: 16 },
        { header: 'Monto Total (Bs)', key: 'monto_total', width: 16 },
        { header: 'Crédito Fiscal IVA (Bs)', key: 'cf_iva', width: 21 },
        { header: 'Proveedor / Distribuidora', key: 'proveedor_nombre', width: 26 },
        { header: 'NIT Proveedor', key: 'proveedor_nit', width: 16 },
        { header: 'N° Factura Compra', key: 'nro_factura_compra', width: 19 },
        { header: 'Con Factura', key: 'con_factura_txt', width: 14 },
        { header: 'Motivo / Detalle', key: 'motivo', width: 32 }
    ];
    estiloCabecera(hojaComp.getRow(1), 'FFB45309');

    let sumMontoCompras = 0;
    let sumMontoMermas = 0;
    let sumCfIvaCompras = 0;
    const creditoPorInsumo = new Map();
    const idsPendientes = new Set(pendientesRCV.map((p) => p.id));
    for (const doc of comprasRCV.filter((c) => !idsPendientes.has(c.id))) {
        if (doc.origen === 'insumo') {
            const primerId = String(doc.id).split(',')[0];
            creditoPorInsumo.set(primerId, Number(doc.credito_fiscal));
            sumCfIvaCompras = redondear2(sumCfIvaCompras + Number(doc.credito_fiscal));
        } else {
            sumCfIvaEgresos = redondear2(sumCfIvaEgresos + Number(doc.credito_fiscal));
        }
    }
    for (const c of comprasYMermasInsumos) {
        const mTotal = Number(c.monto_total || 0);
        const conFac = Number(c.con_factura || 0) === 1;
        const cfIva = conFac && c.tipo === 'compra' ? Number(creditoPorInsumo.get(c.id) || 0) : 0;
        if (c.tipo === 'compra') {
            sumMontoCompras = redondear2(sumMontoCompras + mTotal);
        } else if (c.tipo === 'merma') {
            sumMontoMermas = redondear2(sumMontoMermas + mTotal);
        }

        hojaComp.addRow({
            id: c.id,
            origen: c.origen,
            item_nombre: c.item_nombre,
            unidad_medida: c.unidad_medida,
            tipo: c.tipo,
            fecha_hora: c.fecha_hora,
            cantidad: Number(c.cantidad || 0),
            costo_unitario: Number(c.costo_unitario || 0),
            monto_total: mTotal,
            cf_iva: cfIva,
            proveedor_nombre: c.proveedor_nombre || '—',
            proveedor_nit: c.proveedor_nit || '—',
            nro_factura_compra: c.nro_factura_compra || '—',
            con_factura_txt: conFac ? 'SÍ (Facturado)' : 'NO (Recibo)',
            motivo: c.motivo || '—'
        });
    }
    if (comprasYMermasInsumos.length > 0) {
        const filaTotComp = hojaComp.addRow({
            id: 'TOTAL COMPRAS',
            item_nombre: `${comprasYMermasInsumos.filter((c) => c.tipo === 'compra').length} compra(s) registrada(s)`,
            monto_total: sumMontoCompras,
            cf_iva: sumCfIvaCompras
        });
        estiloTotales(filaTotComp);
    }
    hojaComp.getColumn('G').numFmt = '#,##0.00##';
    ['H', 'I', 'J'].forEach((col) => {
        hojaComp.getColumn(col).numFmt = '#,##0.00';
    });

    // =========================================================================
    // HOJA 6: INVENTARIO KARDEX CONSOLIDADO (VALORIZADO NIC 2 CPP)
    // =========================================================================
    const hojaInv = workbook.addWorksheet('Inventario Kardex');
    hojaInv.columns = [
        { header: 'ID', key: 'id', width: 10 },
        { header: 'Artículo / Insumo', key: 'nombre', width: 28 },
        { header: 'Clasificación', key: 'clase', width: 24 },
        { header: 'Unidad Medida', key: 'unidad_medida', width: 15 },
        { header: 'Stock Actual', key: 'stock_actual', width: 15 },
        { header: 'Costo CPP Unit. (Bs)', key: 'costo_unitario', width: 20 },
        { header: 'Valorización Total (Bs)', key: 'valor_total', width: 22 },
        { header: 'Stock Seguridad / Mín.', key: 'stock_seguridad', width: 22 },
        { header: 'Tiempo Entrega (Días)', key: 'tiempo_entrega_dias', width: 21 },
        { header: 'Estado Alerta', key: 'alerta', width: 16 }
    ];
    estiloCabecera(hojaInv.getRow(1), 'FF1E293B');

    const listaKardexConsolidada = insumosKardex;
    let valorTotalInventario = 0;
    for (const item of listaKardexConsolidada) {
        const st = Number(item.stock_actual || 0);
        const seg = Number(item.stock_seguridad || 0);
        const val = Number(item.valor_total || 0);
        valorTotalInventario = redondear2(valorTotalInventario + val);
        let alerta = 'NORMAL';
        if (st <= 0) alerta = 'AGOTADO';
        else if (st <= seg) alerta = 'CRÍTICO';

        hojaInv.addRow({
            id: Number(item.id),
            nombre: item.nombre,
            clase: item.clase,
            unidad_medida: item.unidad_medida,
            stock_actual: st,
            costo_unitario: Number(item.costo_unitario || 0),
            valor_total: val,
            stock_seguridad: seg,
            tiempo_entrega_dias: Number(item.tiempo_entrega_dias || 1),
            alerta
        });
    }
    if (listaKardexConsolidada.length > 0) {
        const filaTotInv = hojaInv.addRow({
            id: 'TOTAL VALORIZADO',
            nombre: `${listaKardexConsolidada.length} ítem(s) en almacén`,
            valor_total: valorTotalInventario
        });
        estiloTotales(filaTotInv);
    }
    ['E', 'H'].forEach((col) => {
        hojaInv.getColumn(col).numFmt = '#,##0.00##';
    });
    ['F', 'G'].forEach((col) => {
        hojaInv.getColumn(col).numFmt = '#,##0.00';
    });

    // =========================================================================
    // HOJA 7: KARDEX ÚNICO DE INVENTARIO (MOVIMIENTOS CRONOLÓGICOS)
    // =========================================================================
    const hojaKi = workbook.addWorksheet('Kardex Insumos');
    hojaKi.columns = [
        { header: 'ID Reg.', key: 'id', width: 10 },
        { header: 'ID Insumo', key: 'insumo_id', width: 12 },
        { header: 'Insumo', key: 'insumo_nombre', width: 28 },
        { header: 'Unidad', key: 'unidad_medida', width: 12 },
        { header: 'Fecha y Hora', key: 'fecha_hora', width: 20 },
        { header: 'Operador', key: 'operador', width: 16 },
        { header: 'Tipo Movimiento', key: 'tipo', width: 18 },
        { header: 'Cantidad', key: 'cantidad', width: 14 },
        { header: 'Stock Resultante', key: 'stock_resultante', width: 17 },
        { header: 'Costo Operación (Bs)', key: 'costo_unitario', width: 20 },
        { header: 'CPP Resultante (Bs)', key: 'costo_promedio_resultante', width: 20 },
        { header: 'Monto Total (Bs)', key: 'monto_total', width: 16 },
        { header: 'Proveedor', key: 'proveedor_nombre', width: 24 },
        { header: 'N° Factura', key: 'nro_factura_compra', width: 16 },
        { header: 'Motivo / Justificación', key: 'motivo', width: 32 }
    ];
    estiloCabecera(hojaKi.getRow(1), 'FF4338CA');

    for (const ki of kardexCronologicoInsumos) {
        hojaKi.addRow({
            id: Number(ki.id),
            insumo_id: Number(ki.insumo_id),
            insumo_nombre: ki.insumo_nombre,
            unidad_medida: ki.unidad_medida,
            fecha_hora: ki.fecha_hora,
            operador: ki.operador,
            tipo: ki.tipo,
            cantidad: Number(ki.cantidad || 0),
            stock_resultante: Number(ki.stock_resultante || 0),
            costo_unitario: Number(ki.costo_unitario || 0),
            costo_promedio_resultante: Number(ki.costo_promedio_resultante || 0),
            monto_total: Number(ki.monto_total || 0),
            proveedor_nombre: ki.proveedor_nombre || '—',
            nro_factura_compra: ki.nro_factura_compra || '—',
            motivo: ki.motivo || '—'
        });
    }
    ['H', 'I'].forEach((col) => {
        hojaKi.getColumn(col).numFmt = '#,##0.00##';
    });
    ['J', 'K', 'L'].forEach((col) => {
        hojaKi.getColumn(col).numFmt = '#,##0.00';
    });

    // =========================================================================
    // HOJA 8: HISTORIAL DE ANULACIONES AUDITADAS
    // =========================================================================
    const hojaAnul = workbook.addWorksheet('Historial Anulaciones');
    hojaAnul.columns = [
        { header: 'ID Movimiento', key: 'id', width: 14 },
        { header: 'N° Turno', key: 'caja_id', width: 11 },
        { header: 'Estación', key: 'caja_nombre', width: 20 },
        { header: 'Fecha de Venta', key: 'fecha_hora', width: 20 },
        { header: 'Cajero Original', key: 'operador', width: 16 },
        { header: 'Categoría', key: 'categoria_contable', width: 18 },
        { header: 'Método Pago', key: 'metodo_pago', width: 14 },
        { header: 'Monto Revertido (Bs)', key: 'monto', width: 21 },
        { header: 'Efectivo Revertido (Bs)', key: 'monto_efectivo', width: 21 },
        { header: 'QR Revertido (Bs)', key: 'monto_qr', width: 18 },
        { header: 'Anulado Por', key: 'anulado_por_nombre', width: 17 },
        { header: 'Fecha Anulación', key: 'fecha_anulacion', width: 20 },
        { header: 'Motivo de Anulación', key: 'motivo_anulacion', width: 32 }
    ];
    estiloCabecera(hojaAnul.getRow(1), 'FFDC2626');

    const movimientosAnulados = movimientos.filter((m) => m.estado === 'anulado');
    let sumMontoAnulado = 0;
    let sumEfAnulado = 0;
    let sumQrAnulado = 0;
    for (const ma of movimientosAnulados) {
        const mNum = Number(ma.monto || 0);
        const efNum = Number(ma.monto_efectivo || 0);
        const qrNum = Number(ma.monto_qr || 0);
        sumMontoAnulado = redondear2(sumMontoAnulado + mNum);
        sumEfAnulado = redondear2(sumEfAnulado + efNum);
        sumQrAnulado = redondear2(sumQrAnulado + qrNum);
        hojaAnul.addRow({
            id: Number(ma.id),
            caja_id: Number(ma.caja_id),
            caja_nombre: ma.caja_nombre || 'Caja Principal',
            fecha_hora: ma.fecha_hora,
            operador: ma.operador,
            categoria_contable: ma.categoria_contable,
            metodo_pago: ma.metodo_pago,
            monto: mNum,
            monto_efectivo: efNum,
            monto_qr: qrNum,
            anulado_por_nombre: ma.anulado_por_nombre || 'Administrador',
            fecha_anulacion: ma.fecha_anulacion || '—',
            motivo_anulacion: ma.motivo_anulacion || '—'
        });
    }
    if (movimientosAnulados.length > 0) {
        const filaTotAnul = hojaAnul.addRow({
            id: 'TOTAL',
            caja_nombre: `${movimientosAnulados.length} anulación(es)`,
            monto: sumMontoAnulado,
            monto_efectivo: sumEfAnulado,
            monto_qr: sumQrAnulado
        });
        estiloTotales(filaTotAnul);
    }
    ['H', 'I', 'J'].forEach((col) => {
        hojaAnul.getColumn(col).numFmt = '#,##0.00';
    });

    // =========================================================================
    // HOJA 9: RESUMEN CONTABLE, ESTADO DE RESULTADOS Y RESUMEN DE IMPUESTOS
    // =========================================================================
    const hojaRes = workbook.addWorksheet('Resumen Contable');
    hojaRes.columns = [
        { header: 'Concepto / Indicador Contable', key: 'concepto', width: 48 },
        { header: 'Importe (Bs) / Detalle', key: 'valor', width: 30 }
    ];
    estiloCabecera(hojaRes.getRow(1), 'FF0F172A');

    const regimenTexto = negocio?.regimen_tributario === 'regimen_general'
        ? `Régimen General (IVA ${ivaPorc}% / IT ${itPorc}%)`
        : 'Control Interno / Régimen Simplificado (Sin IVA)';
    hojaRes.addRow({ concepto: 'Nombre del Establecimiento', valor: negocio?.nombre_negocio || 'Mi Negocio' });
    hojaRes.addRow({ concepto: 'NIT del Establecimiento', valor: negocio?.nit_negocio || 'No registrado' });
    hojaRes.addRow({ concepto: 'Régimen Configurado', valor: regimenTexto });
    hojaRes.addRow({ concepto: 'Periodo / Alcance del Reporte', valor: periodoTexto });
    hojaRes.addRow({ concepto: 'Generado por Usuario', valor: usuarioGenerador });
    hojaRes.addRow({ concepto: 'Fecha de Generación (Hora Local Bolivia)', valor: new Date().toLocaleString('es-BO', { timeZone: ZONA_REPORTES }) });
    hojaRes.addRow({ concepto: '--- ESTADO DE RESULTADOS OPERATIVO ---', valor: '' });
    const otrosEgresos = restarImportes(sumEgresos, sumDevoluciones);
    if (sumDevoluciones) {
        hojaRes.addRow({ concepto: 'Cobros originales', valor: sumarImportes(sumMontoVentas, sumDevoluciones) });
        hojaRes.addRow({ concepto: 'Devoluciones ya descontadas de ventas', valor: sumDevoluciones });
        hojaRes.addRow({ concepto: 'Devuelto en efectivo', valor: efectivoDevuelto });
        hojaRes.addRow({ concepto: 'Devuelto por QR (registro interno sin confirmación externa)', valor: qrDevuelto });
    }
    hojaRes.addRow({ concepto: '(+) Ventas Brutas de Productos/Servicios', valor: sumSubtotalVentas });
    hojaRes.addRow({ concepto: '(-) Descuentos Otorgados en Ventas', valor: sumDescuentoVentas });
    hojaRes.addRow({ concepto: '(=) Ventas Netas Cobradas', valor: sumMontoVentas });
    hojaRes.addRow({ concepto: '--- FLUJO POR MEDIO DE PAGO ---', valor: '' });
    hojaRes.addRow({ concepto: 'Cobrado en Efectivo Físico', valor: sumEfectivoVentas });
    hojaRes.addRow({ concepto: 'Cobrado por QR / Banco', valor: sumQrVentas });
    hojaRes.addRow({ concepto: 'Egresos de Caja Totales', valor: sumEgresos });
    hojaRes.addRow({ concepto: sumDevoluciones ? 'Flujo Neto de Caja (ventas netas + aportes - otros egresos)' : 'Flujo Neto de Caja (ventas + aportes - egresos)',
        valor: restarImportes(sumarImportes(sumMontoVentas, sumAportesCambio), otrosEgresos) });
    hojaRes.addRow({ concepto: '--- RESULTADO OPERATIVO ESTIMADO ---', valor: '' });
    hojaRes.addRow({ concepto: '(-) Costo de Mercadería Vendida (CMV - NIC 2 CPP)', valor: sumCostoVentas });
    hojaRes.addRow({ concepto: '(=) UTILIDAD / GANANCIA BRUTA EN VENTAS', valor: sumUtilidadVentas });
    if (mesesServicios.length) {
        const adicionales = mesesServicios.filter(m => m.completo).reduce((s, m) => sumarImportes(s, m.adicionales), 0);
        hojaRes.addRow({ concepto: 'Gastos operativos de caja', valor: sumGastosOperativos });
        hojaRes.addRow({ concepto: 'Servicios adicionales de meses completos', valor: adicionales });
        if (mesesServicios.some(m => !m.completo)) {
            hojaRes.addRow({ concepto: 'Servicios de periodos parciales o filtrados', valor: 'Solo referencia' });
        }
        sumGastosOperativos = sumarImportes(sumGastosOperativos, adicionales);
    }
    hojaRes.addRow({ concepto: '(-) Gastos Operativos', valor: sumGastosOperativos });
    hojaRes.addRow({ concepto: '(=) RESULTADO OPERATIVO ESTIMADO', valor: restarImportes(sumUtilidadVentas, sumGastosOperativos) });
    hojaRes.addRow({ concepto: sumDevoluciones ? 'Flujo neto (ganancia bruta - otros egresos)' : 'Flujo neto (ganancia bruta - egresos)',
        valor: restarImportes(sumUtilidadVentas, otrosEgresos) });
    hojaRes.addRow({ concepto: '(i) Aportes de Cambio / Sencillo (No son ingreso de venta)', valor: sumAportesCambio });
    hojaRes.addRow({ concepto: '(i) Compras de Inventario del Periodo (Inventario)', valor: sumMontoCompras });
    hojaRes.addRow({ concepto: '(i) Mermas de Inventario del Periodo (Inventario)', valor: sumMontoMermas });
    hojaRes.addRow({ concepto: '(i) Valor Actual del Inventario en Almacén (NIC 2)', valor: valorTotalInventario });

    if (negocio?.regimen_tributario === 'regimen_general' || sumIvaVentas > 0 || sumItVentas > 0 || sumCfIvaCompras > 0 || sumCfIvaEgresos > 0) {
        const creditoFiscalTotal = redondear2(sumCfIvaCompras + sumCfIvaEgresos);
        hojaRes.addRow({ concepto: '--- RESUMEN DE IMPUESTOS (SNAPSHOT FISCAL CONGELADO) ---', valor: '' });
        hojaRes.addRow({ concepto: `Débito Fiscal IVA en Ventas Facturadas`, valor: sumIvaVentas });
        hojaRes.addRow({ concepto: `Impuesto a las Transacciones IT (base: ${negocio?.it_base || 'todas_las_ventas'} - a confirmar con el contador)`, valor: sumItVentas });
        hojaRes.addRow({ concepto: `Crédito Fiscal IVA en Compras Facturadas de Inventario`, valor: sumCfIvaCompras });
        hojaRes.addRow({ concepto: `Crédito Fiscal IVA en Egresos Facturados`, valor: sumCfIvaEgresos });
        hojaRes.addRow({ concepto: `(=) Posición Neta IVA Estimada (Débito - Crédito Fiscal)`, valor: redondear2(sumIvaVentas - creditoFiscalTotal) });
    }

    informarCobertura(hojaRes, movimientos, detallesVentas);

    const hojaPend = workbook.addWorksheet('Pendientes Fiscales');
    hojaPend.addRow(['Origen', 'Campos por completar']);
    estiloCabecera(hojaPend.getRow(1));
    hojaPend.columns = [{ width: 28 }, { width: 70 }];
    for (const pendiente of pendientesRCV) hojaPend.addRow([pendiente.id, pendiente.campos.join(', ')]);
    agregarHojasServicios(workbook, mesesServicios, detallesVentas, margen);

    return await workbook.xlsx.writeBuffer();
}


async function construirRCVComprasExcel({ negocio, usuarioGenerador, compras }) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = `Sistema POS - ${negocio?.nombre_negocio || 'Mi Negocio'}`;
    workbook.lastModifiedBy = usuarioGenerador || 'Administrador / Sistema';
    workbook.created = new Date();
    workbook.modified = new Date();

    const hoja = workbook.addWorksheet('RCV Compras');
    hoja.columns = [
        { header: 'Nº', key: 'nro', width: 8 },
        { header: 'Fecha de la Factura', key: 'fecha_factura', width: 16 },
        { header: 'NIT Proveedor', key: 'nit_proveedor', width: 18 },
        { header: 'Razón Social Proveedor', key: 'razon_social_proveedor', width: 32 },
        { header: 'N° Factura', key: 'nro_factura', width: 16 },
        { header: 'N° DUI/DIM', key: 'nro_dui_dim', width: 14 },
        { header: 'N° Autorización / CUF', key: 'nro_autorizacion_cuf', width: 36 },
        { header: 'Importe Total Compra', key: 'importe_total_compra', width: 22 },
        { header: 'Importe ICE', key: 'importe_ice', width: 16 },
        { header: 'Importe IEHD', key: 'importe_iehd', width: 16 },
        { header: 'Importe IPJ', key: 'importe_ipj', width: 16 },
        { header: 'Tasas', key: 'tasas', width: 14 },
        { header: 'Otro No Sujeto a Crédito Fiscal', key: 'otro_no_sujeto_credito_fiscal', width: 26 },
        { header: 'Importes Exentos', key: 'importes_exentos', width: 18 },
        { header: 'Importe Compras Gravadas a Tasa Cero', key: 'importe_gravado_tasa_cero', width: 30 },
        { header: 'Subtotal', key: 'subtotal', width: 18 },
        { header: 'Descuentos / Bonificaciones / Rebajas Sujetas al IVA', key: 'descuentos', width: 28 },
        { header: 'Importe Gift Card', key: 'importe_gift_card', width: 18 },
        { header: 'Importe Base Crédito Fiscal', key: 'importe_base_credito_fiscal', width: 24 },
        { header: 'Crédito Fiscal', key: 'credito_fiscal', width: 18 },
        { header: 'Tipo Compra', key: 'tipo_compra', width: 14 },
        { header: 'Código de Control', key: 'codigo_control', width: 20 }
    ];

    const filaCabecera = hoja.getRow(1);
    filaCabecera.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    filaCabecera.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    filaCabecera.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    filaCabecera.height = 28;

    for (const c of compras) {
        hoja.addRow({
            nro: Number(c.nro),
            fecha_factura: c.fecha_factura,
            nit_proveedor: String(c.nit_proveedor),
            razon_social_proveedor: c.razon_social_proveedor,
            nro_factura: String(c.nro_factura),
            nro_dui_dim: String(c.nro_dui_dim),
            nro_autorizacion_cuf: String(c.nro_autorizacion_cuf),
            importe_total_compra: redondear2(c.importe_total_compra),
            importe_ice: redondear2(c.importe_ice),
            importe_iehd: redondear2(c.importe_iehd),
            importe_ipj: redondear2(c.importe_ipj),
            tasas: redondear2(c.tasas),
            otro_no_sujeto_credito_fiscal: redondear2(c.otro_no_sujeto_credito_fiscal),
            importes_exentos: redondear2(c.importes_exentos),
            importe_gravado_tasa_cero: redondear2(c.importe_gravado_tasa_cero),
            subtotal: redondear2(c.subtotal),
            descuentos: redondear2(c.descuentos),
            importe_gift_card: redondear2(c.importe_gift_card),
            importe_base_credito_fiscal: redondear2(c.importe_base_credito_fiscal),
            credito_fiscal: redondear2(c.credito_fiscal),
            tipo_compra: Number(c.tipo_compra),
            codigo_control: String(c.codigo_control)
        });
    }

    hoja.getColumn('A').alignment = { vertical: 'middle', horizontal: 'center' };
    hoja.getColumn('B').alignment = { vertical: 'middle', horizontal: 'center' };
    hoja.getColumn('C').alignment = { vertical: 'middle', horizontal: 'center' };
    hoja.getColumn('E').alignment = { vertical: 'middle', horizontal: 'center' };
    hoja.getColumn('F').alignment = { vertical: 'middle', horizontal: 'center' };
    hoja.getColumn('G').alignment = { vertical: 'middle', horizontal: 'left' };
    hoja.getColumn('U').alignment = { vertical: 'middle', horizontal: 'center' };
    hoja.getColumn('V').alignment = { vertical: 'middle', horizontal: 'center' };

    hoja.getColumn('A').numFmt = '0';
    hoja.getColumn('U').numFmt = '0';

    ['H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T'].forEach((col) => {
        const colInst = hoja.getColumn(col);
        colInst.numFmt = '#,##0.00';
        colInst.alignment = { vertical: 'middle', horizontal: 'right' };
    });

    return await workbook.xlsx.writeBuffer();
}

async function construirPaqueteMensualExcel({
    datos, mes, usuarioGenerador, ventas, solicitudesMes, ajustesMes, egresos, costosServicios, margen,
    pendientes, cantidadComprasPendientes, pendientesIds, reporteProveedor,
    conciliacion, pagos, cajasMes, reaperturasMes, anulacionesMes, comprasRCV,
    detallesVentas
}) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = `Sistema POS - ${datos.negocio?.nombre_negocio || 'Mi Negocio'}`;
    workbook.lastModifiedBy = usuarioGenerador;
    const hoja = (nombre, cabeceras, filas) => {
        const ws = workbook.addWorksheet(nombre);
        ws.columns = cabeceras.map(() => ({ width: 23 }));
        ws.addRow(cabeceras);
        ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
        for (const fila of filas) ws.addRow(fila);
        return ws;
    };
    const completadas = ventas.filter((v) => v.estado === 'completado');
    const totalVentas = redondear2(completadas.reduce((s, v) => s + Number(v.monto), 0));
    const cmv = detallesVentas.filter((d) => d.estado === 'completado').reduce((s, d) => sumarImportes(s, d.costo_total), 0);
    const gastos = redondear2(egresos.filter((e) => e.estado === 'completado' && e.categoria_contable === 'gasto_operativo').reduce((s, e) => s + Number(e.monto), 0));
    const egresosCaja = redondear2(egresos.filter((e) => e.estado === 'completado').reduce((s, e) => s + Number(e.monto), 0));
    const devoluciones = egresos.filter(e => e.estado === 'completado' && e.categoria_contable === 'devolucion')
        .reduce((s, e) => sumarImportes(s, e.monto), 0);
    const neto = restarImportes(totalVentas, devoluciones);
    const activos = costosServicios.servicios;
    const gastosTotales = sumarImportes(gastos, costosServicios.adicionales);
    const totalPagos = redondear2(pagos.reduce((s, p) => s + Number(p.monto), 0));
    hoja('Resumen Mensual', ['Concepto', 'Valor'], [
        ['Negocio', datos.negocio?.nombre_negocio || ''], ['Mes', mes], ['Ventas completadas', totalVentas],
        ['Pagos registrados', totalPagos], ['Diferencia ventas - pagos', redondear2(totalVentas - totalPagos)],
        ...(devoluciones ? [['Devoluciones', devoluciones], ['Ventas netas', neto]] : []),
        ['CMV', cmv],
        ...(activos.length ? [
            ['Gastos operativos de caja', gastos],
            ['Servicios fijos', costosServicios.fijos], ['Servicios variables registrados', costosServicios.variables],
            ['Servicios ya incluidos en caja', costosServicios.enCaja],
            ['Servicios adicionales', costosServicios.adicionales], ['Servicios pendientes de importe', costosServicios.pendientes],
            ['Servicios previstos para simular precios (Bs)', costosServicios.previsto],
            ['Sin historial para estimar', costosServicios.sinHistorial]
        ] : []),
        ['Gastos operativos', gastosTotales], ['Resultado operativo estimado', restarImportes(restarImportes(neto, cmv), gastosTotales)],
        ['Egresos de caja totales', egresosCaja], ['Facturas de compra pendientes', cantidadComprasPendientes],
        ['Ventas fiscales pendientes', pendientes.length - cantidadComprasPendientes],
        ['Diferencias con proveedor', conciliacion.filter((c) => !['Coincide', 'Cotejo pendiente'].includes(c.diferencias)).length],
        ['Cotejo proveedor', reporteProveedor.length ? 'Archivo incorporado' : 'Pendiente de cargar']
    ]);
    if (activos.length) {
        agregarHojasServicios(workbook, [{ ...costosServicios, completo: true }], detallesVentas, margen);
    }
    hoja('Ventas', ['ID', 'Fecha', 'Estado', 'Importe', 'CUF', 'Número', 'Ámbito', 'Tipo ID', 'Comprador', 'Excepción'],
        ventas.map((v) => [Number(v.id), v.fecha_hora, v.estado, Number(v.monto), v.cuf_autorizacion || '', v.nro_factura || '', v.fiscal_ambito || '', v.cliente_tipo_documento || '', v.cliente_nit_ci || '', v.cliente_excepcion_identificacion || '']));
    hoja('Emisión Fiscal', ['Venta ID', 'Estado', 'Estado proveedor', 'CUF', 'Número', 'Ámbito', 'Fecha emisión', 'Comprobante', 'Monto proveedor', 'IVA local', 'IVA proveedor', 'Diferencia IVA', 'Modo IVA', 'Observación'],
        solicitudesMes.map((s) => [Number(s.movimiento_id), s.estado, s.estado_proveedor || '', s.cuf || '',
            s.numero_fiscal || '', s.fiscal_ambito || '', s.fecha_emision || '', s.url_comprobante || '',
            s.monto_proveedor == null ? null : Number(s.monto_proveedor), Number(s.iva_local || 0),
            s.iva_proveedor == null ? null : Number(s.iva_proveedor),
            s.iva_diferencia == null ? null : Number(s.iva_diferencia), s.iva_modo, s.ultimo_error || '']));
    hoja('Ajustes Fiscales', ['Venta original', 'Tipo', 'Estado', 'CUF ajuste', 'Número ajuste', 'Motivo', 'Monto', 'Fecha'],
        ajustesMes.map((a) => [Number(a.movimiento_id), a.tipo, a.estado, a.cuf || '',
            a.numero_fiscal || '', a.motivo || '', a.monto == null ? null : Number(a.monto), a.creado_en]));
    hoja('Pagos', ['Venta ID', 'Medio', 'Importe', 'Referencia'], pagos.map((p) => [Number(p.venta_id), p.metodo_pago, Number(p.monto), p.referencia || '']));
    const pagosPorMedio = new Map();
    for (const p of pagos) pagosPorMedio.set(p.metodo_pago, redondear2((pagosPorMedio.get(p.metodo_pago) || 0) + Number(p.monto)));
    hoja('Pagos por Medio', ['Medio', 'Importe'], [...pagosPorMedio].map(([medio, total]) => [medio, total]));
    hoja('Egresos', ['ID', 'Fecha', 'Categoría', 'Importe', 'Comprobante', 'Proveedor'],
        egresos.map((e) => [Number(e.id), e.fecha_hora, e.categoria_contable, Number(e.monto), e.tipo_comprobante, e.proveedor_nombre_snapshot || '']));
    const egresosPorCategoria = new Map();
    for (const e of egresos.filter((x) => x.estado === 'completado')) {
        const categoria = e.categoria_contable || 'sin_clasificar';
        egresosPorCategoria.set(categoria, redondear2((egresosPorCategoria.get(categoria) || 0) + Number(e.monto)));
    }
    hoja('Egresos por Categoría', ['Categoría', 'Importe'], [...egresosPorCategoria].map(([categoria, total]) => [categoria, total]));
    hoja('RCV Compras Validado', ['Nº', 'Fecha factura', 'NIT proveedor', 'Razón social proveedor', 'Nº factura', 'Nº DUI/DIM', 'Autorización/CUF', 'Importe total', 'ICE', 'IEHD', 'IPJ', 'Tasas', 'Otro sin crédito', 'Exentos', 'Tasa cero', 'Subtotal', 'Descuentos', 'Gift card', 'Base crédito', 'Crédito fiscal', 'Tipo compra', 'Código control'],
        comprasRCV.filter((c) => !pendientesIds.has(c.id)).map((c, index) => [index + 1, c.fecha_factura, c.nit_proveedor, c.razon_social_proveedor, c.nro_factura, c.nro_dui_dim, c.nro_autorizacion_cuf, c.importe_total_compra, c.importe_ice, c.importe_iehd, c.importe_ipj, c.tasas, c.otro_no_sujeto_credito_fiscal, c.importes_exentos, c.importe_gravado_tasa_cero, c.subtotal, c.descuentos, c.importe_gift_card, c.importe_base_credito_fiscal, c.credito_fiscal, c.tipo_compra, c.codigo_control]));
    hoja('Arqueos', ['Turno', 'Apertura', 'Cierre', 'Ef. esperado', 'Ef. real', 'Dif. efectivo', 'QR esperado', 'QR real', 'Dif. QR', 'Reaperturas', 'Historial'],
        cajasMes.map((c) => [Number(c.id), c.fecha_apertura, c.fecha_cierre || '', c.efectivo_esperado === null ? null : Number(c.efectivo_esperado), c.efectivo_real === null ? null : Number(c.efectivo_real), c.diferencia_efectivo === null ? null : Number(c.diferencia_efectivo), c.qr_esperado === null ? null : Number(c.qr_esperado), c.qr_real === null ? null : Number(c.qr_real), c.diferencia_qr === null ? null : Number(c.diferencia_qr), Number(c.veces_reabierta || 0), c.historial_reaperturas || '']));
    hoja('Reaperturas', ['Turno', 'Fecha', 'Actor', 'Motivo'],
        reaperturasMes.map((r) => [Number(r.caja_id), r.fecha, r.actor, r.motivo]));
    hoja('Anulaciones', ['ID', 'Fecha venta', 'Fecha anulación', 'Importe', 'Motivo'],
        anulacionesMes.map((m) => [Number(m.id), m.fecha_hora, m.fecha_anulacion || '', Number(m.monto), m.motivo_anulacion || '']));
    hoja('Pendientes', ['Origen', 'Campos pendientes'], pendientes.map((p) => [p.id, p.campos.join(', ')]));
    hoja('Conciliación Proveedor', ['Venta ID', 'CUF', 'Número', 'Interno Bs', 'Proveedor Bs', 'Estado interno', 'Estado proveedor', 'Tipo ID', 'Comprador', 'Diferencias'],
        conciliacion.map((c) => [c.id, c.cuf, c.numero, c.importe_interno, c.importe_proveedor, c.estado_interno, c.estado_proveedor, c.tipo_documento, c.comprador, c.diferencias]));
    return workbook.xlsx.writeBuffer();
}

module.exports = { generarReporteExcelDesdeDatos, construirRCVComprasExcel, construirPaqueteMensualExcel };
