const { randomUUID } = require('node:crypto');
const { getQuery, runQuery } = require('./db');
const { exigirContextoTenant } = require('../tenancy/tenant-context');

const RESERVA_SEGUNDOS = 300;

async function encolarCorreoCierre(cajaId, vecesReabierta, datos) {
    const { tenantId } = exigirContextoTenant();
    const messageId = `<cierre.${tenantId}.${cajaId}.${vecesReabierta}@programa-cajas.invalid>`;
    await runQuery(`
        INSERT INTO correos_cierre (caja_id, veces_reabierta, datos, message_id)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (caja_id, veces_reabierta) DO NOTHING
    `, [cajaId, vecesReabierta, datos, messageId]);
}

async function reservarCorreoCierre() {
    // disponible_en es el próximo intento o, si hay una reserva, su vencimiento.
    return getQuery(`
        WITH siguiente AS (
            SELECT caja_id, veces_reabierta FROM correos_cierre
            WHERE enviado_en IS NULL AND disponible_en <= CURRENT_TIMESTAMP
            ORDER BY disponible_en, caja_id, veces_reabierta
            LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE correos_cierre c
        SET reserva_token = $1,
            disponible_en = CURRENT_TIMESTAMP + $2 * INTERVAL '1 second',
            intentos = c.intentos + 1
        FROM siguiente s
        WHERE (c.caja_id, c.veces_reabierta) = (s.caja_id, s.veces_reabierta)
        RETURNING c.caja_id, c.veces_reabierta, c.datos, c.message_id, c.reserva_token,
                  c.intentos, c.destinatarios_pendientes
    `, [randomUUID(), RESERVA_SEGUNDOS]);
}

async function renovarReservaCorreoCierre(trabajo) {
    const resultado = await runQuery(`
        UPDATE correos_cierre
        SET disponible_en = CURRENT_TIMESTAMP + $4 * INTERVAL '1 second'
        WHERE caja_id = $1 AND veces_reabierta = $2 AND reserva_token = $3
          AND disponible_en > CURRENT_TIMESTAMP
    `, [trabajo.caja_id, trabajo.veces_reabierta, trabajo.reserva_token, RESERVA_SEGUNDOS]);
    return resultado.changes === 1;
}

async function confirmarCorreoCierre(trabajo) {
    return runQuery(`
        UPDATE correos_cierre
        SET enviado_en = CURRENT_TIMESTAMP, reserva_token = NULL, ultimo_error = NULL,
            destinatarios_pendientes = NULL, datos = NULL
        WHERE caja_id = $1 AND veces_reabierta = $2 AND reserva_token = $3
    `, [trabajo.caja_id, trabajo.veces_reabierta, trabajo.reserva_token]);
}

async function reprogramarCorreoCierre(trabajo, motivo, destinatarios = null) {
    const demoraSegundos = Math.min(3600, 30 * 2 ** Math.min(trabajo.intentos - 1, 7));
    return runQuery(`
        UPDATE correos_cierre
        SET disponible_en = CURRENT_TIMESTAMP + $4 * INTERVAL '1 second',
            reserva_token = NULL, ultimo_error = $5,
            destinatarios_pendientes = COALESCE($6, destinatarios_pendientes)
        WHERE caja_id = $1 AND veces_reabierta = $2 AND reserva_token = $3
    `, [trabajo.caja_id, trabajo.veces_reabierta, trabajo.reserva_token, demoraSegundos, motivo, destinatarios]);
}

module.exports = {
    encolarCorreoCierre, reservarCorreoCierre, renovarReservaCorreoCierre,
    confirmarCorreoCierre, reprogramarCorreoCierre
};
