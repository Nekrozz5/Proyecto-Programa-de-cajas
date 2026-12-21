const { createHmac, randomUUID } = require('node:crypto');
const { getQuery, allQuery, enTransaccion, runQuery } = require('./db');
const { entornoDePrueba, identificarOperacion, conBloqueoCupos, operacionPrevia, concederPlaza, conflicto } = require('./cupos.repo');
const { esProduccion, exigirSecretoSesionProduccion } = require('../lib/secretos');
const { obtenerContextoTenantActual } = require('../tenancy/tenant-context');
const { sedeActual, instalada, denegar } = require('./sucursales.repo');

const UUID_TENANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function resolverTenant(tenantId) {
    const contexto = obtenerContextoTenantActual();
    const tenant = contexto?.tenantId;
    if (!UUID_TENANT.test(tenant) || (tenantId != null && tenantId !== tenant)) {
        throw new Error('Contexto de tenant inválido o ausente.');
    }
    return tenant;
}

function validarClavePublica(clavePublica) {
    const valor = String(clavePublica || '').trim();
    if (valor.length < 32 || valor.length > 4096) {
        throw new Error('La clave pública del dispositivo no tiene un formato válido.');
    }
    if (/private\s*key|privatekey/i.test(valor)) {
        throw new Error('Solo se permite registrar la clave pública del dispositivo.');
    }
    return valor;
}

function validarNombre(nombre) {
    const valor = String(nombre || '').trim();
    if (!valor || valor.length > 120) throw new Error('El nombre de la terminal es obligatorio.');
    return valor;
}

function dispositivoActivo(fila) {
    return {
        id: fila.id,
        tenantId: fila.tenant_id,
        nombre: fila.nombre,
        clavePublica: fila.clave_publica,
        estado: fila.estado,
        creadoEn: fila.creado_en
    };
}

// La incorporación reutiliza la activación con su asignación comercial ya
// bloqueada en control. La entrada ordinaria usa su verificación de cupos.
async function emparejarDispositivo({ tenantId, administradorId, nombre, clavePublica, operacionId },
    canje = false, conceder = concederPlaza) {
    const tenant = resolverTenant(tenantId);
    const adminId = Number(administradorId);
    const nombreValido = validarNombre(nombre);
    const claveValida = validarClavePublica(clavePublica);

    if (!Number.isSafeInteger(adminId) || adminId <= 0) throw new Error('Administrador inválido.');

    const operacion = identificarOperacion(operacionId);
    return conBloqueoCupos(async () => {
        const sede = canje ? await sedeDelCanje(tenant, adminId) : await sedeActual(adminId);
        const administrador = await getQuery(`
            SELECT id, tenant_id, rol, activo
            FROM usuarios
            WHERE tenant_id = $1 AND id = $2 AND activo = 1
            LIMIT 1
        `, [tenant, adminId]);
        if (!administrador || !['admin', 'propietario', 'developer'].includes(administrador.rol)) {
            throw new Error('El administrador no existe, está inactivo o no tiene permisos.');
        }

        const tipo = 'emparejamiento';
        const anterior = await operacionPrevia(operacion, tipo, adminId);
        if (anterior) {
            // Otro desafío no puede sustituir al ya canjeado.
            if (canje) throw conflicto();
            const misma = await getQuery(`
                SELECT id, tenant_id, nombre, clave_publica, estado, creado_en FROM dispositivos_pos
                WHERE tenant_id = $1 AND id = $2 AND estado = 'activo' AND nombre = $3 AND clave_publica = $4
            `, [tenant, anterior.dispositivo_id, nombreValido, claveValida]);
            if (!misma) throw conflicto();
            if (sede) await exigirTerminal(sede, misma.id);
            return dispositivoActivo(misma);
        }
        if (sede && await getQuery(`SELECT 1 FROM dispositivos_pos WHERE tenant_id = $1
            AND lower(nombre) = lower($2) AND estado <> 'revocado'`, [tenant, nombreValido])) throw conflicto();
        const terminal = await conceder({ operacionId: operacion, tipo, actorId: adminId },
            () => activarDispositivo(tenant, nombreValido, claveValida, adminId));
        if (sede) await runQuery('INSERT INTO sucursal_terminales VALUES ($1,$2,$3)', [tenant, sede.id, terminal.id]);
        return dispositivoActivo(terminal);
    });
}

async function exigirTerminal(sede, id) {
    if (!await getQuery(`SELECT 1 FROM sucursal_terminales
        WHERE tenant_id = $1 AND sede_id = $2 AND dispositivo_id = $3`, [sede.tenantId, sede.id, id])) throw denegar();
}

