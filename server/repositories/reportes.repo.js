/**
 * server/repositories/reportes.repo.js
 * Repositorio para la agregación de estadísticas financieras, análisis de tendencias horarias,
 * desglose de métodos de pago y exportación en CSV sanitizado. El Excel general tiene 10 hojas
 * base y dos de servicios cuando hay costos configurados.
 */

const { generarReporteExcelDesdeDatos, construirRCVComprasExcel, construirPaqueteMensualExcel } = require('../reportes/excel-workbook');
const {
    getQuery,
    allQuery,
    redondear2
} = require('./db');
const { obtenerConfiguracionNegocio } = require('./configuracion.repo');
const { proyeccionesMensuales, obtenerProyeccionServicios } = require('./servicios.repo');
const { mesConsulta } = require('../domain/servicios');
const { protegerEfectivoHistorico } = require('../domain/cobro-comercial');
const { validarMargen } = require('../../lib/rentabilidad-servicios');
const { exigirTurno, exigirSedeUnica, sedeOperacion, denegar } = require('./sucursales.repo');
const { calcularCreditoFiscalDocumento } = require('../domain/fiscal');
const { prorratearDescuentoTicket } = require('../domain/costos');
const { bolivianosACentavos, centavosABolivianos, sumarCentavos, restarCentavos } = require('../../lib/dinero');

const centavos = (importe) => bolivianosACentavos(importe, { permitirNegativos: true });
const sumarImportes = (a, b) => centavosABolivianos(sumarCentavos(centavos(a), centavos(b)));
const restarImportes = (a, b) => centavosABolivianos(restarCentavos(centavos(a), centavos(b)));

const ZONA_REPORTES = 'America/La_Paz';
const horaBoliviaSql = (columna) => `(${columna} AT TIME ZONE '${ZONA_REPORTES}')`;
const fechaHoraLocal = (columna) => `TO_CHAR(${horaBoliviaSql(columna || 'CURRENT_TIMESTAMP')}, 'YYYY-MM-DD HH24:MI:SS')`;
const diaLocal = (columna) => `TO_CHAR(${horaBoliviaSql(columna)}, 'YYYY-MM-DD')`;
const fechaFacturaLocal = (columna) => `TO_CHAR(${horaBoliviaSql(columna)}, 'DD/MM/YYYY')`;
const redondeoSql = (expresion) => `ROUND((${expresion})::numeric, 2)::double precision`;

// El costo histórico puede tener más decimales que una venta nueva. Convertir
// antes de multiplicar evita que la cantidad DOUBLE reduzca el producto a float.
const costoExactoSql = '(d.cantidad::text::numeric * d.costo_unitario::numeric)';
const cmvTicketSql = `ROUND(SUM(${costoExactoSql}), 2)`;
const cmvMovimiento = (esquema = '') => `COALESCE(CASE WHEN m.categoria_contable = 'devolucion' THEN
    (SELECT -SUM(costo) FROM ${esquema}devoluciones_detalle WHERE movimiento_id = m.id AND reponer)
    ELSE (SELECT ${cmvTicketSql} FROM ${esquema}detalle_movimientos d WHERE d.movimiento_id = m.id)
    END, 0) AS costo_cmv`;
const cmvMovimientoSql = cmvMovimiento();
const pisoSql = `FLOOR(${costoExactoSql} * 100)`;
// Cada línea conserva el piso de su propio costo. El descuento no interviene.
const cmvLineaSql = `(${pisoSql} + CASE WHEN
    ROW_NUMBER() OVER (PARTITION BY d.movimiento_id
        ORDER BY (${costoExactoSql} * 100 - ${pisoSql}) DESC, d.id ASC)
    <= ROUND(SUM(${costoExactoSql}) OVER (PARTITION BY d.movimiento_id), 2) * 100
       - SUM(${pisoSql}) OVER (PARTITION BY d.movimiento_id)
    THEN 1 ELSE 0 END) / 100`;

// Leer el decimal original antes de que el parser de NUMERIC lo convierta a Number.
// Los respaldos históricos solo se aceptan si cuadran con el detalle y el neto.
const importesProrrateoSql = `${cmvLineaSql} AS costo_total,
                d.subtotal::text as subtotal,
                COALESCE(m.subtotal_bruto, m.monto)::text as subtotal_bruto_mov,
                COALESCE(m.descuento_total, 0)::text as descuento_total_mov,
                m.monto::text as monto_neto_mov`;

// La fecha y el actor son los de la salida. No se recalcula el reparto de la venta.
async function obtenerLineasDevueltas(where, params) {
    return allQuery(`
        SELECT d.id AS detalle_id, m.id AS movimiento_id, m.caja_id, m.estado, m.metodo_pago,
               ${fechaHoraLocal('m.fecha_hora')} AS fecha_hora, u.nombre AS operador,
               p.id AS producto_id, p.nombre AS producto_nombre, p.categoria AS producto_categoria,
               p.tipo_inventario, d.precio_unitario, d.costo_unitario, -r.cantidad AS cantidad,
               -(r.neto + r.descuento) AS subtotal, -r.descuento AS descuento_prorrateado,
               -r.neto AS ingreso_neto, CASE WHEN r.reponer THEN -r.costo ELSE 0 END AS costo_total,
               -m.subtotal_bruto AS subtotal_bruto_mov, -m.descuento_total AS descuento_total_mov,
               -m.monto AS monto_neto_mov, 'Devolución de #' || d.movimiento_id ||
                   CASE WHEN r.reponer THEN ' con reposición' ELSE ' sin reposición' END AS modificadores_aplicados
        FROM devoluciones_detalle r JOIN movimientos m ON m.id = r.movimiento_id
        JOIN detalle_movimientos d ON d.id = r.detalle_id JOIN productos p ON p.id = d.producto_id
        JOIN usuarios u ON u.id = m.usuario_id JOIN cajas c ON c.id = m.caja_id
        ${where} ORDER BY m.id, d.id
    `, params);
}

function* prorratearPorMovimiento(lineas, devueltas) {
    const grupos = new Map();
    for (const linea of lineas) {
        if (!grupos.has(linea.movimiento_id)) grupos.set(linea.movimiento_id, []);
        grupos.get(linea.movimiento_id).push(linea);
    }

    for (const [movimientoId, grupo] of grupos) {
        const [cabecera] = grupo;
        const reparto = prorratearDescuentoTicket({
            subtotalBruto: cabecera.subtotal_bruto_mov,
            descuentoTotal: cabecera.descuento_total_mov,
            montoNeto: cabecera.monto_neto_mov,
            lineas: grupo
        });
        if (!reparto.length) {
            console.warn(`[reportes] Movimiento ${movimientoId} excluido del reparto por producto por datos inconsistentes.`);
        }
        yield { grupo, reparto };
    }
    if (devueltas.length) yield { grupo: devueltas, reparto: devueltas };
}

// Única lectura que puede cruzar sedes. La selección se vuelve a autorizar
// dentro de la transacción del actor y no cambia la vista operativa de escritura.
async function resumenSedes({ sedes, desde = null, hasta = null } = {}) {
    const sede = await sedeOperacion(undefined, true);
    if (!sede?.operativa) throw denegar();
    const consolidado = sedes !== undefined;
    if (consolidado && (!sede.consolidar || sede.rol !== 'propietario' || !Array.isArray(sedes) ||
        !sedes.length || sedes.some(id => !['string','number'].includes(typeof id) ||
            !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id))))) throw denegar();
    const ids = consolidado ? sedes.map(String) : [sede.id];
    if (new Set(ids).size !== ids.length || [desde, hasta].some(d => d !== null &&
        (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d))) || (desde && hasta && desde > hasta)) throw denegar();
    const alcance = await allQuery(`SELECT s.id, s.codigo FROM sucursal_accesos a JOIN sucursales s
        ON s.id=a.sede_id AND s.tenant_id=a.tenant_id
        WHERE a.tenant_id=$1 AND a.usuario_id=$2 AND a.sede_id=ANY($3::bigint[])
            AND a.activo AND (NOT $4 OR a.consolidar) ORDER BY s.id FOR SHARE OF a, s`,
    [sede.tenantId, sede.usuarioId, ids, consolidado]);
    if (alcance.length !== ids.length) throw denegar();
    const importes = await allQuery(`
        WITH hechos AS (
            SELECT t.sede_id, m.estado, m.categoria_contable AS categoria, m.tipo, m.monto, ${cmvMovimiento('operacion.')},
                pagos.efectivo, pagos.qr
            FROM sucursal_turnos t JOIN operacion.movimientos m ON m.caja_id=t.turno_id
            CROSS JOIN LATERAL (
                SELECT sum(p.monto) FILTER (WHERE metodo_pago='efectivo') AS efectivo,
                       sum(p.monto) FILTER (WHERE metodo_pago='qr') AS qr
                FROM operacion.movimientos_pagos p WHERE p.movimiento_id=m.id
            ) pagos
            WHERE t.tenant_id=$1 AND t.sede_id=ANY($2::bigint[])
              AND ($3::date IS NULL OR m.fecha_hora >= ($3::date::timestamp AT TIME ZONE 'America/La_Paz'))
              AND ($4::date IS NULL OR m.fecha_hora < (($4::date + 1)::timestamp AT TIME ZONE 'America/La_Paz'))
        )
        SELECT s.id AS "sedeId",
            count(*) FILTER (WHERE estado='anulado')::int AS anulados,
            count(*) FILTER (WHERE estado='completado' AND categoria='venta')::int AS tickets,
            COALESCE(sum(CASE WHEN categoria='venta' THEN monto WHEN categoria='devolucion' THEN -monto END)
                FILTER (WHERE estado='completado'),0) AS ventas,
            COALESCE(sum(costo_cmv) FILTER (WHERE estado='completado' AND categoria IN ('venta','devolucion')),0) AS cmv,
            COALESCE(sum(CASE WHEN tipo='egreso' THEN -efectivo ELSE efectivo END)
                FILTER (WHERE estado='completado'),0) AS efectivo,
            COALESCE(sum(CASE WHEN tipo='egreso' THEN -qr ELSE qr END)
                FILTER (WHERE estado='completado'),0) AS qr
        FROM unnest($2::bigint[]) s(id) LEFT JOIN hechos h ON h.sede_id=s.id
        GROUP BY GROUPING SETS ((s.id), ()) ORDER BY s.id
    `, [sede.tenantId, ids, desde, hasta]);
    const existenciasActuales = await allQuery(`
        SELECT sede_id AS "sedeId", insumo_id AS "insumoId", sum(stock_actual) AS unidades,
            sum(stock_actual*costo_por_unidad) AS valor
        FROM operacion.saldos WHERE tenant_id=$1 AND sede_id=ANY($2::bigint[])
        GROUP BY GROUPING SETS ((sede_id,insumo_id),(insumo_id)) ORDER BY insumo_id, sede_id
    `, [sede.tenantId, ids]);
    const { sedeId, ...total } = importes.pop();
    return { alcance, desde, hasta, porSede: importes, total, existenciasActuales };
}

