const bcrypt = require('bcryptjs');
const { createHash, randomUUID } = require('node:crypto');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { getQuery, runQuery, enTransaccion } = require('./db');
const {
    BCRYPT_ROUNDS, consultarEnTenantActual, verificarBloqueoPersistente,
    registrarFalloPersistente, limpiarIntentosPersistentes
} = require('./auth.repo');
const { errorSupervisor, validarPinSupervisor, validarAutorizacionId } = require('../domain/supervisor');

const limite = { maxIntentos: 5, bloqueoMs: 15 * 60 * 1000 };
const denegada = () => errorSupervisor(403, 'La autorización no es válida para este cobro.');
const huella = datos => createHash('sha256').update(JSON.stringify(datos)).digest('hex');

// El llamador bloquea la fila del titular antes de comprobar el contador.
// Devolver false permite confirmar el fallo antes de comunicar el rechazo.
async function verificarCredencial(clave, valor, hash) {
    await verificarBloqueoPersistente(consultarEnTenantActual, clave, limite, 'Demasiados intentos de supervisión.');
    if (typeof valor !== 'string' || !valor || !await bcrypt.compare(valor, hash)) {
        await registrarFalloPersistente(consultarEnTenantActual, clave, limite);
        return false;
    }
    await limpiarIntentosPersistentes(consultarEnTenantActual, clave);
    return true;
}

async function gestionarPinSupervisor(usuarioId, password, pin, revocar) {
    const { tenantId } = exigirContextoTenant();
    const resultado = await enTransaccion(async () => {
        const titular = await getQuery(`
            SELECT pin_o_password FROM usuarios WHERE tenant_id = $1 AND id = $2
              AND activo = 1 AND rol IN ('admin', 'propietario') FOR UPDATE
        `, [tenantId, usuarioId]);
        if (!titular) throw denegada();
        if (!await verificarCredencial(`gestion-pin:${tenantId}:${usuarioId}`, password, titular.pin_o_password)) {
            return null;
        }
        if (revocar) {
            await runQuery(`
                UPDATE pines_supervisor SET pin_hash = NULL, revocado_en = clock_timestamp()
                WHERE tenant_id = $1 AND usuario_id = $2 AND revocado_en IS NULL
            `, [tenantId, usuarioId]);
            return { revocado: true };
        }
        const hash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
        const fila = await getQuery(`
            INSERT INTO pines_supervisor (tenant_id, usuario_id, version_pin, pin_hash, expira_en)
            VALUES ($1, $2, $3, $4, clock_timestamp() + interval '90 days')
            ON CONFLICT (tenant_id, usuario_id) DO UPDATE SET
                version_pin = EXCLUDED.version_pin, pin_hash = EXCLUDED.pin_hash,
                expira_en = EXCLUDED.expira_en, revocado_en = NULL
            RETURNING expira_en
        `, [tenantId, usuarioId, randomUUID(), hash]);
        return { expiraEn: fila.expira_en.toISOString() };
    });
    if (!resultado) throw errorSupervisor(403, 'Contraseña actual incorrecta.');
    return resultado;
}

async function configurarPinSupervisor(usuarioId, password, pin) {
    validarPinSupervisor(pin);
    return gestionarPinSupervisor(usuarioId, password, pin, false);
}

async function revocarPinSupervisor(usuarioId, password) {
    return gestionarPinSupervisor(usuarioId, password, null, true);
}

async function validarTerminal(operadorId, deviceId) {
    const { tenantId } = exigirContextoTenant();
    if (!deviceId || !await getQuery(`
        SELECT u.id FROM usuarios u JOIN dispositivos_pos d ON d.tenant_id = u.tenant_id
        WHERE u.tenant_id = $1 AND u.id = $2 AND u.rol = 'user' AND u.activo = 1
          AND d.id = $3 AND d.estado = 'activo' FOR SHARE OF u, d
    `, [tenantId, operadorId, deviceId])) throw denegada();
    return tenantId;
}

