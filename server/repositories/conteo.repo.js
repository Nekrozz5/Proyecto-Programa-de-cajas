const { enTransaccion, allQuery, getQuery, runQuery } = require('./db');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { sedeOperacion } = require('./sucursales.repo');
const { validarCantidadBase } = require('../domain/costos');
const { rolesConteo, rechazar, solicitudConteo, calcularLinea } = require('../domain/conteo');
const { ajustarStockPorConteo } = require('./inventario.repo');

async function autorizado(tipo, datos, usuario, ejecutar) {
    const sede = await sedeOperacion(usuario?.id ?? null, true);
    const { tenantId } = exigirContextoTenant();
    if (!usuario || usuario.tenantId !== tenantId || !rolesConteo.includes(usuario.rol)) {
        rechazar('Sin permiso para gestionar el conteo.', 403);
    }
    try {
        const solicitud = solicitudConteo(tipo, datos);
        return await enTransaccion(async () => {
            const actor = await getQuery(
                'SELECT id FROM usuarios WHERE tenant_id = $1 AND id = $2 AND activo = 1 AND rol = $3 FOR SHARE',
                [tenantId, usuario.id, usuario.rol]
            );
            if (!actor) rechazar('El responsable no está habilitado.', 403);
            return ejecutar({ ...solicitud, tenantId, actor: String(actor.id), operativa: sede?.operativa });
        });
    } catch (error) {
        if (error.constraint === 'conteos_lineas_saldo_corte_check') {
            rechazar('El saldo de un insumo supera los cuatro decimales. Revisa el inventario.', 409);
        }
        if (error instanceof RangeError || error instanceof TypeError) rechazar(error.message);
        throw error;
    }
}

// La foto lee saldo, cantidad de movimientos y presentaciones con la misma
// visibilidad. El número de filas incluye ventas tardías y salidas compensadas.
const movimientos = '(SELECT count(*) FROM movimientos_insumos m WHERE m.insumo_id = i.id)';
const empaques = `COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id', p.id::text, 'nombre', p.nombre, 'cantidadBase', p.cantidad_base::text) ORDER BY p.id)
    FROM presentaciones_stock p WHERE p.insumo_id = i.id AND p.activo = 1), '[]'::jsonb)`;

async function cabecera({ sesionId, tenantId }, modificar = false) {
    const fila = await getQuery(`
        SELECT id AS "sesionId", estado, version, corte, iniciado_por::text AS "iniciadoPor",
               cerrado_por::text AS "cerradoPor", cerrado_en AS "cerradoEn", motivo
        FROM conteos WHERE tenant_id = $1 AND (id = $2 OR ($2 IS NULL AND estado = 'abierto'))
        FOR ${modificar ? 'UPDATE' : 'SHARE'}`, [tenantId, sesionId]);
    if (!fila && sesionId) rechazar('Sesión de conteo no encontrada.', 404);
    return fila;
}

async function revisar(sesion) {
    if (!sesion) return null;
    const abierta = sesion.estado === 'abierto';
    const filas = await allQuery(`
        SELECT l.insumo_id::text AS "insumoId", l.nombre, l.unidad, l.corte, l.presentaciones,
               l.saldo_corte::text AS "saldoCorte", l.captura, l.ajuste_id::text AS "ajusteId",
               l.recuento_pendiente AS "recuentoPendiente",
               CASE WHEN $2 THEN i.stock_actual::text END AS "saldoActual",
               CASE WHEN NOT $2 THEN NULL
                    WHEN i.activo IS DISTINCT FROM 1 THEN 'baja'
                    WHEN i.unidad_medida <> l.unidad THEN 'unidad'
                    WHEN l.movimientos_corte <> ${movimientos} THEN 'movimientos'
                    WHEN i.stock_actual::text::numeric IS DISTINCT FROM l.saldo_corte THEN 'saldo'
                    WHEN l.presentaciones <> ${empaques} THEN 'presentaciones'
               END AS conflicto
        FROM conteos_lineas l JOIN insumos i ON i.id = l.insumo_id
        WHERE l.sesion = $1 ORDER BY l.insumo_id`, [sesion.sesionId, abierta]);
    const lineas = filas.map(fila => {
        const saldoCorte = validarCantidadBase(fila.saldoCorte, 'El saldo al corte', -Infinity);
        return {
            ...fila, corte: fila.corte.toISOString(), saldoCorte,
            saldoActual: abierta ? validarCantidadBase(fila.saldoActual, 'El saldo actual', -Infinity) : null,
            ...calcularLinea(saldoCorte, fila.presentaciones, fila.captura)
        };
    });
    return { ...sesion, corte: sesion.corte.toISOString(), cerradoEn: sesion.cerradoEn?.toISOString() ?? null, lineas };
}