// El desafío anterior solo identifica al administrador. Su alcance resulta
// inequívoco exclusivamente mientras no haya existido otra sede.
async function sedeDelCanje(tenantId, adminId) {
    if (!await instalada(obtenerContextoTenantActual().client)) return null;
    const sede = await getQuery(`SELECT s.id FROM sucursales s JOIN sucursal_accesos a
        ON a.tenant_id = s.tenant_id AND a.sede_id = s.id
        WHERE s.tenant_id = $1 AND a.usuario_id = $2 AND a.activo AND s.principal AND s.activa
          AND NOT EXISTS (SELECT FROM sucursales WHERE NOT principal)
          AND to_regclass('sucursal_operacion') IS NULL`, [tenantId, adminId]);
    if (!sede) throw denegar();
    return { ...sede, tenantId };
}

async function activarDispositivo(tenant, nombreValido, claveValida, adminId) {
    const pendiente = await getQuery(`
        INSERT INTO dispositivos_pos
            (tenant_id, nombre, clave_publica, estado, creado_por)
        VALUES ($1, $2, $3, 'pendiente', $4)
        ON CONFLICT (tenant_id, clave_publica) DO NOTHING
        RETURNING id
    `, [tenant, nombreValido, claveValida, adminId]);
    if (!pendiente) throw new Error('La clave pública ya está registrada en este tenant.');

    const activo = await getQuery(`
        UPDATE dispositivos_pos
        SET estado = 'activo'
        WHERE id = $1 AND tenant_id = $2 AND estado = 'pendiente'
        RETURNING id, tenant_id, nombre, clave_publica, estado, creado_en
    `, [pendiente.id, tenant]);
    if (!activo || activo.estado !== 'activo') {
        throw new Error('La terminal no pudo alcanzar el estado activo.');
    }

    return activo;
}

