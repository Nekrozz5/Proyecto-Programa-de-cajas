/**
 * server/repositories/analiticas.repo.js
 * Repositorio de analíticas de alto valor y métricas de inteligencia comercial:
 * - Matriz de rendimiento de productos (Ingeniería de Menú / Clasificación BCG ejecutiva).
 * - Semáforo de reposición de inventario con sugerencia de compra y costos estimados.
 * - Radar de vencimiento informativo de insumos con alertas de urgencia.
 */

const {
    allQuery,
    redondear2
} = require('./db');
const { obtenerMargenesMatriz } = require('./margenes.repo');
const { exigirSedeUnica, sedeOperacion } = require('./sucursales.repo');
const { bolivianosACentavos, centavosABolivianos, restarCentavos } = require('../../lib/dinero');
const {
    diaLocalVencimientos, normalizarFechaVencimiento, calcularDiasHastaVencimiento
} = require('../domain/vencimientos');

const STOCK_EN_MINIMO_SQL = 'COALESCE(stock_actual, 0) <= COALESCE(stock_seguridad, 0)';
const INSUMO_CON_VENCIMIENTO_SQL = "i.activo = 1 AND i.stock_actual > 0 AND TRIM(i.fecha_vencimiento) <> ''";

/**
 * a) Matriz de Rendimiento de Productos
 * Analiza el desempeño de los productos vendidos en los últimos N días.
 * Agrupa por producto: unidades vendidas, ingresos totales, costo total (CMV) y margen unitario promedio (Bs).
 * Calcula promedios generales de volumen y margen.
 * Clasifica cada ítem en:
 * - 'lideres': Volumen >= Promedio y Margen >= Promedio
 * - 'volumen_bajo_margen': Volumen >= Promedio y Margen < Promedio
 * - 'alto_margen_impulsar': Volumen < Promedio y Margen >= Promedio
 * - 'bajo_rendimiento': Volumen < Promedio y Margen < Promedio
 * 
 * @param {number} [dias=30] Ventana temporal en días
 */
async function obtenerMatrizRendimiento(dias = 30) {
    await exigirSedeUnica();
    const diasValidados = Math.max(1, parseInt(dias, 10) || 30);
    const { filas, totales, sinDesglose } = await obtenerMargenesMatriz(diasValidados);
    const productos = filas.map((r) => {
        const unidades = r.unidadesNetas;
        const ingresos = r.ventasNetas;
        const costo = r.cmv;
        const margen = r.ganancia;
        const margenUnitario = unidades > 0 ? redondear2(margen / unidades) : 0;

        return {
            producto_id: r.clave,
            producto_nombre: r.nombre,
            categoria: r.categoria || 'General',
            tipo_inventario: r.tipoInventario,
            activo: r.activo,
            unidades_vendidas: unidades,
            ingresos_totales: ingresos,
            costo_total: costo,
            margen_total: margen,
            margen_unitario_promedio: margenUnitario,
            estado: 'bajo_rendimiento',
            clasificacion: 'bajo_rendimiento'
        };
    }).sort((a, b) => b.unidades_vendidas - a.unidades_vendidas ||
        b.ingresos_totales - a.ingresos_totales || a.producto_id - b.producto_id);

    const totalProductos = productos.length;
    const totalVolumen = totales.unidadesNetas;
    const promedioVolumen = totalProductos > 0 ? redondear2(totalVolumen / totalProductos) : 0;

    const totalMargenUnitario = productos.reduce((acc, p) => acc + p.margen_unitario_promedio, 0);
    const promedioMargen = totalProductos > 0 ? redondear2(totalMargenUnitario / totalProductos) : 0;

    for (const p of productos) {
        const esAltoVolumen = p.unidades_vendidas >= promedioVolumen;
        const esAltoMargen = p.margen_unitario_promedio >= promedioMargen;

        let estado;
        if (esAltoVolumen && esAltoMargen) {
            estado = 'lideres';
        } else if (esAltoVolumen && !esAltoMargen) {
            estado = 'volumen_bajo_margen';
        } else if (!esAltoVolumen && esAltoMargen) {
            estado = 'alto_margen_impulsar';
        } else {
            estado = 'bajo_rendimiento';
        }

        p.estado = estado;
        p.clasificacion = estado;
    }

    return {
        dias: diasValidados,
        promedios: {
            volumen: promedioVolumen,
            margen: promedioMargen
        },
        promedioVolumen,
        promedioMargen,
        totalProductos,
        totalUnidadesVendidas: totalVolumen,
        totalIngresos: centavosABolivianos(restarCentavos(
            bolivianosACentavos(totales.ventasNetas, { permitirNegativos: true }),
            bolivianosACentavos(sinDesglose.ventasNetas, { permitirNegativos: true }))),
        totalCMV: centavosABolivianos(restarCentavos(
            bolivianosACentavos(totales.cmv, { permitirNegativos: true }),
            bolivianosACentavos(sinDesglose.cmv, { permitirNegativos: true }))),
        sinDesglose,
        productos,
        cuadrantes: {
            lideres: productos.filter((p) => p.estado === 'lideres'),
            volumen_bajo_margen: productos.filter((p) => p.estado === 'volumen_bajo_margen'),
            alto_margen_impulsar: productos.filter((p) => p.estado === 'alto_margen_impulsar'),
            bajo_rendimiento: productos.filter((p) => p.estado === 'bajo_rendimiento')
        }
    };
}