async function obtenerEstadisticasCaja(cajaId) {
    await sedeOperacion(undefined, true);
    await exigirTurno(cajaId);
    const config = await obtenerConfiguracionNegocio();
    const ivaPorc = Number(config?.iva_porcentaje ?? 13);
    const itPorc = Number(config?.it_porcentaje ?? 3);
    const itBase = config?.it_base === 'solo_facturadas' ? 'solo_facturadas' : 'todas_las_ventas';

    // Solo contamos ventas comerciales de productos para no distorsionar ingresos con reposiciones de efectivo.
    // Los importes de IVA e IT respetan el snapshot congelado en cada movimiento al momento de la venta.
    const kpiVentas = await getQuery(
        `SELECT COUNT(m.id) as cantidad_tickets,
                COALESCE(SUM(m.subtotal_bruto), 0) as subtotal_bruto_ventas,
                COALESCE(SUM(m.descuento_total), 0) as descuentos_totales,
                COALESCE(SUM(m.monto), 0) as ventas_totales,
                COALESCE(SUM(CASE WHEN m.tipo_comprobante = 'factura'
                    AND m.fiscal_ambito IS NOT NULL AND btrim(m.fiscal_ambito) NOT IN ('', '0')
                    AND m.nro_factura IS NOT NULL AND btrim(m.nro_factura) NOT IN ('', '0')
                    AND m.cuf_autorizacion IS NOT NULL AND btrim(m.cuf_autorizacion) NOT IN ('', '0')
                    THEN m.monto ELSE 0 END), 0) as ventas_facturadas,
                COALESCE(SUM(CASE WHEN m.tipo_comprobante = 'factura'
                    AND NOT (m.fiscal_ambito IS NOT NULL AND btrim(m.fiscal_ambito) NOT IN ('', '0')
                        AND m.nro_factura IS NOT NULL AND btrim(m.nro_factura) NOT IN ('', '0')
                        AND m.cuf_autorizacion IS NOT NULL AND btrim(m.cuf_autorizacion) NOT IN ('', '0'))
                    THEN m.monto ELSE 0 END), 0) as ventas_factura_pendiente,
                COALESCE(SUM(CASE WHEN COALESCE(m.tipo_comprobante, 'recibo') != 'factura' THEN m.monto ELSE 0 END), 0) as ventas_recibo,
                COALESCE(SUM(
                    CASE
                        WHEN m.regimen_tributario IS NOT NULL THEN COALESCE(m.iva_monto, 0)
                        WHEN m.tipo_comprobante = 'factura' THEN ${redondeoSql('m.monto * ($1 / 100.0)')}
                        ELSE 0
                    END
                ), 0) as debito_fiscal_iva,
                COALESCE(SUM(
                    CASE
                        WHEN m.regimen_tributario IS NOT NULL THEN COALESCE(m.it_monto, 0)
                        WHEN m.tipo_comprobante = 'factura' THEN ${redondeoSql('m.monto * ($2 / 100.0)')}
                        ELSE 0
                    END
                ), 0) as impuesto_transacciones_it
         FROM movimientos m
         WHERE m.caja_id = $3 AND m.tipo = 'ingreso' AND m.estado = 'completado'
           AND COALESCE(m.categoria_contable, 'venta') = 'venta'
           AND EXISTS (SELECT 1 FROM detalle_movimientos d WHERE d.movimiento_id = m.id)`,
        [ivaPorc, itPorc, cajaId]
    );

    const kpiEgresos = await getQuery(
        `SELECT COALESCE(SUM(monto), 0) as total_egresos,
                COALESCE(SUM(monto) FILTER (WHERE categoria_contable = 'devolucion'), 0) AS devoluciones,
                COALESCE(SUM(CASE WHEN COALESCE(categoria_contable, 'gasto_operativo') = 'gasto_operativo' THEN monto ELSE 0 END), 0) as gastos_operativos,
                COALESCE(SUM(CASE WHEN tipo_comprobante = 'factura' THEN monto ELSE 0 END), 0) as egresos_facturados,
                COALESCE(SUM(
                    CASE
                        WHEN regimen_tributario IS NOT NULL THEN COALESCE(iva_monto, 0)
                        WHEN tipo_comprobante = 'factura' THEN ${redondeoSql('monto * ($1 / 100.0)')}
                        ELSE 0
                    END
                ), 0) as credito_fiscal_iva_egresos
         FROM movimientos WHERE caja_id = $2 AND tipo = 'egreso' AND estado = 'completado'`,
        [ivaPorc, cajaId]
    );

    const kpiReposiciones = await getQuery(
        `SELECT COALESCE(SUM(monto), 0) as total_reposiciones
         FROM movimientos m
         WHERE m.caja_id = $1 AND m.tipo = 'ingreso' AND m.estado = 'completado'
           AND (m.categoria_contable = 'aporte_cambio' OR NOT EXISTS (SELECT 1 FROM detalle_movimientos d WHERE d.movimiento_id = m.id))`,
        [cajaId]
    );

    const productosActivos = await allQuery(
        `SELECT id, nombre, categoria FROM productos WHERE activo = 1 ORDER BY id ASC`
    );
    const lineasTurno = await allQuery(
        `SELECT d.id as detalle_id,
                d.movimiento_id,
                d.producto_id,
                d.cantidad,
                d.costo_unitario,
                ${importesProrrateoSql}
         FROM detalle_movimientos d
         INNER JOIN movimientos m ON d.movimiento_id = m.id
         WHERE m.caja_id = $1
           AND m.tipo = 'ingreso'
           AND m.estado = 'completado'
           AND COALESCE(m.categoria_contable, 'venta') = 'venta'
         ORDER BY d.movimiento_id ASC, d.id ASC`,
        [cajaId]
    );

    const mapaProd = new Map();
    for (const p of productosActivos) {
        mapaProd.set(p.id, {
            id: Number(p.id),
            nombre: p.nombre,
            categoria: p.categoria,
            unidades_vendidas: 0,
            ingresos_generados: 0,
            ganancia_generada: 0
        });
    }

    let costoTotalVentas = 0;
    const devueltas = await obtenerLineasDevueltas('WHERE m.caja_id = $1', [cajaId]);
    for (const { grupo, reparto } of prorratearPorMovimiento(lineasTurno, devueltas)) {
        // También cuentan los costos de tickets sin desglose fiable de descuento.
        for (const lin of grupo) costoTotalVentas = sumarImportes(costoTotalVentas, lin.costo_total);
        for (const lin of reparto) {
            const ingresoNetoLinea = lin.ingreso_neto;
            const gananciaLinea = restarImportes(ingresoNetoLinea, lin.costo_total);

            let reg = mapaProd.get(lin.producto_id);
            if (!reg) {
                reg = {
                    id: Number(lin.producto_id),
                    nombre: `Producto #${lin.producto_id}`,
                    categoria: '',
                    unidades_vendidas: 0,
                    ingresos_generados: 0,
                    ganancia_generada: 0
                };
                mapaProd.set(lin.producto_id, reg);
            }
            reg.unidades_vendidas = Number((reg.unidades_vendidas + Number(lin.cantidad || 0)).toFixed(4));
            reg.ingresos_generados = sumarImportes(reg.ingresos_generados, ingresoNetoLinea);
            reg.ganancia_generada = sumarImportes(reg.ganancia_generada, gananciaLinea);
        }
    }

    const rendimientoProductos = Array.from(mapaProd.values()).sort((a, b) => b.unidades_vendidas - a.unidades_vendidas);

    const ventasTotales = redondear2(kpiVentas.ventas_totales);
    const subtotalBrutoVentas = redondear2(kpiVentas.subtotal_bruto_ventas || ventasTotales);
    const descuentosTotales = redondear2(kpiVentas.descuentos_totales || 0);
    const ventasFacturadas = redondear2(kpiVentas.ventas_facturadas || 0);
    const ventasFacturaPendiente = redondear2(kpiVentas.ventas_factura_pendiente || 0);
    const ventasRecibo = redondear2(kpiVentas.ventas_recibo || 0);
    const totalEgresos = redondear2(kpiEgresos.total_egresos);
    const egresosFacturados = redondear2(kpiEgresos.egresos_facturados || 0);
    const totalReposiciones = redondear2(kpiReposiciones.total_reposiciones);

    const ticketPromedio = kpiVentas.cantidad_tickets > 0
        ? ventasTotales / kpiVentas.cantidad_tickets
        : 0;

    // El arqueo conserva cobros y egresos íntegros. La utilidad descuenta cada devolución una vez.
    const totalDevoluciones = redondear2(kpiEgresos.devoluciones);
    const ventasNetas = restarImportes(ventasTotales, totalDevoluciones);
    const gananciaBruta = restarImportes(ventasNetas, costoTotalVentas);
    const flujoNeto = restarImportes(gananciaBruta, restarImportes(totalEgresos, totalDevoluciones));
    const gastosOperativos = redondear2(kpiEgresos.gastos_operativos);
    const resultadoOperativoEstimado = restarImportes(gananciaBruta, gastosOperativos);
    const flujoNetoCaja = redondear2(ventasTotales + totalReposiciones - totalEgresos);

    const debitoFiscalIva = redondear2(kpiVentas.debito_fiscal_iva);
    const impuestoTransaccionesIt = redondear2(kpiVentas.impuesto_transacciones_it);
    const documentosCompra = await obtenerComprasFacturadasRCV({ cajaId });
    const creditoFiscalIvaEgresos = redondear2(documentosCompra
        .filter((c) => c.origen === 'egreso')
        .reduce((s, c) => s + Number(c.credito_fiscal), 0));

    return {
        subtotalBrutoVentas,
        descuentosTotales,
        ventasTotales,
        totalDevoluciones,
        ventasNetas,
        ventasFacturadas,
        ventasFacturaPendiente,
        ventasRecibo,
        cantidadTickets: Number(kpiVentas.cantidad_tickets),
        ticketPromedio: redondear2(ticketPromedio),
        costoTotalVentas,
        gananciaBruta,
        totalEgresos,
        gastosOperativos,
        egresosFacturados,
        totalReposiciones,
        resultadoOperativoEstimado,
        flujoNeto,
        flujoNetoCaja,
        flujoNetoOperativo: resultadoOperativoEstimado,
        debitoFiscalIva,
        impuestoTransaccionesIt,
        creditoFiscalIvaEgresos,
        ivaPorcentaje: ivaPorc,
        itPorcentaje: itPorc,
        itBase,
        regimenTributario: config?.regimen_tributario || 'simplificado_control_interno',
        productosMasVendidos: rendimientoProductos.filter(p => p.unidades_vendidas > 0),
        productosSinRotacion: rendimientoProductos.filter(p => p.unidades_vendidas === 0)
    };
}

