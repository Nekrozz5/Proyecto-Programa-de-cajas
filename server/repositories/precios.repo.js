const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { enTransaccion, getQuery, allQuery } = require('./db');
const { ROLES_COMPRAS, normalizarFiltrosPrecios } = require('../domain/precios');

function exigir(condicion, mensaje, status) {
    if (!condicion) throw Object.assign(new Error(mensaje), { status });
}

async function obtenerHistorialPrecios(actor, filtros) {
    return enTransaccion(async () => {
        const { tenantId } = exigirContextoTenant();
        exigir(actor?.tenantId === tenantId && actor?.id, 'Acceso denegado.', 403);
        const usuario = await getQuery(
            'SELECT rol FROM usuarios WHERE tenant_id = $1 AND id = $2 AND activo = 1 FOR SHARE',
            [tenantId, actor.id]
        );
        exigir(usuario && ROLES_COMPRAS.includes(usuario.rol), 'Acceso denegado.', 403);
        const { insumoId, desde, hasta, proveedorClave, limite, antesDe } = normalizarFiltrosPrecios(filtros);
        const insumo = await getQuery('SELECT id, nombre, unidad_medida, activo FROM insumos WHERE id = $1 FOR SHARE', [insumoId]);
        exigir(insumo, 'Insumo no encontrado.', 404);
        if (antesDe !== null) {
            const cursor = await getQuery(`SELECT id FROM movimientos_insumos
                WHERE id = $1 AND insumo_id = $2 AND tipo = 'compra' AND movimiento_origen_id IS NULL`, [antesDe, insumoId]);
            exigir(cursor, 'Compra de referencia no encontrada.', 404);
        }

        // Una única instantánea de PostgreSQL compone la cadena vigente, su origen comercial
        // y la referencia anterior, incluso cuando esta cae fuera del intervalo visible.
        const filas = await allQuery(`
            WITH RECURSIVE versiones AS (
                SELECT id AS raiz, id, 1 AS version
                FROM movimientos_insumos
                WHERE insumo_id = $1 AND tipo = 'compra' AND movimiento_origen_id IS NULL
                  AND ($3::date IS NULL OR (fecha_hora AT TIME ZONE 'America/La_Paz')::date <= $3)
                UNION ALL
                SELECT v.raiz, m.id, v.version + 1
                FROM versiones v JOIN movimientos_insumos m ON m.movimiento_origen_id = v.id
                WHERE m.insumo_id = $1 AND m.tipo = 'compra' AND m.id > v.id
            ), vigentes AS (
                SELECT v.raiz, v.id, v.version, o.fecha_hora AS fecha, m.fecha_hora AS fecha_version,
                    i.id AS insumo_id, i.nombre AS insumo_nombre,
                    COALESCE(NULLIF(btrim(l.unidad_base), ''), NULLIF(btrim(i.unidad_medida), '')) AS unidad_base,
                    CASE WHEN l.orden IS NOT NULL THEN 'orden' ELSE 'catalogo_actual' END AS fuente_unidad,
                    COALESCE(NULLIF(btrim(oc.proveedor_nombre), ''), NULLIF(btrim(o.proveedor_nombre), '')) AS proveedor_nombre,
                    COALESCE(NULLIF(NULLIF(btrim(oc.proveedor_nit), ''), '0'), NULLIF(NULLIF(btrim(o.proveedor_nit), ''), '0')) AS proveedor_nit,
                    o.proveedor_id, o.con_factura, o.fecha_factura, o.nro_factura_compra,
                    o.nro_autorizacion_cuf, o.codigo_control, o.datos_fiscales_pendientes,
                    oc.referencia AS orden_referencia, oc.numero AS orden_numero, r.linea AS orden_linea,
                    CASE WHEN m.cantidad::text NOT IN ('NaN', 'Infinity', '-Infinity') THEN m.cantidad::text::numeric END AS cantidad_base,
                    CASE WHEN m.monto_total_compra::text NOT IN ('NaN', 'Infinity', '-Infinity') THEN m.monto_total_compra END AS costo_total,
                    m.costo_unitario AS costo_unitario_registrado,
                    m.nombre_presentacion_snapshot, m.cantidad_presentaciones, m.factor_base_snapshot
                FROM versiones v
                JOIN movimientos_insumos o ON o.id = v.raiz
                JOIN movimientos_insumos m ON m.id = v.id
                JOIN insumos i ON i.id = o.insumo_id
                LEFT JOIN ordenes_compra_recepciones r ON r.compra_id = o.id
                LEFT JOIN ordenes_compra oc ON oc.referencia = r.orden
                LEFT JOIN ordenes_compra_lineas l ON l.orden = r.orden AND l.linea = r.linea
                WHERE NOT EXISTS (SELECT 1 FROM movimientos_insumos s
                    WHERE s.insumo_id = $1 AND s.tipo = 'compra' AND s.movimiento_origen_id = v.id)
            ), precios AS (
                SELECT *, CASE WHEN proveedor_nit IS NOT NULL THEN 'nit:' || proveedor_nit
                    WHEN proveedor_id IS NOT NULL THEN 'proveedor:' || proveedor_id
                    ELSE 'sin-identificar:' || raiz END AS proveedor_clave,
                    CASE lower(unidad_base)
                        WHEN 'kg' THEN 'kilos' WHEN 'g' THEN 'gramos' WHEN 'mg' THEN 'miligramos'
                        WHEN 'l' THEN 'litros' WHEN 'ml' THEN 'mililitros'
                        WHEN 'm' THEN 'metros' WHEN 'cm' THEN 'centimetros'
                        ELSE lower(unidad_base) END AS unidad_comparacion,
                    CASE WHEN cantidad_base > 0 AND costo_total >= 0
                           AND NOT (costo_total = 0 AND costo_unitario_registrado <> 0)
                         THEN round(costo_total / cantidad_base, 6) END AS costo_unitario
                FROM vigentes
            ), referencias AS (
                SELECT raiz, lag(raiz) OVER historial AS anterior_id,
                    lag(costo_unitario) OVER historial AS anterior_costo,
                    lag(fuente_unidad) OVER historial AS anterior_fuente_unidad
                FROM precios
                WHERE proveedor_clave NOT LIKE 'sin-identificar:%' AND unidad_base IS NOT NULL
                    AND costo_unitario IS NOT NULL AND fecha IS NOT NULL
                WINDOW historial AS (PARTITION BY proveedor_clave, unidad_comparacion ORDER BY fecha, raiz)
            )
            SELECT p.raiz AS "compraId", p.id AS "compraVigenteId", p.version,
                to_char(p.fecha AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD HH24:MI:SS') AS fecha,
                to_char(p.fecha_version AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD HH24:MI:SS') AS "fechaVersion",
                p.proveedor_clave AS "proveedorClave", p.proveedor_nombre AS "proveedorNombre",
                p.proveedor_nit AS "proveedorNit", p.proveedor_id AS "proveedorId",
                p.unidad_base AS "unidadBase", p.unidad_comparacion AS "unidadComparacion", p.fuente_unidad AS "fuenteUnidad",
                p.cantidad_base AS "cantidadBase", p.costo_total AS "costoTotal", p.costo_unitario AS "costoUnitarioBase",
                'BOB' AS moneda, 'total_pagado' AS "criterioImpuestos",
                p.nombre_presentacion_snapshot AS "nombrePresentacion", p.cantidad_presentaciones AS "cantidadPresentaciones",
                p.factor_base_snapshot AS "factorBase",
                p.con_factura = 1 AS "conFactura", to_char(p.fecha_factura, 'YYYY-MM-DD') AS "fechaFactura",
                p.nro_factura_compra AS "nroFacturaCompra",
                p.nro_autorizacion_cuf AS "nroAutorizacionCuf", p.codigo_control AS "codigoControl",
                p.datos_fiscales_pendientes AS "datosFiscalesPendientes",
                p.orden_referencia AS "ordenReferencia", p.orden_numero AS "ordenNumero", p.orden_linea AS "ordenLinea",
                CASE WHEN p.orden_referencia IS NULL THEN 'compra_directa' ELSE 'recepcion_orden' END AS origen,
                a.anterior_id AS "compraAnteriorId", a.anterior_costo AS "costoAnterior",
                p.costo_unitario - a.anterior_costo AS "variacionAbsoluta",
                round((p.costo_unitario - a.anterior_costo) * 100 / NULLIF(a.anterior_costo, 0), 2) AS "variacionPorcentual",
                CASE WHEN p.proveedor_clave LIKE 'sin-identificar:%' THEN 'proveedor_sin_identificar'
                     WHEN p.unidad_base IS NULL THEN 'unidad_desconocida'
                     WHEN p.costo_unitario IS NULL THEN 'costo_no_disponible'
                     WHEN p.fecha IS NULL THEN 'fecha_desconocida'
                     WHEN a.anterior_id IS NULL THEN 'sin_anterior_comparable'
                     WHEN a.anterior_costo = 0 THEN 'anterior_cero'
                     ELSE NULL END AS "motivoSinComparacion",
                (p.fuente_unidad = 'catalogo_actual' OR a.anterior_fuente_unidad = 'catalogo_actual') IS TRUE AS "unidadInferida"
            FROM precios p LEFT JOIN referencias a USING (raiz)
            WHERE ($2::date IS NULL OR (p.fecha AT TIME ZONE 'America/La_Paz')::date >= $2)
              AND ($4::text IS NULL OR p.proveedor_clave = $4)
              AND ($6::bigint IS NULL OR (COALESCE(p.fecha, '-infinity'::timestamptz), p.raiz) <
                  (SELECT COALESCE(fecha_hora, '-infinity'::timestamptz), id FROM movimientos_insumos WHERE id = $6))
            ORDER BY p.fecha DESC NULLS LAST, p.raiz DESC LIMIT $5`,
        [insumoId, desde, hasta, proveedorClave, limite + 1, antesDe]);

        const compras = filas.slice(0, limite);
        return {
            insumo: { id: insumo.id, nombre: insumo.nombre, unidadActual: insumo.unidad_medida, activo: insumo.activo === 1 },
            compras,
            siguienteCursor: filas.length > limite ? compras.at(-1).compraId : null
        };
    });
}

module.exports = { obtenerHistorialPrecios };