/**
 * b) Semáforo de Reposición de Inventario
 * - Detecta insumos con stock_actual <= stock_seguridad (activo = 1)
 * - Calcula sugerencia_compra desde stock_seguridad y stock_actual
 * - Calcula costo_estimado_inversion = sugerencia_compra * costo_unitario
 * Con paginación interna devuelve solo los identificadores exactos para reconciliar avisos.
 */
async function obtenerSemaforoReposicion(pagina = null) {
    await sedeOperacion(undefined, true);
    const sqlInsumos = `
        SELECT 
            id,
            nombre,
            unidad_medida,
            COALESCE(stock_actual, 0) as stock_actual,
            COALESCE(stock_seguridad, 0) as stock_seguridad,
            COALESCE(costo_por_unidad, 0) as costo_por_unidad,
            tiempo_entrega_dias
        FROM insumos
        WHERE activo = 1
          AND ${STOCK_EN_MINIMO_SQL}
        ${pagina
            ? 'AND id > $1 ORDER BY id LIMIT $2'
            : 'ORDER BY (COALESCE(stock_actual, 0) - COALESCE(stock_seguridad, 0)) ASC, nombre ASC'}
    `;

    const rowsInsumos = await allQuery(sqlInsumos, pagina ? [pagina.despuesDe, pagina.limite] : []);
    if (pagina) return { idsInsumos: rowsInsumos.map(({ id }) => id) };

    const insumos = rowsInsumos.map((i) => {
        const stockActual = Number(i.stock_actual || 0);
        const stockSeguridad = Number(i.stock_seguridad || 0);
        const costoUnitario = Number(i.costo_por_unidad || 0);
        const sugerenciaCompra = redondear2(Math.max(0, (stockSeguridad * 1.5) - stockActual));
        const costoEstimadoInversion = redondear2(sugerenciaCompra * costoUnitario);

        return {
            id: Number(i.id),
            insumo_id: Number(i.id),
            nombre: i.nombre,
            tipo: 'insumo',
            tipo_inventario: 'insumo',
            categoria: 'Insumos',
            unidad_medida: i.unidad_medida || 'unidad',
            stock_actual: stockActual,
            stock_seguridad: stockSeguridad,
            costo_unitario: costoUnitario,
            sugerencia_compra: sugerenciaCompra,
            costo_estimado_inversion: costoEstimadoInversion,
            tiempo_entrega_dias: i.tiempo_entrega_dias || 1,
            estado_stock: stockActual <= 0 ? 'agotado' : 'bajo_minimo'
        };
    });

    const productos = [];
    const items = [...insumos];
    items.sort((a, b) => (a.stock_actual - a.stock_seguridad) - (b.stock_actual - b.stock_seguridad));

    const costoTotalInversion = redondear2(items.reduce((acc, it) => acc + it.costo_estimado_inversion, 0));

    return {
        productos,
        insumos,
        items,
        totalItems: items.length,
        costoEstimadoInversionTotal: costoTotalInversion,
        costoTotalInversion
    };
}