async function obtenerDesgloseMetodosPago(cajaId) {
    await sedeOperacion(undefined, true);
    await exigirTurno(cajaId);
    // Fuente de verdad del dinero: tabla movimientos_pagos vinculada a ventas comerciales completadas
    const pagosVentas = await allQuery(
        `SELECT mp.metodo_pago,
                COUNT(DISTINCT m.id) as transacciones,
                COALESCE(SUM(mp.monto), 0) as total,
                COALESCE(SUM((SELECT SUM(r.monto) FROM movimientos_pagos r WHERE r.pago_origen_id = mp.id)), 0) AS devuelto
         FROM movimientos_pagos mp
         INNER JOIN movimientos m ON mp.movimiento_id = m.id
         WHERE m.caja_id = $1
           AND m.tipo = 'ingreso'
           AND m.estado = 'completado'
           AND COALESCE(m.categoria_contable, 'venta') = 'venta'
           AND EXISTS (SELECT 1 FROM detalle_movimientos d WHERE d.movimiento_id = m.id)
         GROUP BY mp.metodo_pago`,
        [cajaId]
    );

    const orden = { efectivo: 1, qr: 2 };
    const filasActivas = pagosVentas
        .filter((f) => Number(f.total || 0) > 0)
        .sort((a, b) => (orden[a.metodo_pago] || 99) - (orden[b.metodo_pago] || 99));
    const sumaTotal = filasActivas.reduce((acc, f) => acc + Number(f.total || 0), 0);

    return filasActivas.map((f) => ({
        metodoPago: f.metodo_pago,
        transacciones: Number(f.transacciones || 0),
        montoTotal: redondear2(f.total),
        ...(f.devuelto > 0 ? { montoDevuelto: f.devuelto, montoNeto: restarImportes(f.total, f.devuelto) } : {}),
        porcentaje: sumaTotal > 0 ? Number(((Number(f.total) / sumaTotal) * 100).toFixed(1)) : 0
    }));
}

async function obtenerTendenciasVentas() {
    await sedeOperacion(undefined, true);
    const hora = `TO_CHAR(${horaBoliviaSql('m.fecha_hora')}, 'HH24:00')`;
    const hoy = diaLocal('CURRENT_TIMESTAMP');
    const inicioSemana = `TO_CHAR(${horaBoliviaSql('CURRENT_TIMESTAMP')}::date - 7, 'YYYY-MM-DD')`;
    const ventasPorHora = await allQuery(
        `SELECT ${hora} as hora,
                COUNT(id) as cantidad_tickets,
                ${redondeoSql('SUM(monto)')} as total_vendido
         FROM movimientos m
         WHERE m.tipo = 'ingreso' AND m.estado = 'completado'
           AND COALESCE(m.categoria_contable, 'venta') = 'venta'
           AND EXISTS (SELECT 1 FROM detalle_movimientos d WHERE d.movimiento_id = m.id)
           AND ${diaLocal('m.fecha_hora')} = ${hoy}
         GROUP BY hora
         ORDER BY hora ASC`
    );

    const comparativaSemanal = await allQuery(
        `SELECT ${diaLocal('m.fecha_hora')} as fecha,
                COUNT(CASE WHEN m.tipo = 'ingreso' AND COALESCE(m.categoria_contable, 'venta') = 'venta' THEN m.id END) as cantidad_tickets,
                ${redondeoSql("SUM(CASE WHEN m.tipo = 'ingreso' AND COALESCE(m.categoria_contable, 'venta') = 'venta' THEN m.monto ELSE 0 END)")} as ingresos,
                ${redondeoSql("SUM(CASE WHEN m.tipo = 'egreso' THEN m.monto ELSE 0 END)")} as egresos
         FROM movimientos m
         WHERE m.estado = 'completado'
           AND ${diaLocal('m.fecha_hora')} >= ${inicioSemana}
         GROUP BY fecha
         ORDER BY fecha ASC`
    );

    const normalizarTickets = (fila) => ({ ...fila, cantidad_tickets: Number(fila.cantidad_tickets) });
    return {
        ventasPorHora: ventasPorHora.map(normalizarTickets),
        comparativaSemanal: comparativaSemanal.map(normalizarTickets)
    };
}

function sanitizarTextoCSV(valor) {
    const str = String(valor ?? '');
    // Evitar inyección de fórmulas en Excel si empieza con =, +, - o @
    const protegido = /^[=+\-@]/.test(str.trimStart()) ? `'${str}` : str;
    return `"${protegido.replace(/"/g, '""')}"`;
}

function construirClausulaFiltroMovimientos(cajaId = null, filtros = {}, aliasMov = 'm', aliasCaja = 'c') {
    const condiciones = [];
    const params = [];

    if (cajaId) {
        condiciones.push(`${aliasMov}.caja_id = $${params.length + 1}`);
        params.push(Number(cajaId));
    }
    if (filtros?.desde && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.desde).trim())) {
        condiciones.push(`${diaLocal(`${aliasMov}.fecha_hora`)} >= $${params.length + 1}`);
        params.push(String(filtros.desde).trim());
    }
    if (filtros?.hasta && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.hasta).trim())) {
        condiciones.push(`${diaLocal(`${aliasMov}.fecha_hora`)} <= $${params.length + 1}`);
        params.push(String(filtros.hasta).trim());
    }
    if (filtros?.usuarioId && Number.isFinite(Number(filtros.usuarioId)) && Number(filtros.usuarioId) > 0) {
        condiciones.push(`${aliasMov}.usuario_id = $${params.length + 1}`);
        params.push(Number(filtros.usuarioId));
    }
    if (filtros?.cajaFisicaId && Number.isFinite(Number(filtros.cajaFisicaId)) && Number(filtros.cajaFisicaId) > 0 && aliasCaja) {
        condiciones.push(`${aliasCaja}.caja_fisica_id = $${params.length + 1}`);
        params.push(Number(filtros.cajaFisicaId));
    }

    return {
        whereSql: condiciones.length > 0 ? `WHERE ${condiciones.join(' AND ')}` : '',
        params
    };
}