// La venta ya tiene bloqueados la clave de idempotencia y el turno.
async function emitirDescuento({ caja, deviceId, solicitud, nombreUsuario, pin }) {
    validarPinSupervisor(pin);
    if (typeof nombreUsuario !== 'string' || !nombreUsuario.trim()) throw errorSupervisor(422, 'Indica el usuario aprobador.');
    const tenantId = await validarTerminal(caja.usuario_id, deviceId);
    const aprobador = await getQuery(`
        SELECT u.id, p.version_pin, p.pin_hash
        FROM usuarios u JOIN pines_supervisor p ON p.tenant_id = u.tenant_id AND p.usuario_id = u.id
        WHERE u.tenant_id = $1 AND LOWER(u.nombre_usuario) = LOWER($2)
          AND u.activo = 1 AND u.rol IN ('admin', 'propietario') AND u.id <> $3
          AND p.revocado_en IS NULL AND p.expira_en > clock_timestamp()
        FOR SHARE OF u FOR UPDATE OF p
    `, [tenantId, nombreUsuario.trim(), caja.usuario_id]);
    if (!aprobador || !await verificarCredencial(
        `aprobacion:${tenantId}:${aprobador.id}`, pin, aprobador.pin_hash
    )) return null;

    const { claveVenta, brutoCentavos, descuento, motivo } = solicitud;
    const huellaSolicitud = huella(solicitud.contenido);
    const huellaCatalogo = huella(solicitud.catalogo);
    if (motivo.includes(pin)) throw errorSupervisor(422, 'El motivo contiene la credencial de aprobación.');
    const anterior = await getQuery(`
        SELECT *, expira_en > clock_timestamp() AS vigente FROM autorizaciones_descuento
        WHERE clave_venta = $1 AND cancelada_en IS NULL FOR UPDATE
    `, [claveVenta]);
    if (anterior) {
        if (anterior.tenant_id !== tenantId || anterior.operador_id !== caja.usuario_id ||
            anterior.caja_id !== caja.id || Number(anterior.dispositivo_id) !== Number(deviceId) ||
            anterior.movimiento_id) throw denegada();
        if (anterior.vigente && anterior.version_pin === aprobador.version_pin &&
            anterior.reapertura === caja.veces_reabierta && anterior.huella_solicitud === huellaSolicitud &&
            anterior.huella_catalogo === huellaCatalogo) {
            return { autorizacionId: anterior.id, expiraEn: anterior.expira_en.toISOString() };
        }
        await runQuery('UPDATE autorizaciones_descuento SET cancelada_en = clock_timestamp() WHERE id = $1', [anterior.id]);
    }
    const fila = await getQuery(`
        INSERT INTO autorizaciones_descuento (id, tenant_id, operador_id, aprobador_id, version_pin,
            caja_id, reapertura, dispositivo_id, clave_venta, huella_solicitud, huella_catalogo,
            bruto_centavos, descuento_centavos, motivo, expira_en)
        SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
               LEAST(expira_en, clock_timestamp() + interval '2 minutes')
        FROM pines_supervisor WHERE tenant_id = $2 AND usuario_id = $4 AND expira_en > clock_timestamp()
        RETURNING id, expira_en
    `, [randomUUID(), tenantId, caja.usuario_id, aprobador.id, aprobador.version_pin, caja.id,
        caja.veces_reabierta, deviceId, claveVenta, huellaSolicitud, huellaCatalogo, brutoCentavos, descuento, motivo]);
    if (!fila) throw denegada();
    return { autorizacionId: fila.id, expiraEn: fila.expira_en.toISOString() };
}

async function cancelarAutorizacion(operadorId, deviceId, autorizacionId) {
    validarAutorizacionId(autorizacionId);
    return enTransaccion(async () => {
        const tenantId = await validarTerminal(operadorId, deviceId);
        const fila = await getQuery(`
            UPDATE autorizaciones_descuento SET cancelada_en = COALESCE(cancelada_en, clock_timestamp())
            WHERE tenant_id = $1 AND operador_id = $2 AND dispositivo_id = $3 AND id = $4
              AND movimiento_id IS NULL RETURNING id
        `, [tenantId, operadorId, deviceId, autorizacionId]);
        if (!fila) throw denegada();
        return { cancelada: true };
    });
}

