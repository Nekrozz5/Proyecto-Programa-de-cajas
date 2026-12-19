const { getQuery, allQuery, runQuery, enTransaccion } = require('./db');
const { obtenerSemaforoReposicion, STOCK_EN_MINIMO_SQL, INSUMO_CON_VENCIMIENTO_SQL } = require('./analiticas.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const {
    errorAviso, idAviso, validarIncidencia, validarVista, filtrosAvisos, idsLectura, presentarAviso
} = require('../domain/avisos');
const {
    VENTANA_VENCIMIENTOS, diaLocalVencimientos, normalizarFechaVencimiento,
    calcularDiasHastaVencimiento, clasificarVencimiento, validarVentanaVencimientos
} = require('../domain/vencimientos');
const { PREFIJO_ANOMALIA, validarMotivoRevision } = require('../domain/anomalias');

const ROLES_AVISOS = ['admin', 'propietario', 'developer'];
const ROLES_GESTION_ANOMALIAS = ['admin', 'propietario'];
const noDisponible = () => errorAviso(404, 'Aviso u objeto no disponible.');
const PREFIJO_STOCK = 'stock:auto:';
const PATRON_STOCK = `${PREFIJO_STOCK}%`;
const PREFIJO_VENCIMIENTO = 'vencimiento:auto:';
const PATRON_VENCIMIENTO = `${PREFIJO_VENCIMIENTO}%`;
const PATRON_ANOMALIA = `${PREFIJO_ANOMALIA}%`;
const LIMITE_RECONCILIACION = 50;

// Solo para productores internos. La incidencia identifica un episodio completo,
// incluso tras su resolución. Una nueva ocurrencia requiere otra clave.
async function emitirAviso(datos) {
    const { tenantId } = exigirContextoTenant();
    const { origen, incidencia, prioridad, tipo, objetoId } = validarIncidencia(datos, true);
    return enTransaccion(async () => {
        const insumo = tipo === 'insumo';
        const objeto = insumo
            ? await getQuery('SELECT id FROM insumos WHERE id = $1 AND activo = 1 FOR SHARE', [objetoId])
            : await getQuery(`
                SELECT m.id FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id
                WHERE m.id = $1 AND u.tenant_id = $2 AND m.tipo = 'ingreso' AND m.categoria_contable = 'venta'
                FOR SHARE OF m`, [objetoId, tenantId]);
        if (!objeto) throw noDisponible();

        const clave = [tenantId, origen, incidencia];
        const nuevo = await getQuery(`
            INSERT INTO avisos (tenant_id, origen, incidencia, prioridad, insumo_id, movimiento_id)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (tenant_id, origen, incidencia) DO NOTHING RETURNING id`,
        [...clave, prioridad, insumo ? objetoId : null, insumo ? null : objetoId]);
        if (nuevo) return { id: nuevo.id, creado: true };

        // Otra transacción pudo confirmar mientras esperábamos la clave única.
        const previo = await getQuery(`
            SELECT id, prioridad, COALESCE(insumo_id, movimiento_id) AS objeto
            FROM avisos WHERE tenant_id = $1 AND origen = $2 AND incidencia = $3`, clave);
        if (previo.objeto !== objetoId || previo.prioridad !== prioridad) {
            throw errorAviso(409, 'La incidencia ya existe con otros datos.');
        }
        return { id: previo.id, creado: false };
    });
}

// Permite al productor cerrar el episodio aunque el insumo haya sido desactivado.
async function resolverAviso(datos) {
    const { tenantId } = exigirContextoTenant();
    const { origen, incidencia } = validarIncidencia(datos);
    const clave = [tenantId, origen, incidencia];
    const fila = await getQuery(`
        UPDATE avisos SET resuelto_en = clock_timestamp()
        WHERE tenant_id = $1 AND origen = $2 AND incidencia = $3 AND resuelto_en IS NULL
        RETURNING id, resuelto_en`, clave) ?? await getQuery(`
        SELECT id, resuelto_en FROM avisos
        WHERE tenant_id = $1 AND origen = $2 AND incidencia = $3`, clave);
    if (!fila?.resuelto_en) throw noDisponible();
    return { id: fila.id, resueltoEn: fila.resuelto_en.toISOString() };
}

