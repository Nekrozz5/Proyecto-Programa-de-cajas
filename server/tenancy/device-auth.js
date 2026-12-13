const crypto = require('crypto');
const { esProduccion, exigirSecretoSesionProduccion } = require('../lib/secretos');
const { getQuery, runQuery, enTransaccion } = require('../repositories/db');
const { emparejarDispositivo } = require('../repositories/dispositivos.repo');
const {
    consultarEnTenantActual,
    verificarBloqueoPersistente,
    registrarFalloPersistente,
    limpiarIntentosPersistentes
} = require('../repositories/auth.repo');
const { exigirContextoTenant } = require('./tenant-context');

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const CHALLENGE_LENGTH = 8;
const MAX_DESAFIOS_VIGENTES = 50;
const LOTE_LIMPIEZA_DESAFIOS = 100;
const MAX_REINTENTOS_COLISION = 5;
const ADMINISTRADOR_INVALIDO = 'Administrador inválido para el desafío de emparejamiento.';
const CODIGO_NO_CANJEABLE = 'Código de emparejamiento inválido, expirado o perteneciente a otro tenant.';
const MENSAJE_BLOQUEO = 'Demasiados intentos de emparejamiento.';
const DURACION_LIMITE_EMPAREJAMIENTO_MS = 15 * 60 * 1000;
const LIMITE_EMPAREJAMIENTO_IP = { maxIntentos: 5, bloqueoMs: DURACION_LIMITE_EMPAREJAMIENTO_MS };
const LIMITE_EMPAREJAMIENTO_TENANT = { maxIntentos: 20, bloqueoMs: DURACION_LIMITE_EMPAREJAMIENTO_MS };

function normalizarTenantId(tenantId) {
    const valor = String(tenantId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(valor)) {
        throw new Error('Tenant inválido para el desafío de emparejamiento.');
    }
    return valor.toLowerCase();
}

function normalizarCodigo(codigo) {
    const valor = String(codigo || '').replace(/\s+/g, '');
    if (!new RegExp(`^\\d{${CHALLENGE_LENGTH}}$`).test(valor)) {
        throw new Error('El código de emparejamiento no es válido.');
    }
    return valor;
}

function obtenerClaveHmac() {
    if (esProduccion()) return exigirSecretoSesionProduccion();
    const secreto = process.env.SESSION_SECRET?.trim();
    if (!secreto) throw new Error('SESSION_SECRET no está definido.');
    return secreto;
}

function hashCodigo(tenant, codigo, secreto) {
    return crypto.createHmac('sha256', secreto).update(`${tenant}:${codigo}`, 'utf8').digest('hex');
}

function purgarDesafios(tenant) {
    return runQuery(`
        DELETE FROM dispositivos_pos_desafios AS desafio
        USING (
            SELECT hash_codigo
            FROM dispositivos_pos_desafios
            WHERE tenant_id = $1 AND expira_en <= statement_timestamp()
            ORDER BY expira_en
            LIMIT $2
            FOR UPDATE SKIP LOCKED
        ) AS vencido
        WHERE desafio.tenant_id = $1 AND desafio.hash_codigo = vencido.hash_codigo
    `, [tenant, LOTE_LIMPIEZA_DESAFIOS]);
}

async function crearDesafioEmparejamiento(tenantId, administradorId) {
    const tenant = normalizarTenantId(tenantId);
    const adminId = Number(administradorId);
    if (!Number.isInteger(adminId) || adminId <= 0) {
        throw new Error(ADMINISTRADOR_INVALIDO);
    }
    if (tenant !== exigirContextoTenant().tenantId.toLowerCase()) {
        throw new Error('Contexto de tenant inválido o ausente.');
    }
    const secreto = obtenerClaveHmac();

    let desafio;
    try {
        desafio = await enTransaccion(async () => {
            // Serializa el conteo y la inserción entre emisores del mismo tenant.
            await runQuery("SELECT pg_advisory_xact_lock(hashtextextended('dispositivos_pos_desafios:' || $1, 0))", [tenant]);
            await purgarDesafios(tenant);
            const { total } = await getQuery(`
                SELECT COUNT(*)::int AS total FROM dispositivos_pos_desafios
                WHERE tenant_id = $1 AND usado_en IS NULL AND expira_en > statement_timestamp()
            `, [tenant]);
            if (total >= MAX_DESAFIOS_VIGENTES) return null;

            for (let intento = 0; intento <= MAX_REINTENTOS_COLISION; intento += 1) {
                const codigo = String(crypto.randomInt(0, 10 ** CHALLENGE_LENGTH)).padStart(CHALLENGE_LENGTH, '0');
                const fila = await getQuery(`
                    INSERT INTO dispositivos_pos_desafios (tenant_id, hash_codigo, administrador_id, creado_en, expira_en)
                    VALUES ($1, $2, $3, statement_timestamp(),
                            statement_timestamp() + $4::double precision * INTERVAL '1 millisecond')
                    ON CONFLICT DO NOTHING
                    RETURNING expira_en
                `, [tenant, hashCodigo(tenant, codigo, secreto), adminId, CHALLENGE_TTL_MS]);
                if (fila) {
                    return {
                        codigo,
                        expiraEn: fila.expira_en.toISOString(),
                        expiraEnEpochMs: fila.expira_en.getTime()
                    };
                }
            }
            throw new Error('No se pudo generar un código de emparejamiento único.');
        });
    } catch (error) {
        if (error.code === '23503') throw new Error(ADMINISTRADOR_INVALIDO);
        throw error;
    }
    if (!desafio) throw new Error(`Se alcanzó el límite de ${MAX_DESAFIOS_VIGENTES} desafíos de emparejamiento vigentes.`);
    return desafio;
}