// El código sigue siendo de un solo uso. Solo se puede recuperar el resultado
// original con la misma clave, nombre y desafío todavía vigente. El HMAC y
// el bloqueo de canje siguen el contrato de device-auth, sin guardar el código.
async function confirmarEmparejamientoConCupo({ tenantId, codigo, ip, nombre, clavePublica, operacionId }) {
    const tenant = resolverTenant(tenantId);
    const { confirmarEmparejamiento, canjearDesafioEmparejamientoConLimite } = require('../tenancy/device-auth');
    if (!entornoDePrueba()) {
        return confirmarEmparejamiento({ tenantId: tenant, codigo, ip, nombre, clavePublica });
    }
    const operacion = identificarOperacion(operacionId) ?? randomUUID();
    const secreto = esProduccion() ? exigirSecretoSesionProduccion() : process.env.SESSION_SECRET?.trim();
    if (!secreto) throw Object.assign(new Error('Emparejamiento no disponible.'), { status: 503 });
    const normalizado = String(codigo || '').replace(/\s+/g, '');
    const hash = createHmac('sha256', secreto).update(`${tenant}:${normalizado}`).digest('hex');
    const resultado = await enTransaccion(async () => {
        await runQuery('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`emparejar:tenant:${tenant}`]);
        const previo = await getQuery(`
            SELECT d.id, d.tenant_id, d.nombre, d.clave_publica, d.estado, d.creado_en, c.administrador_id
            FROM dispositivos_pos_desafios c
            JOIN cupos_operaciones o ON o.tenant_id = c.tenant_id AND o.operacion_id = c.operacion_cupo
            JOIN dispositivos_pos d ON d.tenant_id = c.tenant_id AND d.id = o.dispositivo_id
            JOIN usuarios u ON u.tenant_id = c.tenant_id AND u.id = c.administrador_id
            WHERE c.tenant_id = $1 AND c.hash_codigo = $2 AND c.usado_en IS NOT NULL
              AND c.expira_en > clock_timestamp() AND d.estado = 'activo' AND d.nombre = $3 AND d.clave_publica = $4
              AND ($5::uuid IS NULL OR o.operacion_id = $5)
              AND u.activo = 1 AND u.rol IN ('admin','propietario','developer')
            FOR SHARE OF d, u
        `, [tenant, hash, String(nombre || '').trim(), String(clavePublica || '').trim(), operacionId ?? null]);
        if (previo) {
            const sede = await sedeDelCanje(tenant, previo.administrador_id);
            if (sede) await exigirTerminal(sede, previo.id);
            return { dispositivo: dispositivoActivo(previo) };
        }

        let validado = false;
        try {
            const dispositivo = await canjearDesafioEmparejamientoConLimite({ tenantId: tenant, codigo, ip }, async desafio => {
                validado = true;
                const activo = await emparejarDispositivo({
                    tenantId: tenant, administradorId: desafio.administradorId, nombre, clavePublica, operacionId: operacion
                }, true);
                const vinculo = await runQuery(`
                    UPDATE dispositivos_pos_desafios SET operacion_cupo = $3
                    WHERE tenant_id = $1 AND hash_codigo = $2 AND usado_en IS NOT NULL AND operacion_cupo IS NULL
                `, [tenant, hash, operacion]);
                if (vinculo.changes !== 1) throw conflicto();
                return activo;
            });
            return { dispositivo };
        } catch (error) {
            // Tras validar, cualquier fallo debe revertir también el marcado.
            // Antes de validar, confirmar los contadores de códigos inválidos.
            if (validado) throw error;
            return { error };
        }
    });
    if (resultado.error) throw resultado.error;
    return resultado.dispositivo;
}

async function obtenerEstadoDispositivo({ tenantId, clavePublica }) {
    const tenant = resolverTenant(tenantId);
    const sede = await sedeActual();
    const clave = validarClavePublica(clavePublica);
    const dispositivo = await getQuery(`
        SELECT id, tenant_id, nombre, clave_publica, estado, creado_en, ultimo_acceso
        FROM dispositivos_pos
        WHERE tenant_id = $1 AND clave_publica = $2
          ${sede ? 'AND id IN (SELECT dispositivo_id FROM sucursal_terminales WHERE tenant_id = $1 AND sede_id = $3)' : ''}
        LIMIT 1
    `, sede ? [tenant, clave, sede.id] : [tenant, clave]);
    if (!dispositivo) return null;
    return {
        id: dispositivo.id,
        tenantId: dispositivo.tenant_id,
        nombre: dispositivo.nombre,
        clavePublica: dispositivo.clave_publica,
        estado: dispositivo.estado,
        creadoEn: dispositivo.creado_en,
        ultimoAcceso: dispositivo.ultimo_acceso
    };
}

async function listarDispositivos({ tenantId } = {}) {
    const tenant = resolverTenant(tenantId);
    const sede = await sedeActual();
    if (sede?.rol === 'user') throw denegar();
    const dispositivos = await allQuery(`
        SELECT id, tenant_id, nombre, estado, creado_en, ultimo_acceso, revocado_en
        FROM dispositivos_pos
        WHERE tenant_id = $1
        ${sede ? 'AND id IN (SELECT dispositivo_id FROM sucursal_terminales WHERE tenant_id = $1 AND sede_id = $2)' : ''}
        ORDER BY CASE estado WHEN 'activo' THEN 1 WHEN 'pendiente' THEN 2 ELSE 3 END, LOWER(nombre) ASC, id ASC
    `, sede ? [tenant, sede.id] : [tenant]);
    return dispositivos.map((dispositivo) => ({
        id: dispositivo.id,
        tenantId: dispositivo.tenant_id,
        nombre: dispositivo.nombre,
        estado: dispositivo.estado,
        creadoEn: dispositivo.creado_en,
        ultimoAcceso: dispositivo.ultimo_acceso,
        revocadoEn: dispositivo.revocado_en
    }));
}

async function revocarDispositivo({ tenantId, dispositivoId, administradorId }) {
    const tenant = resolverTenant(tenantId);
    const id = Number(dispositivoId);
    const adminId = Number(administradorId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Dispositivo inválido.');
    if (!Number.isSafeInteger(adminId) || adminId <= 0) throw new Error('Administrador inválido.');

    return conBloqueoCupos(async () => {
        const sede = await sedeActual(adminId);
        if (sede) await exigirTerminal(sede, id);
        const administrador = await getQuery(`
            SELECT id, rol, activo FROM usuarios
            WHERE tenant_id = $1 AND id = $2 AND activo = 1 LIMIT 1
        `, [tenant, adminId]);
        if (!administrador || !['admin', 'propietario', 'developer'].includes(administrador.rol)) {
            throw new Error('El administrador no existe, está inactivo o no tiene permisos.');
        }

        const revocado = await getQuery(`
            UPDATE dispositivos_pos
            SET estado = 'revocado', revocado_en = CURRENT_TIMESTAMP
            WHERE tenant_id = $1 AND id = $2 AND estado <> 'revocado'
            RETURNING id, nombre, estado, revocado_en
        `, [tenant, id]);
        if (!revocado) throw new Error('La terminal no existe o ya fue revocada.');
        return revocado;
    });
}

module.exports = {
    emparejarDispositivo,
    confirmarEmparejamientoConCupo,
    obtenerEstadoDispositivo,
    listarDispositivos,
    revocarDispositivo,
    validarClavePublica
};