async function generarReporteCSV(cajaId = null, filtros = {}) {
    await exigirSedeUnica();
    const negocio = await obtenerConfiguracionNegocio();
    const ivaPorc = Number(negocio?.iva_porcentaje ?? 13);
    const itPorc = Number(negocio?.it_porcentaje ?? 3);
    const { whereSql, params } = construirClausulaFiltroMovimientos(cajaId, filtros, 'm', 'c');

    const filas = await allQuery(
        `SELECT m.id,
                m.caja_id,
                cf.nombre as caja_nombre,
                ${fechaHoraLocal('m.fecha_hora')} as fecha_hora,
                COALESCE(u.nombre, '—') as operador,
                m.tipo,
                COALESCE(m.categoria_contable, CASE WHEN m.tipo = 'egreso' THEN 'gasto_operativo' ELSE 'venta' END) as categoria_contable,
                m.metodo_pago,
                COALESCE(m.tipo_comprobante, 'recibo') as tipo_comprobante,
                COALESCE(m.nro_factura, '') as nro_factura,
                m.fiscal_ambito,
                m.cuf_autorizacion,
                COALESCE(m.cliente_nit_ci, '') as cliente_nit_ci,
                COALESCE(m.cliente_razon_social, '') as cliente_razon_social,
                m.cliente_tipo_documento,
                m.cliente_excepcion_identificacion,
                m.proveedor_nit_snapshot,
                m.proveedor_nombre_snapshot,
                COALESCE(m.subtotal_bruto, m.monto) as subtotal_bruto,
                COALESCE(m.descuento_total, 0) as descuento_total,
                m.monto,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'efectivo'), m.monto_efectivo, CASE WHEN m.metodo_pago = 'efectivo' THEN m.monto ELSE 0 END) as monto_efectivo,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'qr'), m.monto_qr, CASE WHEN m.metodo_pago = 'qr' THEN m.monto ELSE 0 END) as monto_qr,
                COALESCE(m.referencia_qr, '') as referencia_qr,
                COALESCE(m.monto_recibido, 0) as monto_recibido,
                COALESCE(m.cambio, 0) as cambio,
                m.regimen_tributario,
                m.iva_monto,
                m.it_monto,
                ${cmvMovimientoSql},
                m.estado,
                COALESCE(ua.nombre, '') as anulado_por_nombre,
                COALESCE(${fechaHoraLocal('m.fecha_anulacion')}, '') as fecha_anulacion,
                COALESCE(m.motivo_anulacion, '') as motivo_anulacion,
                m.descripcion
         FROM movimientos m
         LEFT JOIN cajas c ON m.caja_id = c.id
         LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
         LEFT JOIN usuarios u ON m.usuario_id = u.id
         LEFT JOIN usuarios ua ON m.anulado_por = ua.id
         ${whereSql}
         ORDER BY m.id DESC`,
        params
    );

    const cabeceras = [
        'ID_Movimiento', 'Nro_Turno', 'Caja_Estacion', 'Fecha_Hora', 'Operador',
        'Tipo', 'Categoria_Contable', 'Metodo_Pago', 'Tipo_Comprobante', 'Nro_Factura',
        'NIT_CI', 'Razon_Social', 'Subtotal_Bs', 'Descuento_Bs', 'Monto_Bs',
        'Monto_Efectivo_Bs', 'Monto_QR_Bs', 'Referencia_QR',
        'Recibido_Bs', 'Cambio_Bs', 'Costo_CMV_Bs', 'Utilidad_Bruta_Bs',
        'IVA_Bs', 'IT_Bs', 'Regimen_Tributario',
        'Estado', 'Anulado_Por', 'Fecha_Anulacion', 'Motivo_Anulacion', 'Descripcion'
    ].join(';');

    const lineas = filas.map((fila) => {
        const r = protegerEfectivoHistorico(fila);
        const esCompletado = r.estado === 'completado';
        const esVenta = r.tipo === 'ingreso' && r.categoria_contable === 'venta';
        const esVentaCompletada = esCompletado && esVenta;
        const montoNum = Number(r.monto || 0);
        const devolucion = esCompletado && r.categoria_contable === 'devolucion';
        const costoCmv = esVentaCompletada || devolucion ? redondear2(r.costo_cmv) : 0;
        const utilidadBruta = esVentaCompletada || devolucion ? restarImportes(devolucion ? -montoNum : montoNum, costoCmv) : 0;
        const tieneSnapshot = r.regimen_tributario !== null && r.regimen_tributario !== undefined;
        const ivaNum = esCompletado
            ? (tieneSnapshot
                ? redondear2(r.iva_monto || 0)
                : (r.tipo_comprobante === 'factura' ? redondear2(montoNum * (ivaPorc / 100)) : 0))
            : 0;
        const itNum = esVentaCompletada
            ? (tieneSnapshot
                ? redondear2(r.it_monto || 0)
                : (r.tipo_comprobante === 'factura' ? redondear2(montoNum * (itPorc / 100)) : 0))
            : 0;

        return [
            r.id,
            r.caja_id,
            sanitizarTextoCSV(r.caja_nombre || 'Caja Principal'),
            r.fecha_hora || '',
            sanitizarTextoCSV(r.operador || '—'),
            r.tipo,
            r.categoria_contable,
            r.metodo_pago,
            r.tipo_comprobante,
            sanitizarTextoCSV(r.nro_factura),
            sanitizarTextoCSV(r.cliente_nit_ci),
            sanitizarTextoCSV(r.cliente_razon_social),
            Number(r.subtotal_bruto || 0).toFixed(2),
            Number(r.descuento_total || 0).toFixed(2),
            montoNum.toFixed(2),
            Number(r.monto_efectivo || 0).toFixed(2),
            Number(r.monto_qr || 0).toFixed(2),
            sanitizarTextoCSV(r.referencia_qr),
            r.monto_recibido == null ? '' : Number(r.monto_recibido).toFixed(2),
            r.cambio == null ? '' : Number(r.cambio).toFixed(2),
            costoCmv.toFixed(2),
            utilidadBruta.toFixed(2),
            ivaNum.toFixed(2),
            itNum.toFixed(2),
            r.regimen_tributario || negocio?.regimen_tributario || 'simplificado_control_interno',
            r.estado,
            sanitizarTextoCSV(r.anulado_por_nombre),
            r.fecha_anulacion,
            sanitizarTextoCSV(r.motivo_anulacion),
            sanitizarTextoCSV(r.descripcion || '')
        ].join(';');
    });

    // Los metadatos pertenecen al nombre de archivo/respuesta HTTP. El CSV es
    // rectangular desde la primera fila, con montos como números importables.
    return '\uFEFF' + [cabeceras, ...lineas].join('\r\n');
}

async function obtenerMetadatosReporteCSV(cajaId = null, filtros = {}) {
    await exigirSedeUnica();
    const negocio = await obtenerConfiguracionNegocio();
    return {
        negocio: negocio?.nombre_negocio || 'Mi Negocio',
        nit: negocio?.nit_negocio || null,
        regimen: negocio?.regimen_tributario || 'simplificado_control_interno',
        periodo: { desde: filtros?.desde || null, hasta: filtros?.hasta || null, cajaId: cajaId || null },
        usuarioGenerador: filtros?.usuarioGenerador || 'Administrador / Sistema',
        moneda: 'BOB', separador: ';', zonaHoraria: ZONA_REPORTES,
        generadoEn: new Date().toISOString()
    };
}

async function generarReporteExcel(cajaId = null, filtros = {}) {
    await exigirSedeUnica();
    const margen = validarMargen(filtros.margen);
    const datos = await obtenerDatosReporteExcel(cajaId, filtros);
    // Los adjuntos y reportes de turno conservan el alcance de caja.
    if (!cajaId) {
        const desde = filtros.desde?.slice(0, 7);
        const hasta = filtros.hasta?.slice(0, 7) || mesConsulta({});
        const meses = await proyeccionesMensuales(desde, hasta);
        datos.margen = margen;
        datos.mesesServicios = meses.map(m => {
            const [anio, mes] = m.mes.split('-').map(Number);
            const ultimoDia = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
            const completo = !filtros.usuarioId && !filtros.cajaFisicaId &&
                (!filtros.desde || filtros.desde <= m.mes + '-01') &&
                (!filtros.hasta || filtros.hasta >= m.mes + '-' + ultimoDia);
            return { ...m, completo };
        });
    }
    return generarReporteExcelDesdeDatos(datos);
}

async function obtenerDatosReporteExcel(cajaId, filtros) {
    await exigirSedeUnica();
    const datos = await cargarDatosReporteExcel(cajaId, filtros);
    // El libro general convertiría un reparto ausente en importes de cero.
    return { ...datos, detallesVentas: datos.detallesVentas.filter((d) => d.ingreso_neto !== null) };
}

