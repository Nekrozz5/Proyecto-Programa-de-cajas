const { allQuery } = require('./db');
const { validarCodigoBarras, resolverLectura } = require('../domain/barras');

// La caja y el lote evalúan la misma unidad, vigencia y opciones. Para el lote se
// añaden solo ID y código de las demás reservas en la misma instantánea.
function consultarBarras({ codigo, ids }) {
    const filtro = ids ? 'id = ANY($1::bigint[])' : 'codigo_barras = $1 LIMIT 2';
    const reservas = ids ? `
        UNION ALL
        SELECT id, codigo_barras, activo, NULL, NULL, NULL, NULL, NULL
        FROM productos WHERE codigo_barras IS NOT NULL AND NOT (id = ANY($1::bigint[]))
    ` : '';
    return allQuery(`
        WITH candidatos AS (
            SELECT id, codigo_barras, activo, nombre, precio, tipo_inventario, fecha_inicio_vigencia, fecha_fin_vigencia,
                   limite_maximo_activo, limite_unidades_restante
            FROM productos WHERE ${filtro}
        ), partes AS (
            SELECT id AS producto_id, id AS componente_id, 1::numeric AS cantidad
            FROM candidatos WHERE tipo_inventario <> 'combo'
            UNION ALL
            SELECT p.id, c.componente_producto_id, c.cantidad::numeric
            FROM candidatos p JOIN combo_componentes c ON c.combo_producto_id = p.id
            WHERE p.tipo_inventario = 'combo'
        ), requisitos AS (
            SELECT c.producto_id, r.insumo_id,
                   ROUND(SUM(c.cantidad * r.cantidad_requerida::numeric), 4) AS cantidad
            FROM partes c JOIN recetas r ON r.producto_id = c.componente_id
            GROUP BY c.producto_id, r.insumo_id
        ), grupos AS (
            SELECT e.producto_id, g.es_obligatorio,
                   EXISTS (SELECT FROM modificadores_opciones o WHERE o.grupo_id = g.id AND o.activo = 1) AS con_opciones
            FROM candidatos p JOIN producto_grupos_modificadores e ON e.producto_id = p.id
            JOIN grupos_modificadores g ON g.id = e.grupo_id AND g.activo = 1
        )
        SELECT p.id, p.codigo_barras, p.activo, p.nombre, p.precio::text,
               (p.tipo_inventario <> 'combo' OR (
                   (p.fecha_inicio_vigencia IS NULL OR p.fecha_inicio_vigencia <= statement_timestamp())
                   AND (p.fecha_fin_vigencia IS NULL OR p.fecha_fin_vigencia >= statement_timestamp())
               )) AS esta_vigente,
               EXISTS (SELECT FROM grupos WHERE producto_id = p.id AND con_opciones) AS tiene_modificadores,
               (
                   (p.tipo_inventario <> 'combo' OR p.limite_maximo_activo = 0 OR p.limite_unidades_restante >= 1)
                   AND EXISTS (SELECT FROM partes WHERE producto_id = p.id)
                   AND NOT EXISTS (
                       SELECT FROM partes c JOIN productos parte ON parte.id = c.componente_id
                       WHERE c.producto_id = p.id AND (parte.activo IS DISTINCT FROM 1 OR c.cantidad <= 0
                           OR parte.tipo_inventario = 'combo'
                           OR (parte.tipo_inventario = 'receta' AND NOT EXISTS (
                               SELECT FROM recetas WHERE producto_id = parte.id
                           )))
                   )
                   AND NOT EXISTS (
                       SELECT FROM requisitos r JOIN insumos i ON i.id = r.insumo_id
                       WHERE r.producto_id = p.id AND (
                           i.activo = 1 AND r.cantidad > 0 AND i.stock_actual::numeric >= r.cantidad
                       ) IS NOT TRUE
                   )
                   AND NOT EXISTS (
                       SELECT FROM grupos WHERE producto_id = p.id AND es_obligatorio = 1 AND NOT con_opciones
                   )
               ) IS TRUE AS disponible
        FROM candidatos p
        ${reservas}
    `, [ids ?? codigo]);
}

async function resolverCodigoBarras(codigo) {
    validarCodigoBarras(codigo);
    const coincidencias = await consultarBarras({ codigo });
    return resolverLectura(codigo, coincidencias);
}

function catalogoParaEtiquetas(ids) {
    return consultarBarras({ ids });
}

module.exports = { resolverCodigoBarras, catalogoParaEtiquetas };
