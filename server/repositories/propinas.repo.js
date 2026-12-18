const { allQuery, getQuery, runQuery, enTransaccion } = require('./db');
const { obtenerUsuarioPorId } = require('./auth.repo');
const { normalizarOperacion, repartirPropina, idPositivo, errorPropina } = require('../domain/propinas');

async function exigirResponsable(usuarioId) {
    const actor = await obtenerUsuarioPorId(usuarioId);
    if (!actor || !['admin', 'propietario'].includes(actor.rol)) {
        throw errorPropina(403, 'Solo administración o el propietario pueden gestionar las propinas.');
    }
    return idPositivo(actor.id);
}

const filtroBeneficiarios = `activo = 1 AND rol IN ('user', 'admin', 'propietario')
    AND tenant_id = (SELECT tenant_id FROM usuarios WHERE id = $1)`;

async function listarBeneficiariosPropina(usuarioId) {
    const actorId = await exigirResponsable(usuarioId);
    return allQuery(`SELECT id, nombre FROM usuarios WHERE ${filtroBeneficiarios} ORDER BY id`, [actorId]);
}

// La anulación de la venta ya registra quién, cuándo y por qué. No se borra la propina.
async function verificarAnulacionPropina(ventaId) {
    const ultima = await getQuery(`
        SELECT tipo FROM operaciones_propina WHERE venta_id = $1 ORDER BY version DESC LIMIT 1
    `, [ventaId]);
    if (ultima?.tipo === 'liquidar') {
        throw errorPropina(409, 'Compensa la liquidación de la propina antes de anular la venta.');
    }
}

const camposOperacion = `clave, venta_id::text AS "ventaId", version, tipo, actor_id::text AS "actorId",
    motivo, reparto, fecha, desde_apertura AS "desdeApertura"`;

async function registrarOperacionPropina(usuarioId, datos) {
    return enTransaccion(async () => {
        const actorId = await exigirResponsable(usuarioId);
        const solicitud = normalizarOperacion(datos);
        const { clave, ventaId, tipo, motivo, version, beneficiarios } = solicitud;
        await runQuery("SELECT pg_advisory_xact_lock(hashtextextended($1, 19))", [clave]);
        const previa = await getQuery(`SELECT ${camposOperacion} FROM operaciones_propina WHERE clave = $1`, [clave]);
        if (previa) {
            if (Number(previa.actorId) !== actorId || Number(previa.ventaId) !== ventaId ||
                previa.version !== version + 1 || previa.tipo !== tipo || previa.motivo !== motivo ||
                (tipo === 'liquidar' && (previa.reparto.length !== beneficiarios.length ||
                    previa.reparto.some((cuota, i) => cuota.usuarioId !== beneficiarios[i])))) {
                throw errorPropina(409, 'La clave ya identifica otra operación de propina.');
            }
            return { operacion: previa, repetida: true };
        }

        // Mismo orden que la anulación. El cierre se serializa con el segundo bloqueo.
        const venta = await getQuery(`
            SELECT m.estado, m.caja_id, p.importe::text AS importe
            FROM movimientos m JOIN propinas p ON p.venta_id = m.id
            WHERE m.id = $1 FOR NO KEY UPDATE OF m
        `, [ventaId]);
        if (!venta) throw errorPropina(404, 'No existe una propina para esa venta.');
        if (venta.estado !== 'completado') throw errorPropina(409, 'La venta está anulada.');
        const caja = await getQuery('SELECT estado, veces_reabierta FROM cajas WHERE id = $1 FOR NO KEY UPDATE',
            [venta.caja_id]);
        const ultima = await getQuery(`
            SELECT version, tipo, reparto FROM operaciones_propina WHERE venta_id = $1 ORDER BY version DESC LIMIT 1
        `, [ventaId]);
        if ((ultima?.version ?? 0) !== version || (ultima?.tipo === 'liquidar') !== (tipo === 'compensar')) {
            throw errorPropina(409, 'La propina cambió o la operación no corresponde. Actualiza el detalle.');
        }

        let reparto;
        if (tipo === 'liquidar') {
            reparto = repartirPropina(venta.importe, beneficiarios);
            const activos = await allQuery(`
                SELECT id FROM usuarios WHERE ${filtroBeneficiarios} AND id = ANY($2::bigint[])
                ORDER BY id FOR SHARE
            `, [actorId, beneficiarios]);
            if (activos.length !== reparto.length) throw errorPropina(422, 'Selecciona usuarios activos del negocio.');
        } else {
            // Se revierte la asignación original incluso si un beneficiario fue dado de baja.
            reparto = ultima.reparto.map(({ usuarioId, importe }) => ({ usuarioId, importe: -importe }));
        }
        const desde = Number(caja.veces_reabierta) + (caja.estado === 'cerrada' ? 1 : 0);
        const operacion = await getQuery(`
            INSERT INTO operaciones_propina (clave, venta_id, version, tipo, actor_id, motivo, reparto, desde_apertura)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${camposOperacion}
        `, [clave, ventaId, version + 1, tipo, actorId, motivo, JSON.stringify(reparto), desde]);
        return { operacion, repetida: false };
    });
}

async function obtenerPropinasTurno(usuarioId, cajaId) {
    await exigirResponsable(usuarioId);
    return allQuery(`
        SELECT m.id AS "ventaId", m.monto AS "montoTotal", p.importe, p.medio, p.receptor_id AS "receptorId",
               m.fecha_hora AS fecha, m.anulado_por AS "anuladoPor", m.fecha_anulacion AS "fechaAnulacion",
               m.motivo_anulacion AS "motivoAnulacion", COALESCE(h.version, 0) AS version,
               CASE WHEN m.estado = 'anulado' THEN 'anulada'
                    WHEN h.ultimo = 'liquidar' THEN 'liquidada' ELSE 'pendiente' END AS estado,
               COALESCE(h.historial, '[]'::jsonb) AS historial
        FROM movimientos m JOIN propinas p ON p.venta_id = m.id
        LEFT JOIN LATERAL (
            SELECT max(o.version) AS version, (array_agg(o.tipo ORDER BY o.version DESC))[1] AS ultimo,
                   jsonb_agg(o ORDER BY o.version) AS historial
            FROM (SELECT ${camposOperacion} FROM operaciones_propina WHERE venta_id = m.id) o
        ) h ON TRUE
        WHERE m.caja_id = $1 ORDER BY m.id
    `, [idPositivo(cajaId)]);
}

module.exports = { registrarOperacionPropina, obtenerPropinasTurno, verificarAnulacionPropina, listarBeneficiariosPropina };