async function cargarDatosReporteExcel(cajaId, filtros) {
    const negocio = await obtenerConfiguracionNegocio();
    const usuarioGenerador = filtros?.usuarioGenerador || 'Administrador / Sistema';

    const { whereSql: whereMov, params: paramsMov } = construirClausulaFiltroMovimientos(cajaId, filtros, 'm', 'c');

    const movimientos = await allQuery(
        `SELECT m.id,
                m.caja_id,
                cf.nombre as caja_nombre,
                ${fechaHoraLocal('m.fecha_hora')} as fecha_hora,
                COALESCE(u.nombre, '—') as operador,
                m.tipo,
                COALESCE(m.categoria_contable, CASE WHEN m.tipo = 'egreso' THEN 'gasto_operativo' ELSE 'venta' END) as categoria_contable,
                m.metodo_pago,
                COALESCE(m.tipo_comprobante, 'recibo') as tipo_comprobante,
                COALESCE(m.nro_factura, '') as nro_factura,
                m.fiscal_ambito,
                m.cuf_autorizacion,
                COALESCE(m.cliente_nit_ci, '') as cliente_nit_ci,
                COALESCE(m.cliente_razon_social, '') as cliente_razon_social,
                m.cliente_tipo_documento,
                m.cliente_excepcion_identificacion,
                m.proveedor_nit_snapshot,
                m.proveedor_nombre_snapshot,
                COALESCE(m.subtotal_bruto, m.monto) as subtotal_bruto,
                COALESCE(m.descuento_total, 0) as descuento_total,
                m.monto,
                COALESCE(pagos.total, 0) AS pagos_registrados,
                COALESCE(pagos.efectivo, m.monto_efectivo, CASE WHEN m.metodo_pago = 'efectivo' THEN m.monto ELSE 0 END) as monto_efectivo,
                COALESCE(pagos.qr, m.monto_qr, CASE WHEN m.metodo_pago = 'qr' THEN m.monto ELSE 0 END) as monto_qr,
                COALESCE(m.referencia_qr, '') as referencia_qr,
                COALESCE(m.monto_recibido, 0) as monto_recibido,
                COALESCE(m.cambio, 0) as cambio,
                m.regimen_tributario,
                COALESCE(m.iva_porcentaje, 0) as iva_porcentaje,
                COALESCE(m.it_porcentaje, 0) as it_porcentaje,
                m.iva_monto,
                m.it_monto,
                ${cmvMovimientoSql},
                m.estado,
                COALESCE(ua.nombre, '') as anulado_por_nombre,
                COALESCE(${fechaHoraLocal('m.fecha_anulacion')}, '') as fecha_anulacion,
                COALESCE(m.motivo_anulacion, '') as motivo_anulacion,
                m.descripcion
         FROM movimientos m
         LEFT JOIN cajas c ON m.caja_id = c.id
         LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
         LEFT JOIN usuarios u ON m.usuario_id = u.id
         LEFT JOIN usuarios ua ON m.anulado_por = ua.id
         CROSS JOIN LATERAL (
             SELECT SUM(mp.monto) AS total,
                    SUM(mp.monto) FILTER (WHERE mp.metodo_pago = 'efectivo') AS efectivo,
                    SUM(mp.monto) FILTER (WHERE mp.metodo_pago = 'qr') AS qr
             FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id
         ) pagos
         ${whereMov}
         ORDER BY m.id DESC`,
        paramsMov
    );

    const condCajas = [];
    const paramsCajas = [];
    if (cajaId) {
        condCajas.push(`c.id = $${paramsCajas.length + 1}`);
        paramsCajas.push(Number(cajaId));
    }
    if (filtros?.desde && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.desde).trim())) {
        condCajas.push(`${diaLocal('c.fecha_apertura')} >= $${paramsCajas.length + 1}`);
        paramsCajas.push(String(filtros.desde).trim());
    }
    if (filtros?.hasta && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.hasta).trim())) {
        condCajas.push(`${diaLocal('c.fecha_apertura')} <= $${paramsCajas.length + 1}`);
        paramsCajas.push(String(filtros.hasta).trim());
    }
    if (filtros?.usuarioId && Number.isFinite(Number(filtros.usuarioId)) && Number(filtros.usuarioId) > 0) {
        condCajas.push(`c.usuario_id = $${paramsCajas.length + 1}`);
        paramsCajas.push(Number(filtros.usuarioId));
    }
    if (filtros?.cajaFisicaId && Number.isFinite(Number(filtros.cajaFisicaId)) && Number(filtros.cajaFisicaId) > 0) {
        condCajas.push(`c.caja_fisica_id = $${paramsCajas.length + 1}`);
        paramsCajas.push(Number(filtros.cajaFisicaId));
    }
    const whereCajas = condCajas.length > 0 ? `WHERE ${condCajas.join(' AND ')}` : '';

    const cajas = await allQuery(
        `SELECT c.id,
                cf.nombre as caja_nombre,
                COALESCE(u.nombre, '—') as cajero,
                ${fechaHoraLocal('c.fecha_apertura')} as fecha_apertura,
                ${fechaHoraLocal('c.fecha_cierre')} as fecha_cierre,
                c.estado,
                c.monto_inicial,
                c.efectivo_esperado,
                c.efectivo_real,
                c.diferencia_efectivo,
                c.qr_esperado,
                c.qr_real,
                c.diferencia_qr,
                COALESCE(c.observaciones_cierre, '') as observaciones_cierre,
                c.veces_reabierta,
                COALESCE(c.historial_reaperturas, '') as historial_reaperturas
         FROM cajas c
         LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
         LEFT JOIN usuarios u ON c.usuario_id = u.id
         ${whereCajas}
         ORDER BY c.id DESC`,
        paramsCajas
    );

    const precioAdicional = `(CASE WHEN dmm.precio_adicional = TRUNC(dmm.precio_adicional)
                 THEN dmm.precio_adicional::text || '.0' ELSE dmm.precio_adicional::text END)`;
    const textoModificador = `dmm.nombre || (CASE WHEN dmm.precio_adicional > 0 THEN ' (+Bs ' || ${precioAdicional} || ')' ELSE '' END)`;
    const agruparModificadores = `STRING_AGG(${textoModificador}, ', ' ORDER BY dmm.id)`;
    const detallesVentasRaw = await allQuery(
        `SELECT d.id as detalle_id,
                m.id as movimiento_id,
                m.caja_id,
                ${fechaHoraLocal('m.fecha_hora')} as fecha_hora,
                COALESCE(u.nombre, '—') as operador,
                d.producto_id,
                p.nombre as producto_nombre,
                p.categoria as producto_categoria,
                p.tipo_inventario,
                d.cantidad,
                d.precio_unitario,
                d.costo_unitario,
                ${importesProrrateoSql},
                m.metodo_pago,
                m.estado,
                COALESCE((
                    SELECT ${agruparModificadores}
                    FROM detalle_movimientos_modificadores dmm
                    WHERE dmm.detalle_movimiento_id = d.id
                ), '') as modificadores_aplicados
         FROM detalle_movimientos d
         INNER JOIN movimientos m ON d.movimiento_id = m.id
         LEFT JOIN cajas c ON m.caja_id = c.id
         INNER JOIN productos p ON d.producto_id = p.id
         LEFT JOIN usuarios u ON m.usuario_id = u.id
         ${whereMov ? whereMov + ' AND' : 'WHERE'} m.tipo = 'ingreso' AND COALESCE(m.categoria_contable, 'venta') = 'venta'
         ORDER BY m.id ASC, d.id ASC`,
        paramsMov
    );

    const detallesVentasProcesados = [];
    const mapaRentabilidadProd = new Map();

    const devueltas = await obtenerLineasDevueltas(whereMov, paramsMov);
    for (const { grupo, reparto } of prorratearPorMovimiento(detallesVentasRaw, devueltas)) {
        for (const lin of reparto.length ? reparto : grupo) {
            const costoTotalLinea = lin.costo_total;
            if (!reparto.length) {
                // El resumen mensual suma el CMV de todas las líneas completadas, incluso sin reparto.
                detallesVentasProcesados.push({
                    detalle_id: lin.detalle_id, estado: lin.estado, costo_total: costoTotalLinea, ingreso_neto: null
                });
                continue;
            }
            const { subtotal: subLinea, ingreso_neto: ingresoNetoLinea, descuento_prorrateado: descuentoProrrateado } = lin;
            const utilidadBrutaNeta = restarImportes(ingresoNetoLinea, costoTotalLinea);

            detallesVentasProcesados.push({
                ...lin,
                subtotal_bruto_mov: Number(lin.subtotal_bruto_mov),
                descuento_total_mov: Number(lin.descuento_total_mov),
                monto_neto_mov: Number(lin.monto_neto_mov),
                costo_total: costoTotalLinea,
                utilidad_bruta: utilidadBrutaNeta
            });

            if (lin.estado === 'completado') {
                if (!mapaRentabilidadProd.has(lin.producto_id)) {
                    mapaRentabilidadProd.set(lin.producto_id, {
                        producto_id: lin.producto_id,
                        producto_nombre: lin.producto_nombre,
                        categoria: lin.producto_categoria || 'Sin categoría',
                        tipo_inventario: lin.tipo_inventario,
                        unidades_vendidas: 0,
                        subtotal_bruto: 0,
                        descuento_prorrateado: 0,
                        ingreso_neto: 0,
                        costo_cmv: 0,
                        ganancia_bruta: 0
                    });
                }
                const accP = mapaRentabilidadProd.get(lin.producto_id);
                accP.unidades_vendidas = Number((accP.unidades_vendidas + Number(lin.cantidad || 0)).toFixed(4));
                accP.subtotal_bruto = sumarImportes(accP.subtotal_bruto, subLinea);
                accP.descuento_prorrateado = sumarImportes(accP.descuento_prorrateado, descuentoProrrateado);
                accP.ingreso_neto = sumarImportes(accP.ingreso_neto, ingresoNetoLinea);
                accP.costo_cmv = sumarImportes(accP.costo_cmv, costoTotalLinea);
                accP.ganancia_bruta = sumarImportes(accP.ganancia_bruta, utilidadBrutaNeta);
            }
        }
    }

    const detallesVentas = detallesVentasProcesados.sort((a, b) => b.detalle_id - a.detalle_id);
    const rentabilidadPorProducto = Array.from(mapaRentabilidadProd.values()).sort((a, b) => b.ingreso_neto - a.ingreso_neto);

    const condInsumos = [`mi.tipo IN ('compra', 'merma')`];
    const paramsCompras = [];
    if (filtros?.desde && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.desde).trim())) {
        const indice = paramsCompras.push(String(filtros.desde).trim());
        condInsumos.push(`${diaLocal('mi.fecha_hora')} >= $${indice}`);
    }
    if (filtros?.hasta && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.hasta).trim())) {
        const indice = paramsCompras.push(String(filtros.hasta).trim());
        condInsumos.push(`${diaLocal('mi.fecha_hora')} <= $${indice}`);
    }

    const comprasYMermasInsumos = await allQuery(
        `SELECT 'INS-' || mi.id as id,
                'Insumo / Materia Prima' as origen,
                i.nombre as item_nombre,
                i.unidad_medida,
                mi.tipo,
                ${fechaHoraLocal('mi.fecha_hora')} as fecha_hora,
                mi.fecha_hora as fecha_orden,
                mi.cantidad,
                mi.costo_unitario,
                ${redondeoSql('COALESCE(NULLIF(mi.monto_total_compra, 0), mi.cantidad * mi.costo_unitario)')} as monto_total,
                COALESCE(mi.proveedor_nombre, '') as proveedor_nombre,
                COALESCE(mi.proveedor_nit, '') as proveedor_nit,
                COALESCE(mi.nro_factura_compra, '') as nro_factura_compra,
                COALESCE(mi.con_factura, 0) as con_factura,
                mi.motivo
         FROM movimientos_insumos mi
         INNER JOIN insumos i ON mi.insumo_id = i.id
         WHERE ${condInsumos.join(' AND ')}
         ORDER BY mi.fecha_hora DESC`,
        paramsCompras
    );

    const condKardexIns = [];
    const paramsKardexIns = [];
    if (filtros?.desde && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.desde).trim())) {
        condKardexIns.push(`${diaLocal('mi.fecha_hora')} >= $${paramsKardexIns.length + 1}`);
        paramsKardexIns.push(String(filtros.desde).trim());
    }
    if (filtros?.hasta && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.hasta).trim())) {
        condKardexIns.push(`${diaLocal('mi.fecha_hora')} <= $${paramsKardexIns.length + 1}`);
        paramsKardexIns.push(String(filtros.hasta).trim());
    }
    const whereKardexIns = condKardexIns.length > 0 ? `WHERE ${condKardexIns.join(' AND ')}` : '';

    const kardexCronologicoInsumos = await allQuery(
        `SELECT mi.id,
                mi.insumo_id,
                i.nombre as insumo_nombre,
                i.unidad_medida,
                mi.movimiento_id,
                COALESCE(u.nombre, 'Sistema') as operador,
                mi.tipo,
                ${fechaHoraLocal('mi.fecha_hora')} as fecha_hora,
                mi.cantidad,
                mi.stock_resultante,
                mi.costo_unitario,
                COALESCE(NULLIF(mi.costo_promedio_resultante, 0), mi.costo_unitario, i.costo_por_unidad, 0) as costo_promedio_resultante,
                COALESCE(mi.monto_total_compra, ${redondeoSql('mi.cantidad * mi.costo_unitario')}) as monto_total,
                COALESCE(mi.proveedor_nombre, '') as proveedor_nombre,
                COALESCE(mi.nro_factura_compra, '') as nro_factura_compra,
                mi.motivo
         FROM movimientos_insumos mi
         INNER JOIN insumos i ON mi.insumo_id = i.id
         LEFT JOIN usuarios u ON mi.usuario_id = u.id
         LEFT JOIN movimientos m ON mi.movimiento_id = m.id
         ${whereKardexIns}
         ORDER BY mi.id ASC`,
        paramsKardexIns
    );

    const insumosKardex = await allQuery(
        `SELECT i.id,
                i.nombre,
                'Insumo / Receta' as clase,
                i.unidad_medida,
                i.stock_actual,
                i.costo_por_unidad as costo_unitario,
                ${redondeoSql('i.stock_actual * i.costo_por_unidad')} as valor_total,
                i.stock_seguridad,
                i.tiempo_entrega_dias,
                COALESCE((SELECT ${fechaHoraLocal('MAX(fecha_hora)')} FROM movimientos_insumos WHERE insumo_id = i.id), ${fechaHoraLocal()}) as fecha_actualizacion
         FROM insumos i
         WHERE i.activo = 1
         ORDER BY i.nombre ASC`
    );

    const comprasRCV = await obtenerComprasFacturadasRCV({ desde: filtros?.desde, hasta: filtros?.hasta, cajaId });
    const pendientesRCV = validarComprasRCV(comprasRCV);

    const periodoTexto = cajaId
        ? `Turno de Caja #${cajaId}`
        : (filtros?.desde || filtros?.hasta ? `Desde ${filtros.desde || 'Inicio'} hasta ${filtros.hasta || 'Hoy'}` : 'Histórico Completo');
    return {
        negocio,
        usuarioGenerador,
        periodoTexto,
        movimientos: movimientos.map(protegerEfectivoHistorico),
        cajas,
        detallesVentas,
        rentabilidadPorProducto,
        comprasYMermasInsumos,
        kardexCronologicoInsumos,
        insumosKardex,
        comprasRCV,
        pendientesRCV,
    };
}