function marcarDesafioUsado(codigo, tenant) {
    const hash = hashCodigo(tenant, codigo, obtenerClaveHmac());
    return getQuery(`
        UPDATE dispositivos_pos_desafios
        SET usado_en = clock_timestamp()
        WHERE tenant_id = $1 AND hash_codigo = $2 AND usado_en IS NULL AND expira_en > clock_timestamp()
        RETURNING administrador_id, creado_en, expira_en
    `, [tenant, hash]);
}

function identificarDesafio(desafio, tenant) {
    if (!desafio) throw new Error(CODIGO_NO_CANJEABLE);

    return {
        tenantId: tenant,
        administradorId: Number(desafio.administrador_id),
        creadoEn: desafio.creado_en.getTime(),
        expiraEn: desafio.expira_en.getTime()
    };
}

async function consumirDesafioEmparejamiento(codigo, tenantId) {
    const codigoNormalizado = normalizarCodigo(codigo);
    const tenant = normalizarTenantId(tenantId);
    if (tenant !== exigirContextoTenant().tenantId.toLowerCase()) throw new Error(CODIGO_NO_CANJEABLE);
    const desafio = await enTransaccion(async () => {
        await purgarDesafios(tenant);
        return marcarDesafioUsado(codigoNormalizado, tenant);
    });
    return identificarDesafio(desafio, tenant);
}

async function canjearDesafioEmparejamientoConLimite({ codigo, tenantId, ip = 'default' }, confirmar = (desafio) => desafio) {
    const tenant = normalizarTenantId(tenantId);
    if (tenant !== exigirContextoTenant().tenantId.toLowerCase()) throw new Error(CODIGO_NO_CANJEABLE);
    const claveTenant = `emparejar:tenant:${tenant}`;
    const claveIp = ip === 'default' ? null : `emparejar:ip:${ip}`;

    const resultado = await enTransaccion(async () => {
        // El tope del tenant también debe cumplirse entre tareas y peticiones simultáneas.
        await runQuery('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [claveTenant]);
        await verificarBloqueoPersistente(consultarEnTenantActual, claveTenant, LIMITE_EMPAREJAMIENTO_TENANT, MENSAJE_BLOQUEO);
        if (claveIp) {
            await verificarBloqueoPersistente(consultarEnTenantActual, claveIp, LIMITE_EMPAREJAMIENTO_IP, MENSAJE_BLOQUEO);
        }

        await purgarDesafios(tenant);
        // Permite registrar el fallo incluso si la consulta del canje aborta la transacción.
        await runQuery('SAVEPOINT consumir_desafio_pos');
        let desafio;
        try {
            desafio = identificarDesafio(await marcarDesafioUsado(normalizarCodigo(codigo), tenant), tenant);
        } catch (error) {
            await runQuery('ROLLBACK TO SAVEPOINT consumir_desafio_pos');
            await registrarFalloPersistente(consultarEnTenantActual, claveTenant, LIMITE_EMPAREJAMIENTO_TENANT);
            if (claveIp) await registrarFalloPersistente(consultarEnTenantActual, claveIp, LIMITE_EMPAREJAMIENTO_IP);
            return { error };
        }

        // La vinculación usa el mismo cliente transaccional que marcó el desafío.
        const confirmado = await confirmar(desafio);
        await limpiarIntentosPersistentes(consultarEnTenantActual, claveIp);
        return { confirmado };
    });

    // Relanza el error una vez confirmados los contadores.
    if (resultado.error) throw resultado.error;
    return resultado.confirmado;
}

function confirmarEmparejamiento({ codigo, tenantId, ip, nombre, clavePublica }) {
    return canjearDesafioEmparejamientoConLimite({ codigo, tenantId, ip }, (desafio) =>
        emparejarDispositivo({ tenantId, administradorId: desafio.administradorId, nombre, clavePublica })
    );
}

module.exports = {
    CHALLENGE_TTL_MS,
    crearDesafioEmparejamiento,
    consumirDesafioEmparejamiento,
    canjearDesafioEmparejamientoConLimite,
    confirmarEmparejamiento
};
