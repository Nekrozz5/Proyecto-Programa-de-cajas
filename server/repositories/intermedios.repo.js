const { isDeepStrictEqual } = require('node:util');
const { allQuery, enTransaccion, getQuery, runQuery } = require('./db');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { sedeOperacion, exigirSedeUnica } = require('./sucursales.repo');
const { recalcularCostosPorInsumo } = require('./inventario.repo');
const {
    entero, conflicto, validarClave, normalizarFormula, validarSinCiclos,
    normalizarElaboracion, verificarInsumos, planificarElaboracion
} = require('../domain/intermedios');

const ROLES_PRODUCCION = ['admin', 'propietario', 'developer'];

// El actor viene de ejecutarAction. Verificar también su vigencia en la base
// operativa, incluida la recuperación de resultados ya confirmados.
function conResponsable(usuario, operacion) {
    return enTransaccion(async () => {
        const { tenantId } = exigirContextoTenant();
        await sedeOperacion(usuario?.id ?? null, true);
        const actor = usuario?.tenantId === tenantId && await getQuery(
            `SELECT id FROM usuarios WHERE tenant_id = $1 AND id = $2 AND activo = 1
             AND rol = ANY($3::text[]) FOR SHARE`, [tenantId, usuario.id, ROLES_PRODUCCION]
        );
        if (!actor) throw Object.assign(new Error('Sin permiso para gestionar producción.'), { status: 403 });
        return operacion(tenantId, actor.id);
    });
}

async function leerFormula(tenantId, salidaId, bloqueo = '') {
    const fila = await getQuery(
        `SELECT salida_id AS "salidaId", version, unidad_salida AS "unidadSalida",
                rendimiento_esperado::text AS "rendimientoEsperado", componentes
         FROM formulas_intermedios WHERE tenant_id = $1 AND salida_id = $2 ${bloqueo}`,
        [tenantId, salidaId]
    );
    return fila ? normalizarFormula(fila) : null;
}

function obtenerFormula(usuario, salidaId) {
    return conResponsable(usuario, tenantId => leerFormula(tenantId, entero(salidaId, 'ID de salida')));
}

function leerInsumos(formula, bloqueo) {
    const ids = [formula.salidaId, ...formula.componentes.map(c => c.insumoId)];
    return allQuery(
        `SELECT id, nombre, unidad_medida, stock_actual::text AS stock_actual,
                costo_por_unidad::text AS costo_por_unidad
         FROM insumos WHERE activo = 1 AND id = ANY($1::bigint[]) ORDER BY id ${bloqueo}`, [ids]
    );
}

function guardarFormula(usuario, datos) {
    return conResponsable(usuario, async (tenantId, actorId) => {
        const f = normalizarFormula(datos);
        await exigirSedeUnica();
        // Serializar las ediciones del grafo, incluso A→B y B→A en altas simultáneas.
        await getQuery("SELECT pg_advisory_xact_lock(hashtextextended('formulas_intermedios', 0))");
        const actual = await leerFormula(tenantId, f.salidaId, 'FOR UPDATE');
        // Repetir el mismo guardado no genera otra versión.
        if (actual && isDeepStrictEqual(actual, { ...f, version: actual.version })) return actual;
        if (f.version !== (actual?.version ?? 0)) conflicto('La fórmula cambió. Vuelve a consultarla.');
        verificarInsumos(f, await leerInsumos(f, 'FOR SHARE'));
        const vigentes = await allQuery(
            'SELECT salida_id AS "salidaId", componentes FROM formulas_intermedios WHERE tenant_id = $1',
            [tenantId]
        );
        validarSinCiclos(f, vigentes.map(v => ({ ...v, salidaId: Number(v.salidaId) })));
        const guardada = await getQuery(
            `INSERT INTO formulas_intermedios
                (tenant_id, usuario_id, salida_id, version, unidad_salida, rendimiento_esperado, componentes)
             VALUES ($1, $2, $3, 1, $4, $5, $6)
             ON CONFLICT (salida_id) DO UPDATE SET
                usuario_id = EXCLUDED.usuario_id, version = formulas_intermedios.version + 1,
                unidad_salida = EXCLUDED.unidad_salida, rendimiento_esperado = EXCLUDED.rendimiento_esperado,
                componentes = EXCLUDED.componentes, actualizada_en = clock_timestamp()
             WHERE formulas_intermedios.tenant_id = EXCLUDED.tenant_id
             RETURNING version`,
            [tenantId, actorId, f.salidaId, f.unidadSalida, f.rendimientoEsperado, JSON.stringify(f.componentes)]
        );
        if (!guardada) conflicto('No se pudo guardar la fórmula de este negocio.');
        return { ...f, version: guardada.version };
    });
}

async function preparar(tenantId, solicitud, confirmar) {
    const f = await leerFormula(tenantId, solicitud.salidaId, 'FOR SHARE');
    if (!f || f.version !== solicitud.version) conflicto('La fórmula no existe o cambió. Vuelve a consultarla.');
    const insumos = await leerInsumos(f, confirmar ? 'FOR NO KEY UPDATE' : '');
    return planificarElaboracion(f, solicitud.rendimientoReal, insumos);
}