/**
 * Consulta unificada de compras y egresos facturados para el Registro de Compras y Ventas (RCV)
 * según el estándar de 22 columnas requerido por el SIAT (Bolivia).
 * Une mediante UNION ALL:
 *  1. Compras facturadas de inventario (movimientos_insumos)
 *  2. Egresos de caja facturados (movimientos)
 *
 * @param {Object} filtros - { desde, hasta, cajaId }
 * @returns {Promise<Array<Object>>} Registros con las 22 columnas base del SIAT + metadatos
 */
async function obtenerComprasFacturadasRCV({ desde, hasta, cajaId } = {}) {
    await exigirSedeUnica();
    const condIns = [
        `mi.tipo = 'compra'`,
        `COALESCE(mi.con_factura, 0) = 1`
    ];


    const condEgr = [
        `m.tipo = 'egreso'`,
        `m.tipo_comprobante = 'factura'`,
        `m.estado = 'completado'`,
        `NOT EXISTS (SELECT 1 FROM movimientos_insumos mi WHERE mi.movimiento_id = m.id AND COALESCE(mi.con_factura, 0) = 1)`
    ];
    const params = [];

    if (desde && /^\d{4}-\d{2}-\d{2}$/.test(String(desde).trim())) {
        const indice = params.push(String(desde).trim());
        condIns.push(`COALESCE(mi.fecha_factura, ${horaBoliviaSql('mi.fecha_hora')}::date) >= $${indice}::date`);
        condEgr.push(`COALESCE(m.fecha_factura, ${horaBoliviaSql('m.fecha_hora')}::date) >= $${indice}::date`);
    }

    if (hasta && /^\d{4}-\d{2}-\d{2}$/.test(String(hasta).trim())) {
        const indice = params.push(String(hasta).trim());
        condIns.push(`COALESCE(mi.fecha_factura, ${horaBoliviaSql('mi.fecha_hora')}::date) <= $${indice}::date`);
        condEgr.push(`COALESCE(m.fecha_factura, ${horaBoliviaSql('m.fecha_hora')}::date) <= $${indice}::date`);
    }

    if (cajaId !== undefined && cajaId !== null && String(cajaId).trim() !== '') {
        const indice = params.push(Number(cajaId));
        condIns.push(`m.caja_id = $${indice}`);
        condEgr.push(`m.caja_id = $${indice}`);
    }

    const sql = `
        SELECT * FROM (
            SELECT 'INS-' || mi.id AS id,
                   'insumo' AS origen,
                   m.caja_id AS caja_id,
                   mi.movimiento_id AS movimiento_id,
                   ${fechaHoraLocal('mi.fecha_hora')} AS fecha_hora,
                   TO_CHAR(mi.fecha_factura, 'DD/MM/YYYY') AS fecha_factura,
                   NULLIF(TRIM(mi.proveedor_nit), '') AS nit_proveedor,
                   NULLIF(TRIM(mi.proveedor_nombre), '') AS razon_social_proveedor,
                   NULLIF(TRIM(mi.nro_factura_compra), '') AS nro_factura,
                   '0' AS nro_dui_dim,
                   NULLIF(TRIM(mi.nro_autorizacion_cuf), '') AS nro_autorizacion_cuf,
                   ${redondeoSql('COALESCE(NULLIF(mi.monto_total_compra, 0), mi.cantidad * mi.costo_unitario)')} AS importe_total_compra,
                   0.0 AS importe_ice,
                   0.0 AS importe_iehd,
                   0.0 AS importe_ipj,
                   0.0 AS tasas,
                   0.0 AS otro_no_sujeto_credito_fiscal,
                   0.0 AS importes_exentos,
                   0.0 AS importe_gravado_tasa_cero,
                   ${redondeoSql('COALESCE(NULLIF(mi.monto_total_compra, 0), mi.cantidad * mi.costo_unitario)')} AS subtotal,
                   0.0 AS descuentos,
                   0.0 AS importe_gift_card,
                   ${redondeoSql('COALESCE(NULLIF(mi.monto_total_compra, 0), mi.cantidad * mi.costo_unitario)')} AS importe_base_credito_fiscal,
                   m.iva_monto AS credito_snapshot,
                   m.iva_porcentaje AS porcentaje_snapshot,
                   m.regimen_tributario AS regimen_snapshot,
                   COALESCE(mi.tipo_compra, 1) AS tipo_compra,
                   COALESCE(NULLIF(TRIM(mi.codigo_control), ''), '0') AS codigo_control
            FROM movimientos_insumos mi
            LEFT JOIN movimientos m ON mi.movimiento_id = m.id
            WHERE ${condIns.join(' AND ')}

            UNION ALL

            SELECT 'EGR-' || m.id AS id,
                   'egreso' AS origen,
                   m.caja_id AS caja_id,
                   m.id AS movimiento_id,
                   ${fechaHoraLocal('m.fecha_hora')} AS fecha_hora,
                   TO_CHAR(m.fecha_factura, 'DD/MM/YYYY') AS fecha_factura,
                   NULLIF(TRIM(m.proveedor_nit_snapshot), '') AS nit_proveedor,
                   NULLIF(TRIM(m.proveedor_nombre_snapshot), '') AS razon_social_proveedor,
                   NULLIF(TRIM(m.nro_factura), '') AS nro_factura,
                   '0' AS nro_dui_dim,
                   NULLIF(TRIM(m.cuf_autorizacion), '') AS nro_autorizacion_cuf,
                   ${redondeoSql('m.monto')} AS importe_total_compra,
                   0.0 AS importe_ice,
                   0.0 AS importe_iehd,
                   0.0 AS importe_ipj,
                   0.0 AS tasas,
                   0.0 AS otro_no_sujeto_credito_fiscal,
                   0.0 AS importes_exentos,
                   0.0 AS importe_gravado_tasa_cero,
                   ${redondeoSql('m.monto')} AS subtotal,
                   0.0 AS descuentos,
                   0.0 AS importe_gift_card,
                   ${redondeoSql('m.monto')} AS importe_base_credito_fiscal,
                   m.iva_monto AS credito_snapshot,
                   m.iva_porcentaje AS porcentaje_snapshot,
                   m.regimen_tributario AS regimen_snapshot,
                   COALESCE(m.tipo_compra, 1) AS tipo_compra,
                   COALESCE(NULLIF(TRIM(m.codigo_control), ''), '0') AS codigo_control
            FROM movimientos m
            WHERE ${condEgr.join(' AND ')}
        ) AS compras_facturadas
        ORDER BY fecha_hora ASC, id ASC
    `;

    const filas = await allQuery(sql, params);
    const config = await obtenerConfiguracionNegocio();
    const porDocumento = new Map();
    for (const fila of filas) {
        // Varias líneas de insumo de una factura representan un documento.
        // Un egreso del mismo proveedor/documento es su pago, no otra compra.
        const nit = String(fila.nit_proveedor || '').trim();
        const numero = String(fila.nro_factura || '').trim();
        const cuf = String(fila.nro_autorizacion_cuf || '').trim();
        const identidad = nit && numero && cuf && !['0'].includes(nit) && numero !== '0' && cuf !== '0'
            ? `${nit}|${numero}|${cuf}` : fila.id;
        const previo = porDocumento.get(identidad);
        if (previo) {
            if (fila.origen === 'egreso' && previo.origen === 'insumo') continue;
            if (fila.origen === 'insumo' && previo.origen === 'egreso') {
                porDocumento.set(identidad, fila);
                continue;
            }
            if (fila.origen === 'insumo' && previo.origen === 'insumo') {
                for (const campo of ['importe_total_compra', 'subtotal', 'importe_base_credito_fiscal']) {
                    previo[campo] = redondear2(Number(previo[campo]) + Number(fila[campo]));
                }
                previo.id += `,${fila.id}`;
                continue;
            }
            if (fila.origen === 'egreso' && previo.origen === 'egreso') {
                // Dos egresos pueden ser pagos parciales de una sola factura.
                // Sin el total del documento no es seguro sumarlos para RCV.
                previo.documento_duplicado = true;
                continue;
            }
        }
        porDocumento.set(identidad, { ...fila });
    }

    return [...porDocumento.values()].map((fila, index) => ({
        nro: index + 1,
        fecha_factura: fila.fecha_factura,
        nit_proveedor: fila.nit_proveedor ? String(fila.nit_proveedor) : '',
        razon_social_proveedor: fila.razon_social_proveedor,
        nro_factura: fila.nro_factura ? String(fila.nro_factura) : '',
        nro_dui_dim: String(fila.nro_dui_dim),
        nro_autorizacion_cuf: fila.nro_autorizacion_cuf ? String(fila.nro_autorizacion_cuf) : '',
        importe_total_compra: redondear2(fila.importe_total_compra),
        importe_ice: redondear2(fila.importe_ice),
        importe_iehd: redondear2(fila.importe_iehd),
        importe_ipj: redondear2(fila.importe_ipj),
        tasas: redondear2(fila.tasas),
        otro_no_sujeto_credito_fiscal: redondear2(fila.otro_no_sujeto_credito_fiscal),
        importes_exentos: redondear2(fila.importes_exentos),
        importe_gravado_tasa_cero: redondear2(fila.importe_gravado_tasa_cero),
        subtotal: redondear2(fila.subtotal),
        descuentos: redondear2(fila.descuentos),
        importe_gift_card: redondear2(fila.importe_gift_card),
        importe_base_credito_fiscal: redondear2(fila.importe_base_credito_fiscal),
        credito_fiscal: calcularCreditoFiscalDocumento({
            base: fila.importe_base_credito_fiscal,
            porcentaje: fila.regimen_snapshot ? fila.porcentaje_snapshot : (config?.iva_porcentaje ?? 13),
            snapshot: fila.regimen_snapshot ? fila.credito_snapshot : null,
            modo: 'estimado'
        }),
        credito_estimado: !fila.regimen_snapshot,
        documento_duplicado: Boolean(fila.documento_duplicado),
        tipo_compra: Number(fila.tipo_compra),
        codigo_control: String(fila.codigo_control),
        // Metadatos auxiliares de trazabilidad
        id: fila.id,
        origen: fila.origen,
        caja_id: fila.caja_id === null ? null : Number(fila.caja_id),
        movimiento_id: fila.movimiento_id === null ? null : Number(fila.movimiento_id),
        fecha_hora: fila.fecha_hora
    }));
}