// El insumo serializa tanto a los escritores de inventario como a la
// reconciliación. El episodio se confirma con la operación que movió el saldo.
async function sincronizarAvisoStock(insumoId, causa) {
    const { tenantId } = exigirContextoTenant();
    return enTransaccion(async () => {
        const insumo = await getQuery(`
            SELECT id, (activo = 1 AND ${STOCK_EN_MINIMO_SQL}) AS en_minimo,
                to_regclass('avisos') IS NOT NULL AS avisos_disponibles
            FROM insumos WHERE id = $1 FOR NO KEY UPDATE`, [insumoId]);
        // Las compras históricas también se usan antes de aplicar la v26.
        if (!insumo?.avisos_disponibles) return null;

        const previo = await getQuery(`
            SELECT id, incidencia, resuelto_en
            FROM avisos WHERE tenant_id = $1 AND insumo_id = $2 AND origen = 'stock' AND incidencia LIKE $3
            ORDER BY id DESC LIMIT 1`, [tenantId, insumo.id, PATRON_STOCK]);
        const activo = previo && !previo.resuelto_en;
        if (insumo.en_minimo && !activo) {
            const incidencia = `${PREFIJO_STOCK}${insumo.id}:${previo?.id ?? '0'}:${causa}`;
            const { creado } = await emitirAviso({ origen: 'stock', incidencia, prioridad: 'alta', objetoId: insumo.id });
            return creado ? 'abierto' : null;
        }
        if (!insumo.en_minimo && activo) {
            await resolverAviso({ origen: 'stock', incidencia: previo.incidencia });
            return 'resuelto';
        }
        return null;
    });
}

async function destinatario(usuario, bloquear = false) {
    const { tenantId } = exigirContextoTenant();
    if (usuario.tenantId !== tenantId || !ROLES_AVISOS.includes(usuario.rol) ||
        !await getQuery(`SELECT id FROM usuarios WHERE tenant_id = $1 AND id = $2
            AND activo = 1 AND rol = $3 ${bloquear ? 'FOR SHARE' : ''}`, [tenantId, usuario.id, usuario.rol])) {
        throw errorAviso(403, 'Acceso a avisos denegado.');
    }
    // Precondición de la vista, nunca se usa para elegir la conexión o el lector.
    return { vista: `${tenantId}:${usuario.id}`, params: [tenantId, usuario.id] };
}

async function destinatarioGestionAnomalias(usuario) {
    if (!ROLES_GESTION_ANOMALIAS.includes(usuario.rol)) {
        throw errorAviso(403, 'Acceso a la gestión de avisos denegado.');
    }
    return destinatario(usuario, true);
}

async function reconciliarAlertasStock(usuario, datos) {
    return enTransaccion(async () => {
        const { vista, params: [tenantId] } = await destinatario(usuario, true);
        validarVista(datos, vista, ['despuesDe']);
        const despuesDe = datos.despuesDe === undefined ? '0' : idAviso(datos.despuesDe);
        const limite = LIMITE_RECONCILIACION + 1;
        const { idsInsumos } = await obtenerSemaforoReposicion({ despuesDe, limite });
        const activos = await allQuery(`
            SELECT DISTINCT insumo_id FROM avisos
            WHERE tenant_id = $1 AND origen = 'stock' AND incidencia LIKE $2
              AND resuelto_en IS NULL AND insumo_id > $3
            ORDER BY insumo_id LIMIT $4`, [tenantId, PATRON_STOCK, despuesDe, limite]);
        const ids = [...new Set([...idsInsumos, ...activos.map(fila => fila.insumo_id)])]
            .sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
        const lote = ids.slice(0, LIMITE_RECONCILIACION);
        let abiertos = 0;
        let resueltos = 0;
        for (const id of lote) {
            const cambio = await sincronizarAvisoStock(id, 'reconciliacion');
            if (cambio === 'abierto') abiertos++;
            if (cambio === 'resuelto') resueltos++;
        }
        return { vista, revisados: lote.length, abiertos, resueltos, siguiente: ids.length > lote.length ? lote.at(-1) : null };
    });
}