async function obtenerConteo(datos, usuario) {
    return autorizado('consultar', datos, usuario, async contexto => revisar(await cabecera(contexto)));
}

async function iniciarConteo(datos, usuario) {
    return autorizado('iniciar', datos, usuario, async contexto => {
        const { sesionId, tenantId, actor } = contexto;
        const alta = `INSERT INTO conteos (id, tenant_id, iniciado_por) VALUES ($1, $2, $3)
            ON CONFLICT DO NOTHING RETURNING id, corte`;
        const params = [sesionId, tenantId, actor];
        // Solo v2 necesita que AFTER INSERT fije el origen antes de evaluar
        // la vista de líneas. El bloqueo del negocio cubre ambas sentencias.
        const nueva = contexto.operativa && await getQuery(alta, params);
        const { creada, lineas } = contexto.operativa && !nueva ? { creada: false } : await getQuery(`
            WITH nueva AS (${contexto.operativa ? 'SELECT id, corte FROM conteos WHERE id=$1' : alta}), fotos AS (
                INSERT INTO conteos_lineas (sesion, insumo_id, corte, nombre, unidad, saldo_corte, movimientos_corte, presentaciones)
                SELECT n.id, i.id, n.corte, i.nombre, i.unidad_medida, i.stock_actual::text::numeric,
                       ${movimientos}, ${empaques}
                FROM nueva n CROSS JOIN insumos i WHERE i.activo = 1 RETURNING 1
            )
            SELECT EXISTS (SELECT FROM nueva) AS creada, EXISTS (SELECT FROM fotos) AS lineas`,
        contexto.operativa ? [sesionId] : params);
        if (creada && !lineas) rechazar('No hay insumos activos para contar.', 409);
        if (!creada && !await getQuery(
            'SELECT id FROM conteos WHERE id = $1 AND tenant_id = $2 AND iniciado_por = $3',
            [sesionId, tenantId, actor]
        )) rechazar('Ya existe un conteo abierto o la referencia está ocupada.', 409);
        return revisar(await cabecera(contexto));
    });
}

async function editarLinea({ sesionId, orden }) {
    const { insumoId, tipo, captura } = orden;
    if (tipo === 'recontar') {
        // El recuento requiere otra captura con la versión nueva. Nunca arrastra
        // la cantidad anterior al nuevo corte, aunque coincidan los saldos.
        const actualizado = await runQuery(`
            UPDATE conteos_lineas l SET corte = statement_timestamp(), nombre = i.nombre,
                unidad = i.unidad_medida, saldo_corte = i.stock_actual::text::numeric,
                movimientos_corte = ${movimientos}, presentaciones = ${empaques}, captura = NULL, recuento_pendiente = TRUE
            FROM insumos i WHERE l.sesion = $1 AND l.insumo_id = $2 AND i.id = l.insumo_id AND i.activo = 1`,
        [sesionId, insumoId]);
        if (!actualizado.changes) rechazar('No se puede recontar este insumo.', 409);
    } else {
        const actualizado = await runQuery(
            'UPDATE conteos_lineas SET captura = $3, recuento_pendiente = FALSE WHERE sesion = $1 AND insumo_id = $2',
            [sesionId, insumoId, captura]
        );
        if (!actualizado.changes) rechazar('El insumo no pertenece al conteo.', 404);
    }
}