function validarComprasRCV(compras) {
    const pendientes = [];
    for (const c of compras) {
        const campos = [];
        const fecha = String(c.fecha_factura || '');
        const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(fecha);
        const fechaReal = match && (() => {
            const d = new Date(Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1])));
            return d.getUTCFullYear() === Number(match[3]) && d.getUTCMonth() === Number(match[2]) - 1 && d.getUTCDate() === Number(match[1]);
        })();
        if (!fechaReal) campos.push('fecha de factura real');
        if (!/^\d+$/.test(String(c.nit_proveedor || '').trim()) || /^0+$/.test(String(c.nit_proveedor || '').trim())) campos.push('NIT del proveedor');
        if (!String(c.razon_social_proveedor || '').trim() || /^(SIN NOMBRE|0)$/i.test(String(c.razon_social_proveedor).trim())) campos.push('nombre del proveedor');
        if (!String(c.nro_factura || '').trim() || String(c.nro_factura).trim() === '0') campos.push('número de factura');
        if (!String(c.nro_autorizacion_cuf || '').trim() || String(c.nro_autorizacion_cuf).trim() === '0') campos.push('autorización/CUF');
        if (!Number.isFinite(c.importe_total_compra) || c.importe_total_compra <= 0 ||
            !Number.isFinite(c.importe_base_credito_fiscal) || c.importe_base_credito_fiscal < 0 ||
            c.importe_base_credito_fiscal > c.importe_total_compra) campos.push('montos de factura');
        if (c.documento_duplicado) campos.push('factura repetida en egresos; verificar importe total y pagos');
        if (campos.length) pendientes.push({ id: c.id, origen: c.origen, campos });
    }
    return pendientes;
}

function exigirComprasRCVValidas(compras) {
    const pendientes = validarComprasRCV(compras);
    if (pendientes.length) {
        const error = new Error(`Hay ${pendientes.length} factura(s) de compra con datos pendientes. Complete los campos indicados antes de exportar.`);
        error.status = 422;
        error.pendientes = pendientes;
        throw error;
    }
}

/**
 * Genera el archivo del Registro de Compras y Ventas (RCV) - Compras en formato plano (.txt)
 * delimitado por pipes (|) conforme a la especificación técnica oficial del SIAT (Bolivia).
 * Consta de 22 columnas separadas por 21 caracteres pipe '|', sin cabecera.
 *
 * @param {Object} params - { desde, hasta, cajaId, usuarioGenerador }
 * @returns {Promise<string>} Contenido del archivo TXT en UTF-8
 */
async function generarRCVComprasTXT({ desde, hasta, cajaId, usuarioGenerador } = {}) {
    const compras = await obtenerComprasFacturadasRCV({ desde, hasta, cajaId });
    exigirComprasRCVValidas(compras);

    const sanitizarPipe = (val) => String(val ?? '').replace(/[\r\n|]/g, ' ').trim();
    const sanitizarCodigoPipe = (val) => String(val ?? '').replace(/[\r\n|\s]/g, '').trim();

    const lineas = compras.map((c, index) => {
        const correlativo = index + 1;

        const fecha = c.fecha_factura;
        const nitProveedor = sanitizarCodigoPipe(c.nit_proveedor);
        const razonSocial = sanitizarPipe(c.razon_social_proveedor);
        const nroFactura = sanitizarCodigoPipe(c.nro_factura);
        const nroDuiDim = sanitizarCodigoPipe(c.nro_dui_dim) || '0';
        const nroAutorizacionCuf = sanitizarCodigoPipe(c.nro_autorizacion_cuf);

        const importeTotal = redondear2(c.importe_total_compra).toFixed(2);
        const ice = redondear2(c.importe_ice).toFixed(2);
        const iehd = redondear2(c.importe_iehd).toFixed(2);
        const ipj = redondear2(c.importe_ipj).toFixed(2);
        const tasas = redondear2(c.tasas).toFixed(2);
        const noSujeto = redondear2(c.otro_no_sujeto_credito_fiscal).toFixed(2);
        const exentas = redondear2(c.importes_exentos).toFixed(2);
        const tasaCero = redondear2(c.importe_gravado_tasa_cero).toFixed(2);
        const subtotal = redondear2(c.subtotal).toFixed(2);
        const descuentos = redondear2(c.descuentos).toFixed(2);
        const giftCard = redondear2(c.importe_gift_card).toFixed(2);
        const baseCreditoFiscal = redondear2(c.importe_base_credito_fiscal).toFixed(2);
        const creditoFiscal = redondear2(c.credito_fiscal).toFixed(2);
        const tipoCompra = Number(c.tipo_compra) || 1;
        const codigoControl = sanitizarCodigoPipe(c.codigo_control) || '0';

        const columnas = [
            correlativo,
            fecha,
            nitProveedor,
            razonSocial,
            nroFactura,
            nroDuiDim,
            nroAutorizacionCuf,
            importeTotal,
            ice,
            iehd,
            ipj,
            tasas,
            noSujeto,
            exentas,
            tasaCero,
            subtotal,
            descuentos,
            giftCard,
            baseCreditoFiscal,
            creditoFiscal,
            tipoCompra,
            codigoControl
        ];

        return columnas.join('|');
    });

    return lineas.join('\r\n');
}

/**
 * Genera el archivo oficial RCV Compras en formato Excel (.xlsx) estructurado
 * con las 22 columnas normativas del SIAT y tipos numéricos exactos para importación / auditoría.
 *
 * @param {Object} params - { desde, hasta, cajaId, usuarioGenerador }
 * @returns {Promise<Buffer>} Buffer binario del archivo Excel
 */
async function generarRCVComprasExcel({ desde, hasta, cajaId, usuarioGenerador } = {}) {
    const negocio = await obtenerConfiguracionNegocio();
    const compras = await obtenerComprasFacturadasRCV({ desde, hasta, cajaId });
    exigirComprasRCVValidas(compras);

    return construirRCVComprasExcel({ negocio, usuarioGenerador, compras });
}

function leerReporteProveedorCSV(contenido) {
    if (!contenido || !String(contenido).trim()) return [];
    const texto = String(contenido).replace(/^\uFEFF/, '');
    const primera = texto.split(/\r?\n/, 1)[0];
    const separador = (primera.match(/;/g) || []).length > (primera.match(/,/g) || []).length ? ';' : ',';
    const filas = [];
    let fila = [], campo = '', comillas = false;
    for (let i = 0; i < texto.length; i++) {
        const c = texto[i];
        if (c === '"') {
            if (comillas && texto[i + 1] === '"') { campo += '"'; i++; }
            else comillas = !comillas;
        } else if (c === separador && !comillas) {
            fila.push(campo); campo = '';
        } else if ((c === '\n' || c === '\r') && !comillas) {
            if (c === '\r' && texto[i + 1] === '\n') i++;
            fila.push(campo); campo = '';
            if (fila.some((x) => x.trim())) filas.push(fila);
            fila = [];
        } else campo += c;
    }
    if (comillas) throw new Error('El CSV del proveedor tiene comillas sin cerrar');
    fila.push(campo);
    if (fila.some((x) => x.trim())) filas.push(fila);
    if (!filas.length) return [];
    const normalizar = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const cabeceras = filas.shift().map(normalizar);
    const elegir = (nombres) => nombres.map((n) => cabeceras.indexOf(n)).find((n) => n >= 0);
    const indices = {
        cuf: elegir(['cuf', 'codigoúnicodefactura', 'codigounicodefactura']),
        numero: elegir(['numerofactura', 'nrofactura', 'numero', 'nro']),
        importe: elegir(['importetotal', 'importe', 'monto', 'total']),
        estado: elegir(['estado', 'estadocumento']),
        tipo: elegir(['tipodocumento', 'tipodocumentoidentidad', 'tipodoc']),
        comprador: elegir(['nitci', 'nitcicomprador', 'numerodocumento', 'documentocomprador', 'nitcomprador']),
        excepcion: elegir(['excepcionvalidada', 'excepcionaceptada', 'codigoexcepcionvalidado'])
    };
    for (const campoObligatorio of ['cuf', 'numero', 'importe', 'estado', 'tipo', 'comprador']) {
        if (indices[campoObligatorio] === undefined) throw new Error(`El CSV del proveedor requiere la columna ${campoObligatorio}`);
    }
    return filas.map((valores, index) => {
        const valor = (clave) => indices[clave] === undefined ? '' : String(valores[indices[clave]] || '').trim();
        const importe = Number(valor('importe').replace(',', '.'));
        if (!Number.isFinite(importe)) throw new Error(`Importe inválido en fila ${index + 2} del proveedor`);
        return { cuf: valor('cuf'), numero: valor('numero'), importe: redondear2(importe),
            estado: valor('estado').toLowerCase(), tipo: valor('tipo').toUpperCase(),
            comprador: valor('comprador'), excepcion: /^(si|sí|true|1|validada|aceptada)$/i.test(valor('excepcion')) };
    });
}