/**
 * c) Radar de Vencimientos
 * Consulta:
 * - Insumos con fecha_vencimiento no nula y stock_actual > 0.
 * Clasifica la urgencia en:
 * - 'vencido' (< 0 días)
 * - 'critico_7d' (0 a 7 días)
 * - 'alerta_15d' (8 a 15 días)
 * - 'atencion_30d' (16 a 30 días)
 * - 'vigente_mas_30d' (> 30 días)
 */
async function obtenerRadarVencimientos() {
    await sedeOperacion(undefined, true);
    const hoy = diaLocalVencimientos(new Date());
    const sqlInsumos = `
        SELECT 
            i.id as insumo_id,
            i.nombre as item_nombre,
            'Insumos' as categoria,
            i.unidad_medida,
            i.fecha_vencimiento,
            i.stock_actual,
            i.costo_por_unidad as costo_unitario
        FROM insumos i
        WHERE ${INSUMO_CON_VENCIMIENTO_SQL}
        ORDER BY i.fecha_vencimiento ASC, i.id ASC
    `;

    const rowsInsumos = await allQuery(sqlInsumos);
    const items = [];

    for (const i of rowsInsumos) {
        const diasRestantes = calcularDiasHastaVencimiento(normalizarFechaVencimiento(i.fecha_vencimiento), hoy);
        let urgencia;
        if (diasRestantes === null) {
            urgencia = 'atencion_30d';
        } else if (diasRestantes < 0) {
            urgencia = 'vencido';
        } else if (diasRestantes <= 7) {
            urgencia = 'critico_7d';
        } else if (diasRestantes <= 15) {
            urgencia = 'alerta_15d';
        } else if (diasRestantes <= 30) {
            urgencia = 'atencion_30d';
        } else {
            urgencia = 'vigente_mas_30d';
        }

        const stock = Number(i.stock_actual || 0);
        const costo = Number(i.costo_unitario || 0);

        items.push({
            id: Number(i.insumo_id),
            insumo_id: Number(i.insumo_id),
            nombre: i.item_nombre,
            tipo: 'insumo',
            origen: 'insumos',
            categoria: 'Insumos',
            unidad_medida: i.unidad_medida || 'unidad',
            fecha_vencimiento: i.fecha_vencimiento,
            stock_actual: stock,
            costo_unitario: costo,
            valor_en_riesgo: redondear2(stock * costo),
            dias_restantes: diasRestantes,
            urgencia,
            clasificacion_urgencia: urgencia
        });
    }

    items.sort((a, b) => {
        const da = a.dias_restantes !== null ? a.dias_restantes : 99999;
        const db = b.dias_restantes !== null ? b.dias_restantes : 99999;
        return da - db;
    });

    const alertas = items.filter((it) => 
        ['vencido', 'critico_7d', 'alerta_15d', 'atencion_30d'].includes(it.urgencia)
    );

    const grupos = {
        vencido: items.filter((it) => it.urgencia === 'vencido'),
        critico_7d: items.filter((it) => it.urgencia === 'critico_7d'),
        alerta_15d: items.filter((it) => it.urgencia === 'alerta_15d'),
        atencion_30d: items.filter((it) => it.urgencia === 'atencion_30d')
    };

    return {
        items,
        alertas,
        grupos,
        totalItems: items.length,
        totalAlertas: alertas.length,
        resumen: {
            vencidos: grupos.vencido.length,
            critico_7d: grupos.critico_7d.length,
            alerta_15d: grupos.alerta_15d.length,
            atencion_30d: grupos.atencion_30d.length,
            totalEnRiesgo: alertas.length
        }
    };
}

/**
 * Agregador unificado de métricas de inteligencia comercial.
 * @param {Object} [opciones]
 * @param {number} [opciones.dias=30]
 */
async function obtenerMetricasInteligencia(opciones = {}) {
    const dias = opciones?.dias !== undefined ? Number(opciones.dias) : 30;
    const [matrizRendimiento, semaforoReposicion, radarVencimientos] = await Promise.all([
        obtenerMatrizRendimiento(dias),
        obtenerSemaforoReposicion(),
        obtenerRadarVencimientos()
    ]);

    return {
        matrizRendimiento,
        semaforoReposicion,
        radarVencimientos
    };
}

module.exports = {
    obtenerMatrizRendimiento,
    obtenerSemaforoReposicion,
    STOCK_EN_MINIMO_SQL,
    INSUMO_CON_VENCIMIENTO_SQL,
    obtenerRadarVencimientos,
    obtenerMetricasInteligencia
};