async function aplicar(sesion, { sesionId, actor, orden }) {
    // Tras esperar por una venta, una consulta separada ve también su Kardex.
    const ids = await allQuery(`
        SELECT i.id FROM insumos i JOIN conteos_lineas l ON l.insumo_id = i.id
        WHERE l.sesion = $1 AND l.captura IS NOT NULL ORDER BY i.id FOR NO KEY UPDATE OF i`, [sesionId]);
    if (!ids.length) rechazar('Registra al menos una captura antes de confirmar.', 409);
    await allQuery(`
        SELECT p.id FROM presentaciones_stock p JOIN conteos_lineas l ON l.insumo_id = p.insumo_id
        WHERE l.sesion = $1 AND l.captura IS NOT NULL ORDER BY p.id FOR SHARE OF p`, [sesionId]);
    const { lineas } = await revisar(sesion);
    if (lineas.some(l => l.recuentoPendiente)) rechazar('Completa u omite el recuento pendiente.', 409);
    const contadas = lineas.filter(l => l.captura !== null);
    if (contadas.some(l => l.conflicto)) rechazar('Hay cambios desde el corte. Recuenta u omite las líneas afectadas.', 409);
    for (const linea of contadas) {
        if (linea.diferencia === 0) continue;
        const ajuste = await ajustarStockPorConteo(linea.insumoId, { ...linea.captura, motivo: orden.motivo }, actor);
        if (!ajuste.ajusteId || ajuste.diferencia !== linea.diferencia) rechazar('El ajuste difiere de la revisión.', 409);
        await runQuery('UPDATE conteos_lineas SET ajuste_id = $3 WHERE sesion = $1 AND insumo_id = $2',
            [sesionId, linea.insumoId, ajuste.ajusteId]);
    }
}

async function modificar(tipo, datos, usuario) {
    return autorizado(tipo, datos, usuario, async contexto => {
        const { sesionId, version, actor, orden } = contexto;
        const sesion = await cabecera(contexto, true);
        if (version !== sesion.version) {
            const repetida = await getQuery(`
                SELECT 1 FROM conteos_operaciones WHERE sesion = $1 AND version = $2 AND actor = $3 AND solicitud = $4`,
            [sesionId, version, actor, orden]);
            if (repetida) return revisar(sesion);
            rechazar('El conteo cambió. Recarga la sesión y revisa los avances.', 409);
        }
        if (sesion.estado !== 'abierto') rechazar('El conteo ya está cerrado.', 409);
        if (tipo === 'guardar' || tipo === 'recontar') {
            await editarLinea(contexto);
            await runQuery('UPDATE conteos SET version = version + 1 WHERE id = $1', [sesionId]);
        } else {
            if (tipo === 'confirmar') await aplicar(sesion, contexto);
            await runQuery(`UPDATE conteos SET version = version + 1, estado = $2,
                cerrado_por = $3, cerrado_en = clock_timestamp(), motivo = $4 WHERE id = $1`,
            [sesionId, tipo === 'confirmar' ? 'confirmado' : 'cancelado', actor, orden.motivo]);
        }
        await runQuery('INSERT INTO conteos_operaciones (sesion, version, actor, solicitud) VALUES ($1,$2,$3,$4)',
            [sesionId, version, actor, orden]);
        return revisar(await cabecera(contexto));
    });
}

module.exports = {
    obtenerConteo, iniciarConteo,
    guardarCaptura: (datos, usuario) => modificar('guardar', datos, usuario),
    recontarInsumo: (datos, usuario) => modificar('recontar', datos, usuario),
    confirmarConteo: (datos, usuario) => modificar('confirmar', datos, usuario),
    cancelarConteo: (datos, usuario) => modificar('cancelar', datos, usuario)
};