function prepararElaboracion(usuario, datos) {
    return conResponsable(usuario, tenantId => preparar(tenantId, normalizarElaboracion(datos, false), false));
}

async function leerElaboracion(tenantId, clave) {
    const fila = await getQuery(
        `SELECT usuario_id, entrada_id, fecha, detalle FROM elaboraciones WHERE tenant_id = $1 AND clave = $2`,
        [tenantId, clave]
    );
    if (!fila) return null;
    return {
        ...fila.detalle, clave, usuarioId: fila.usuario_id, entradaId: fila.entrada_id, fecha: fila.fecha.toISOString()
    };
}

function obtenerElaboracion(usuario, clave) {
    return conResponsable(usuario, tenantId => leerElaboracion(tenantId, validarClave(clave)));
}

async function registrarMovimientos(plan, actorId, clave) {
    const entrada = await runQuery(
        `INSERT INTO movimientos_insumos (
            insumo_id, usuario_id, tipo, cantidad, stock_antes, stock_resultante, cpp_antes,
            costo_unitario, costo_promedio_resultante, monto_total_compra, motivo
         ) VALUES ($1,$2,'produccion',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [plan.salidaId, actorId, plan.rendimientoReal, plan.stockAnterior, plan.stockResultante,
            plan.cpp, plan.costoUnitario, plan.cppResultante, plan.costoTotal, `Elaboración ${clave}`]
    );
    if (!entrada.lastID) throw new Error('Falta la entrada de producción.');

    // Las filas ya están bloqueadas por ID. Solo se asientan las cantidades
    // efectivamente descontadas, todas en la misma consulta.
    const salidas = await allQuery(
        `WITH descontados AS (
            UPDATE insumos i SET stock_actual = c."stockResultante"
            FROM jsonb_to_recordset($1::jsonb) AS c(
                "insumoId" bigint, cantidad numeric, "stockAnterior" numeric,
                "stockResultante" numeric, cpp numeric, importe numeric
            )
            WHERE i.id = c."insumoId" AND i.stock_actual >= c.cantidad
            RETURNING i.id, c.cantidad, c."stockAnterior", i.stock_actual, c.cpp, c.importe
         )
         INSERT INTO movimientos_insumos (
            insumo_id, usuario_id, tipo, cantidad, stock_antes, stock_resultante, cpp_antes,
            costo_unitario, costo_promedio_resultante, monto_total_compra, motivo, movimiento_origen_id
         )
         SELECT id, $2, 'consumo_produccion', -cantidad, "stockAnterior", stock_actual, cpp,
                cpp, cpp, importe, $3, $4 FROM descontados ORDER BY id
         RETURNING insumo_id, id`,
        [JSON.stringify(plan.componentes), actorId, `Elaboración ${clave}`, entrada.lastID]
    );
    const porInsumo = new Map(salidas.map(m => [Number(m.insumo_id), m.id]));
    for (const c of plan.componentes) {
        c.movimientoId = porInsumo.get(c.insumoId);
        if (!c.movimientoId) conflicto(`No se completó el consumo del insumo #${c.insumoId}.`);
    }
    const saldo = await runQuery('UPDATE insumos SET stock_actual = $2, costo_por_unidad = $3 WHERE id = $1',
        [plan.salidaId, plan.stockResultante, plan.cppResultante]);
    if (saldo.changes !== 1) conflicto('No se pudo actualizar el saldo de producción.');
    await recalcularCostosPorInsumo(plan.salidaId);
    return entrada.lastID;
}

function confirmarElaboracion(usuario, datos) {
    return conResponsable(usuario, async (tenantId, actorId) => {
        const solicitud = normalizarElaboracion(datos, true);
        const { clave, salidaId, version, rendimientoReal } = solicitud;
        // Resolver la repetición antes de consultar la fórmula y el saldo actuales.
        await getQuery('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`elaboracion:${clave}`]);
        const previa = await leerElaboracion(tenantId, clave);
        if (previa) {
            if (previa.usuarioId !== actorId || previa.salidaId !== salidaId
                || previa.version !== version || previa.rendimientoReal !== rendimientoReal) {
                conflicto('Clave de elaboración ya utilizada en otra operación.');
            }
            return previa;
        }
        const plan = await preparar(tenantId, solicitud, true);
        if (!plan.disponible) conflicto('Stock insuficiente. Revisa los faltantes antes de confirmar.');
        const entradaId = await registrarMovimientos(plan, actorId, clave);
        const lote = await runQuery(
            `INSERT INTO elaboraciones (clave, tenant_id, usuario_id, entrada_id, salida_id, detalle)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [clave, tenantId, actorId, entradaId, salidaId, JSON.stringify(plan)]
        );
        if (lote.changes !== 1) throw new Error('No se pudo guardar la elaboración.');
        return leerElaboracion(tenantId, clave);
    });
}

module.exports = {
    ROLES_PRODUCCION, obtenerFormula, guardarFormula, prepararElaboracion, confirmarElaboracion, obtenerElaboracion
};