async function sincronizarAvisoVencimiento(tenantId, insumoId, fecha, estado) {
    const incidenciaBase = estado ? `${PREFIJO_VENCIMIENTO}${insumoId}:${fecha}:${estado}` : null;
    const patron = incidenciaBase ? `${incidenciaBase}:%` : null;
    const params = [tenantId, insumoId];
    const { changes: resueltos } = await runQuery(`
        UPDATE avisos SET resuelto_en = clock_timestamp()
        WHERE tenant_id = $1 AND insumo_id = $2 AND origen = 'vencimiento'
            AND incidencia LIKE $3 AND resuelto_en IS NULL
            AND ($4::text IS NULL OR incidencia NOT LIKE $4)`,
    [...params, PATRON_VENCIMIENTO, patron]);
    if (!estado) return { abiertos: 0, resueltos };

    const previo = await getQuery(`
        SELECT id, resuelto_en FROM avisos
        WHERE tenant_id = $1 AND insumo_id = $2 AND origen = 'vencimiento' AND incidencia LIKE $3
        ORDER BY id DESC LIMIT 1`, [...params, patron]);
    if (previo && !previo.resuelto_en) return { abiertos: 0, resueltos };

    // Si reaparece la misma fecha y estado, se abre un episodio con lecturas propias.
    const { creado } = await emitirAviso({
        origen: 'vencimiento', incidencia: `${incidenciaBase}:${previo?.id ?? '0'}`,
        prioridad: estado === 'proximo' ? 'media' : 'alta', objetoId: insumoId
    });
    return { abiertos: Number(creado), resueltos };
}

async function reconciliarAvisosVencimientos(usuario, datos, {
    ventanaDias = VENTANA_VENCIMIENTOS, reloj = () => new Date()
} = {}) {
    return enTransaccion(async () => {
        const { vista, params: [tenantId] } = await destinatario(usuario, true);
        validarVista(datos, vista, ['despuesDe', 'diaLocal']);
        validarVentanaVencimientos(ventanaDias);
        const despuesDe = datos.despuesDe === undefined ? '0' : idAviso(datos.despuesDe);
        if ((despuesDe !== '0' || datos.diaLocal !== undefined) &&
            (typeof datos.diaLocal !== 'string' || normalizarFechaVencimiento(datos.diaLocal) !== datos.diaLocal)) {
            throw errorAviso(400, 'El día local de vencimientos debe ser una fecha YYYY-MM-DD.');
        }

        // Serializa revisiones del negocio y congela la opción hasta confirmar la página.
        const config = await getQuery('SELECT usa_vencimiento FROM configuracion_negocio WHERE id = 1 FOR NO KEY UPDATE');
        const habilitado = config?.usa_vencimiento === 1;
        const diaLocal = diaLocalVencimientos(reloj());
        if (datos.diaLocal !== undefined && datos.diaLocal !== diaLocal) {
            throw errorAviso(409, 'Cambió el día local de vencimientos. Reinicia la revisión.');
        }

        // Incluye episodios abiertos aunque el insumo haya perdido la fecha o el saldo.
        // El bloqueo en orden de ID mantiene estables los datos que usan las escrituras.
        const insumos = await allQuery(`
            SELECT i.id, i.fecha_vencimiento, (${INSUMO_CON_VENCIMIENTO_SQL}) AS elegible
            FROM insumos i WHERE i.id > $1 AND (
                ($2 AND ${INSUMO_CON_VENCIMIENTO_SQL}) OR EXISTS (
                    SELECT 1 FROM avisos a WHERE a.tenant_id = $3 AND a.insumo_id = i.id
                        AND a.origen = 'vencimiento' AND a.incidencia LIKE $4 AND a.resuelto_en IS NULL
                )
            )
            ORDER BY i.id LIMIT $5 FOR NO KEY UPDATE OF i`,
        [despuesDe, habilitado, tenantId, PATRON_VENCIMIENTO, LIMITE_RECONCILIACION + 1]);
        const lote = insumos.slice(0, LIMITE_RECONCILIACION);
        let abiertos = 0;
        let resueltos = 0;
        for (const insumo of lote) {
            const fecha = habilitado && insumo.elegible ? normalizarFechaVencimiento(insumo.fecha_vencimiento) : null;
            const diasRestantes = calcularDiasHastaVencimiento(fecha, diaLocal);
            const estado = clasificarVencimiento(diasRestantes, ventanaDias);
            const cambio = await sincronizarAvisoVencimiento(tenantId, insumo.id, fecha, estado);
            abiertos += cambio.abiertos;
            resueltos += cambio.resueltos;
        }
        return {
            vista, habilitado, diaLocal, ventanaDias, revisados: lote.length, abiertos, resueltos,
            siguiente: insumos.length > lote.length ? lote.at(-1).id : null
        };
    });
}

