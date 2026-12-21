const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { sedeOperacion, exigirTurno } = require('./sucursales.repo');
const { errorMesa } = require('../domain/mesas');
const { solicitudTraslado } = require('../domain/traslados');
const { allQuery, getQuery, enTransaccion } = require('./db');

async function bloquearTurno(usuarioId, tenantId, cajaId) {
    await sedeOperacion(usuarioId ?? null);
    await exigirTurno(cajaId, usuarioId);
    const actor = await getQuery(`
        SELECT id, rol FROM usuarios WHERE tenant_id = $1 AND id = $2 AND activo = 1 FOR SHARE
    `, [tenantId, usuarioId]);
    if (!['user', 'admin', 'propietario'].includes(actor?.rol)) {
        throw errorMesa(403, 'Sin permiso para operar mesas.');
    }
    // El cobro y el cierre toman este mismo bloqueo antes de tocar la cuenta.
    const turno = await getQuery(`
        SELECT usuario_id, estado, veces_reabierta FROM cajas WHERE id = $1 FOR NO KEY UPDATE
    `, [cajaId]);
    if (!turno || (actor.rol === 'user' && turno.usuario_id !== actor.id)) {
        throw errorMesa(403, 'Sin permiso para ese turno.');
    }
    return turno;
}

async function trasladarMesa(usuarioId, datos) {
    const { tenantId } = exigirContextoTenant();
    const ref = solicitudTraslado(datos, tenantId);
    const { cajaId, apertura, cuentaId, mesaId, version, destinoId, claveTraslado, motivo } = ref;
    return enTransaccion(async () => {
        const turno = await bloquearTurno(usuarioId, tenantId, cajaId);
        // La clave se serializa por turno. Recuperar el recibo incluso si la cuenta ya cambió.
        const previo = await getQuery(`
            SELECT actor_id, antes, despues, motivo FROM eventos_auditoria
            WHERE entidad = 'cajas' AND entidad_id = $1 AND evento = 'traslado_mesa'
              AND despues->>'claveTraslado' = $2
        `, [cajaId, claveTraslado]);
        if (previo) {
            if (Number(previo.actor_id) !== Number(usuarioId) || previo.motivo !== motivo ||
                previo.antes.mesaId !== mesaId || previo.antes.version !== version ||
                previo.despues.cuentaId !== cuentaId || previo.despues.apertura !== apertura ||
                previo.despues.destinoId !== destinoId) {
                throw errorMesa(409, 'La clave ya se usó para otro traslado.');
            }
            return { ...previo.despues, repetida: true };
        }
        if (turno.estado !== 'abierta' || turno.veces_reabierta !== apertura) {
            throw errorMesa(409, 'La apertura del turno ya no está vigente.');
        }

        const mesas = await allQuery(`
            SELECT id FROM mesas WHERE id IN ($1, $2) ORDER BY id FOR UPDATE
        `, [mesaId, destinoId]);
        if (mesas.length !== 2) throw errorMesa(404, 'Mesa inexistente.');

        // Nueva lectura tras esperar los bloqueos. En v17 solo la cuenta sin venta ocupa la mesa.
        const cuenta = await getQuery(`
            SELECT total_estimado FROM cuentas_mesa
            WHERE id = $1 AND mesa_id = $2 AND caja_id = $3 AND apertura = $4 AND version = $5
              AND venta_id IS NULL AND huella_cobro IS NULL FOR UPDATE
        `, [cuentaId, mesaId, cajaId, apertura, version]);
        if (!cuenta) throw errorMesa(409, 'La cuenta cambió o ya se cerró. Recarga las mesas.');
        if (await getQuery('SELECT 1 FROM cuentas_mesa WHERE mesa_id = $1 AND venta_id IS NULL', [destinoId])) {
            throw errorMesa(409, 'Mesa de destino ocupada. Recarga las mesas.');
        }

        const movida = await getQuery(`
            UPDATE cuentas_mesa SET mesa_id = $2, version = version + 1 WHERE id = $1 RETURNING version
        `, [cuentaId, destinoId]);
        if (!movida) throw errorMesa(409, 'No se pudo trasladar la cuenta.');
        const antes = { cajaId, apertura, cuentaId, mesaId, version };
        const despues = {
            claveTraslado, cajaId, apertura, cuentaId, origenId: mesaId, destinoId,
            version: movida.version, totalEstimado: cuenta.total_estimado
        };
        const evento = await getQuery(`
            INSERT INTO eventos_auditoria (entidad, entidad_id, evento, antes, despues, actor_id, motivo)
            VALUES ('cajas', $1, 'traslado_mesa', $2, $3, $4, $5) RETURNING id
        `, [cajaId, antes, despues, usuarioId, motivo]);
        if (!evento) throw new Error('No se registró el traslado.');
        return { ...despues, repetida: false };
    });
}

module.exports = { trasladarMesa };