function conciliarVentasProveedor(ventas, reporteProveedor) {
    const porCuf = new Map();
    const porNumero = new Map();
    for (const externo of reporteProveedor) {
        if (externo.cuf) {
            if (!porCuf.has(externo.cuf)) porCuf.set(externo.cuf, []);
            porCuf.get(externo.cuf).push(externo);
        }
        if (externo.numero) {
            if (!porNumero.has(externo.numero)) porNumero.set(externo.numero, []);
            porNumero.get(externo.numero).push(externo);
        }
    }
    const usados = new Set();
    const diferencias = [];
    for (const venta of ventas.filter((m) => m.tipo_comprobante === 'factura')) {
        const cuf = String(venta.cuf_autorizacion || '').trim();
        const numero = String(venta.nro_factura || '').trim();
        const candidatos = cuf ? porCuf.get(cuf) : porNumero.get(numero);
        const externo = candidatos?.find((x) => !usados.has(x));
        const problemas = [];
        const tipo = String(venta.cliente_tipo_documento || '').toUpperCase();
        const comprador = String(venta.cliente_nit_ci || '').trim();
        if (!cuf || !numero || !String(venta.fiscal_ambito || '').trim()) problemas.push('identidad fiscal interna pendiente');
        if (!tipo || !comprador) problemas.push('identificación del comprador pendiente');
        if (!externo && reporteProveedor.length) problemas.push('no figura en reporte del proveedor');
        if (externo) {
            usados.add(externo);
            if (cuf !== externo.cuf || numero !== externo.numero) problemas.push('CUF o número diferente');
            if (redondear2(venta.monto) !== externo.importe) problemas.push('importe diferente');
            const estadoLocal = venta.estado === 'anulado' ? 'anulada' : 'emitida';
            const estadoExterno = externo.estado === 'anulado' ? 'anulada'
                : ['emitido', 'vigente', 'valida', 'válida'].includes(externo.estado) ? 'emitida' : externo.estado;
            if (estadoExterno !== estadoLocal) problemas.push('estado diferente');
            if (tipo !== externo.tipo || comprador !== externo.comprador) problemas.push('identificación del comprador diferente');
            if (tipo === 'EXCEPCION' && (!venta.cliente_excepcion_identificacion || !externo.excepcion)) problemas.push('excepción sin validación del proveedor');
        }
        diferencias.push({ id: venta.id, cuf, numero, importe_interno: Number(venta.monto),
            importe_proveedor: externo?.importe ?? null, estado_interno: venta.estado,
            estado_proveedor: externo?.estado || '', tipo_documento: tipo,
            comprador, diferencias: problemas.join('; ') || (reporteProveedor.length ? 'Coincide' : 'Cotejo pendiente') });
    }
    for (const externo of reporteProveedor.filter((x) => !usados.has(x))) {
        diferencias.push({ id: '', cuf: externo.cuf, numero: externo.numero, importe_interno: null,
            importe_proveedor: externo.importe, estado_interno: '', estado_proveedor: externo.estado,
            tipo_documento: externo.tipo, comprador: externo.comprador, diferencias: 'Solo en reporte del proveedor' });
    }
    return diferencias;
}

async function generarPaqueteMensualExcel({ mes, reporteProveedorCsv = '', usuarioGenerador = 'Administrador / Sistema', margen } = {}) {
    await exigirSedeUnica();
    const objetivo = validarMargen(margen);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(mes || ''))) {
        const error = new Error('Seleccione un mes válido con formato AAAA-MM'); error.status = 400; throw error;
    }
    const [anio, numeroMes] = mes.split('-').map(Number);
    const desde = `${mes}-01`;
    const hasta = `${mes}-${String(new Date(Date.UTC(anio, numeroMes, 0)).getUTCDate()).padStart(2, '0')}`;
    const datos = await cargarDatosReporteExcel(null, { desde, hasta, usuarioGenerador });
    const costosServicios = await obtenerProyeccionServicios({ mes });
    const { movimientos, comprasRCV, detallesVentas } = datos;
    const ventas = movimientos.filter((m) => m.tipo === 'ingreso' && m.categoria_contable === 'venta');
    const solicitudesMes = await allQuery(`SELECT sf.movimiento_id, sf.estado, sf.estado_proveedor,
        sf.cuf, sf.numero_fiscal, sf.fiscal_ambito, sf.fecha_emision, sf.url_comprobante,
        sf.monto_proveedor, sf.iva_proveedor, sf.iva_diferencia, sf.ultimo_error,
        m.iva_monto AS iva_local, m.iva_modo
        FROM solicitudes_fiscales sf JOIN movimientos m ON m.id = sf.movimiento_id
        WHERE ${diaLocal('m.fecha_hora')} BETWEEN $1 AND $2 ORDER BY m.id`, [desde, hasta]);
    const ajustesMes = await allQuery(`SELECT sf.movimiento_id, a.tipo, a.estado, a.cuf,
        a.numero_fiscal, a.motivo, a.monto, a.creado_en
        FROM ajustes_fiscales a JOIN solicitudes_fiscales sf ON sf.id = a.solicitud_id
        WHERE ${diaLocal('a.creado_en')} BETWEEN $1 AND $2 ORDER BY a.id`, [desde, hasta]);
    const egresos = movimientos.filter((m) => m.tipo === 'egreso');
    const pendientes = validarComprasRCV(comprasRCV);
    const cantidadComprasPendientes = pendientes.length;
    for (const venta of ventas.filter((v) => v.tipo_comprobante === 'factura')) {
        const campos = [];
        if (!venta.fiscal_ambito || !venta.nro_factura || !venta.cuf_autorizacion) campos.push('confirmación fiscal del emisor');
        if (!venta.cliente_tipo_documento || !venta.cliente_nit_ci) campos.push('identificación del comprador');
        if (venta.cliente_tipo_documento === 'EXCEPCION' && !venta.cliente_excepcion_identificacion) campos.push('motivo de excepción');
        if (campos.length) pendientes.push({ id: `VENTA-${venta.id}`, campos });
    }
    const pendientesIds = new Set(pendientes.map((p) => p.id));
    const reporteProveedor = leerReporteProveedorCSV(reporteProveedorCsv);
    const conciliacion = conciliarVentasProveedor(ventas, reporteProveedor);
    const pagos = await allQuery(
        `SELECT m.id AS venta_id, mp.metodo_pago, mp.monto, mp.referencia
         FROM movimientos_pagos mp JOIN movimientos m ON m.id = mp.movimiento_id
         WHERE m.tipo = 'ingreso' AND m.estado = 'completado'
           AND COALESCE(m.categoria_contable, 'venta') = 'venta'
           AND ${diaLocal('m.fecha_hora')} BETWEEN $1 AND $2 ORDER BY m.id, mp.id`, [desde, hasta]
    );
    const cajasMes = await allQuery(
        `SELECT c.id, ${fechaHoraLocal('c.fecha_apertura')} AS fecha_apertura,
                ${fechaHoraLocal('c.fecha_cierre')} AS fecha_cierre,
                c.efectivo_esperado, c.efectivo_real, c.diferencia_efectivo,
                c.qr_esperado, c.qr_real, c.diferencia_qr,
                c.veces_reabierta, c.historial_reaperturas
         FROM cajas c WHERE ${diaLocal('c.fecha_apertura')} BETWEEN $1 AND $2
            OR ${diaLocal('c.fecha_cierre')} BETWEEN $1 AND $2
            OR EXISTS (SELECT 1 FROM eventos_auditoria ea WHERE ea.entidad = 'cajas'
                AND ea.entidad_id = c.id AND ea.evento = 'reapertura'
                AND ${diaLocal('ea.ocurrido_en')} BETWEEN $1 AND $2)
         ORDER BY c.id`, [desde, hasta]
    );
    const reaperturasMes = await allQuery(
        `SELECT ea.entidad_id AS caja_id, ${fechaHoraLocal('ea.ocurrido_en')} AS fecha,
                COALESCE(u.nombre, '') AS actor, COALESCE(ea.motivo, '') AS motivo
         FROM eventos_auditoria ea LEFT JOIN usuarios u ON u.id = ea.actor_id
         WHERE ea.entidad = 'cajas' AND ea.evento = 'reapertura'
           AND ${diaLocal('ea.ocurrido_en')} BETWEEN $1 AND $2 ORDER BY ea.ocurrido_en`, [desde, hasta]
    );
    const anulacionesMes = await allQuery(
        `SELECT m.id, ${fechaHoraLocal('m.fecha_hora')} AS fecha_hora,
                ${fechaHoraLocal('m.fecha_anulacion')} AS fecha_anulacion,
                m.monto, m.motivo_anulacion
         FROM movimientos m WHERE m.estado = 'anulado'
           AND ${diaLocal('m.fecha_anulacion')} BETWEEN $1 AND $2 ORDER BY m.fecha_anulacion`, [desde, hasta]
    );
    return construirPaqueteMensualExcel({
        datos, mes, usuarioGenerador, ventas, solicitudesMes, ajustesMes, egresos, costosServicios, margen: objetivo,
        pendientes, cantidadComprasPendientes, pendientesIds, reporteProveedor,
        conciliacion, pagos, cajasMes, reaperturasMes, anulacionesMes, comprasRCV,
        detallesVentas
    });
}

module.exports = {
    resumenSedes,
    cmvLineaSql,
    importesProrrateoSql,
    prorratearPorMovimiento,
    obtenerEstadisticasCaja,
    obtenerDesgloseMetodosPago,
    obtenerTendenciasVentas,
    sanitizarTextoCSV,
    construirClausulaFiltroMovimientos,
    generarReporteCSV,
    obtenerMetadatosReporteCSV,
    generarReporteExcel,
    obtenerDatosReporteExcel,
    generarReporteExcelDesdeDatos,
    obtenerComprasFacturadasRCV,
    validarComprasRCV,
    generarRCVComprasTXT,
    generarRCVComprasExcel,
    generarPaqueteMensualExcel,
    leerReporteProveedorCSV,
    conciliarVentasProveedor
};