// Misma visibilidad para contador, bandeja, detalle y lectura. Los insumos
// pertenecen a la base operativa y las ventas también se contrastan con su operador.
const relacionesVisibles = `
    FROM avisos a
    LEFT JOIN avisos_lecturas l ON l.tenant_id = a.tenant_id AND l.aviso_id = a.id AND l.usuario_id = $2
    LEFT JOIN insumos i ON i.id = a.insumo_id AND i.activo = 1`;
const visibilidad = `
    WHERE a.tenant_id = $1 AND (
        i.id IS NOT NULL
        OR EXISTS (SELECT 1 FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id
            WHERE m.id = a.movimiento_id AND u.tenant_id = a.tenant_id
              AND m.tipo = 'ingreso' AND m.categoria_contable = 'venta')
    )`;
const visibles = `${relacionesVisibles} ${visibilidad}`;
const columnas = 'a.id, a.origen, a.incidencia, a.prioridad, a.abierto_en, a.resuelto_en, l.leido_en';

function presentarAvisoDelCentro(fila, detalle = false) {
    const aviso = presentarAviso(fila, detalle);
    if (fila.incidencia.startsWith(PREFIJO_ANOMALIA)) {
        if (fila.origen === 'anulacion') aviso.titulo = 'Frecuencia de anulaciones';
        if (fila.origen === 'descuento') aviso.titulo = 'Descuentos sobre el umbral';
    }
    if (fila.origen === 'vencimiento' && fila.incidencia.startsWith(PREFIJO_VENCIMIENTO)) {
        const [, fecha, estado] = fila.incidencia.slice(PREFIJO_VENCIMIENTO.length).split(':');
        aviso.vencimiento = { fecha, estado };
        if (detalle) {
            const { nombre, existencia, unidad_medida } = fila;
            Object.assign(aviso.vencimiento, { nombre, existencia, unidad: unidad_medida || 'unidad' });
        }
    }
    return aviso;
}

async function contarAvisos(usuario) {
    const { vista, params } = await destinatario(usuario);
    const totales = await getQuery(`
        SELECT COUNT(*)::int AS activos, COUNT(*) FILTER (WHERE l.aviso_id IS NULL)::int AS pendientes
        ${visibles} AND a.resuelto_en IS NULL`, params);
    return { vista, ...totales };
}

async function listarAvisos(usuario, datos) {
    const { vista, params } = await destinatario(usuario);
    const { estado, origen, prioridad, antesDe, limite } = filtrosAvisos(datos, vista);
    const condicion = {
        activos: 'a.resuelto_en IS NULL',
        pendientes: 'a.resuelto_en IS NULL AND l.aviso_id IS NULL',
        resueltos: 'a.resuelto_en IS NOT NULL',
        todos: 'TRUE'
    }[estado];
    const filas = await allQuery(`
        SELECT ${columnas} ${visibles} AND ${condicion}
            AND ($3::text IS NULL OR a.origen = $3)
            AND ($4::text IS NULL OR a.prioridad = $4)
            AND ($5::bigint IS NULL OR a.id < $5)
        ORDER BY a.id DESC LIMIT $6`, [...params, origen, prioridad, antesDe, limite + 1]);
    const avisos = filas.slice(0, limite).map(fila => presentarAvisoDelCentro(fila));
    return { vista, avisos, siguiente: filas.length > limite ? avisos.at(-1).id : null };
}