async function prepararConsumoDescuento({ caja, deviceId, autorizacionId, solicitud }) {
    const { client } = exigirContextoTenant();
    if (!client) throw denegada();
    const tenantId = await validarTerminal(caja.usuario_id, deviceId);
    const fila = await getQuery(`
        SELECT a.id FROM autorizaciones_descuento a
        JOIN usuarios u ON u.tenant_id = a.tenant_id AND u.id = a.aprobador_id
        JOIN pines_supervisor p ON p.tenant_id = u.tenant_id AND p.usuario_id = u.id
        WHERE a.id = $1 AND a.tenant_id = $2 AND a.operador_id = $3 AND a.dispositivo_id = $4
          AND a.caja_id = $5 AND a.reapertura = $6 AND a.clave_venta = $7
          AND a.huella_solicitud = $8 AND a.huella_catalogo = $9
          AND a.bruto_centavos = $10 AND a.descuento_centavos = $11
          AND a.consumida_en IS NULL AND a.cancelada_en IS NULL AND a.expira_en > clock_timestamp()
          AND u.activo = 1 AND u.rol IN ('admin', 'propietario')
          AND p.version_pin = a.version_pin AND p.revocado_en IS NULL AND p.expira_en > clock_timestamp()
        FOR SHARE OF u, p FOR UPDATE OF a
    `, [autorizacionId, tenantId, caja.usuario_id, deviceId, caja.id, caja.veces_reabierta,
        solicitud.claveVenta, huella(solicitud.contenido), huella(solicitud.catalogo),
        solicitud.brutoCentavos, solicitud.descuento]);
    if (!fila) throw denegada();
    // Solo la transacción que conserva los bloqueos puede completar el consumo.
    return movimientoId => {
        if (exigirContextoTenant().client !== client) throw denegada();
        return consumirDescuento(autorizacionId, movimientoId);
    };
}

async function verificarReintento(movimientoId, operadorId, deviceId, autorizacionId, solicitud) {
    const fila = await getQuery(`
        SELECT id, tenant_id, dispositivo_id, huella_solicitud
        FROM autorizaciones_descuento WHERE movimiento_id = $1
    `, [movimientoId]);
    if (!fila && !solicitud) return;
    if (!fila || !solicitud || fila.id !== autorizacionId || fila.huella_solicitud !== huella(solicitud.contenido) ||
        Number(fila.dispositivo_id) !== Number(deviceId) ||
        fila.tenant_id !== await validarTerminal(operadorId, deviceId)) {
        throw errorSupervisor(409, 'El reintento difiere de la venta autorizada.');
    }
}

async function consumirDescuento(autorizacionId, movimientoId) {
    const { tenantId } = exigirContextoTenant();
    const resultado = await runQuery(`
        WITH consumida AS (
            UPDATE autorizaciones_descuento SET consumida_en = clock_timestamp(), movimiento_id = $1
            WHERE id = $2 AND tenant_id = $3 AND cancelada_en IS NULL AND consumida_en IS NULL
              AND expira_en > clock_timestamp()
            RETURNING *
        )
        INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, motivo, despues)
        SELECT 'movimientos', movimiento_id, 'descuento_supervisado', operador_id, motivo,
               jsonb_build_object('aprobador_id', aprobador_id, 'dispositivo_id', dispositivo_id,
                                  'caja_id', caja_id, 'descuento_centavos', descuento_centavos)
        FROM consumida
    `, [movimientoId, autorizacionId, tenantId]);
    if (!resultado.changes) throw denegada();
}

module.exports = {
    configurarPinSupervisor, revocarPinSupervisor, cancelarAutorizacion,
    emitirDescuento, prepararConsumoDescuento, verificarReintento
};