async function detalleAviso(usuario, datos) {
    const { vista, params } = await destinatario(usuario);
    validarVista(datos, vista, ['id']);
    const fila = await getQuery(`
        SELECT ${columnas}, a.insumo_id, a.movimiento_id, i.nombre, i.unidad_medida,
            COALESCE(i.stock_actual, 0) AS existencia, COALESCE(i.stock_seguridad, 0) AS minimo,
            (${STOCK_EN_MINIMO_SQL}) AS en_minimo,
            evidencia.despues AS anomalia, revision.actor_id::text AS revisado_por, revision.motivo AS motivo_revision
        ${relacionesVisibles}
        LEFT JOIN LATERAL (
            SELECT despues FROM eventos_auditoria
            WHERE entidad = 'avisos' AND entidad_id = a.id AND evento = 'anomalia_detectada'
            ORDER BY id LIMIT 1
        ) evidencia ON a.origen IN ('anulacion', 'descuento') AND a.incidencia LIKE $4
        LEFT JOIN LATERAL (
            SELECT actor_id, motivo FROM eventos_auditoria
            WHERE entidad = 'avisos' AND entidad_id = a.id AND evento = 'anomalia_resuelta'
            ORDER BY id LIMIT 1
        ) revision ON evidencia.despues IS NOT NULL
        ${visibilidad} AND a.id = $3`,
    [...params, idAviso(datos.id), PATRON_ANOMALIA]);
    if (!fila) throw noDisponible();
    const aviso = presentarAvisoDelCentro(fila, true);
    if (fila.origen === 'stock' && fila.incidencia.startsWith(PREFIJO_STOCK)) {
        const { nombre, unidad_medida, existencia, minimo, en_minimo } = fila;
        aviso.stock = {
            nombre, existencia, unidad: unidad_medida || 'unidad', minimo, enMinimo: en_minimo,
            negativo: existencia < 0, causa: fila.incidencia.split(':').at(-1)
        };
    }
    if (fila.anomalia) {
        aviso.anomalia = {
            ...fila.anomalia,
            revision: fila.revisado_por ? { actorId: fila.revisado_por, motivo: fila.motivo_revision } : null
        };
    }
    return { vista, aviso };
}

async function resolverAvisoAnomalia(usuario, datos) {
    return enTransaccion(async () => {
        const { vista, params } = await destinatarioGestionAnomalias(usuario);
        validarVista(datos, vista, ['id', 'motivo']);
        const motivo = validarMotivoRevision(datos.motivo);
        const fila = await getQuery(`
            SELECT a.id, a.origen, a.incidencia, a.resuelto_en
            ${visibles} AND a.id = $3 AND a.origen IN ('anulacion', 'descuento') AND a.incidencia LIKE $4
            AND EXISTS (SELECT 1 FROM eventos_auditoria
                WHERE entidad = 'avisos' AND entidad_id = a.id AND evento = 'anomalia_detectada')
            FOR NO KEY UPDATE OF a`, [...params, idAviso(datos.id), PATRON_ANOMALIA]);
        if (!fila) throw noDisponible();

        if (fila.resuelto_en) {
            const revision = await getQuery(`
                SELECT actor_id::text AS "actorId", motivo FROM eventos_auditoria
                WHERE entidad = 'avisos' AND entidad_id = $1 AND evento = 'anomalia_resuelta'
                ORDER BY id LIMIT 1`, [fila.id]);
            if (revision?.motivo !== motivo) throw errorAviso(409, 'El aviso ya está resuelto. Consulta su revisión.');
            return { vista, id: fila.id, resueltoEn: fila.resuelto_en.toISOString(), revision, cambio: false };
        }

        const { resueltoEn } = await resolverAviso({ origen: fila.origen, incidencia: fila.incidencia });
        const actorId = String(usuario.id);
        await runQuery(`
            INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, motivo)
            VALUES ('avisos', $1, 'anomalia_resuelta', $2, $3)`, [fila.id, actorId, motivo]);
        return { vista, id: fila.id, resueltoEn, revision: { actorId, motivo }, cambio: true };
    });
}

async function marcarAvisosLeidos(usuario, datos) {
    return enTransaccion(async () => {
        const { vista, params } = await destinatario(usuario, true);
        const ids = idsLectura(datos, vista);
        const valores = [...params, ids];
        const filas = await allQuery(`
            SELECT a.id ${visibles} AND a.id = ANY($3::bigint[]) ORDER BY a.id FOR SHARE OF a`, valores);
        if (filas.length !== ids.length) throw noDisponible();
        const { changes } = await runQuery(`
            INSERT INTO avisos_lecturas (tenant_id, usuario_id, aviso_id)
            SELECT $1, $2, id FROM unnest($3::bigint[]) AS lote(id) ORDER BY id
            ON CONFLICT (tenant_id, usuario_id, aviso_id) DO NOTHING`, valores);
        return { vista, nuevasLecturas: changes };
    });
}

module.exports = {
    ROLES_AVISOS, emitirAviso, resolverAviso, contarAvisos, listarAvisos, detalleAviso, marcarAvisosLeidos,
    sincronizarAvisoStock, reconciliarAlertasStock, reconciliarAvisosVencimientos,
    ROLES_GESTION_ANOMALIAS, destinatarioGestionAnomalias, resolverAvisoAnomalia
};
