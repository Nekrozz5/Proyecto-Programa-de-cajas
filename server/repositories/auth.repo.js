/**
 * server/repositories/auth.repo.js
 * Repositorio de autenticación, usuarios, roles y seguridad.
 * Control de intentos fallidos, rate limiting persistente y hashing bcrypt.
 */

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { runQuery, getQuery, allQuery, enTransaccion, obtenerPoolOperativo } = require('./db');
const { instalada, sedeActual, denegar } = require('./sucursales.repo');
const { identificarOperacion, conBloqueoCupos, operacionPrevia, concederPlaza, conflicto } = require('./cupos.repo');
const { obtenerContextoTenantActual, exigirContextoTenant, ejecutarConContextoTenant } = require('../tenancy/tenant-context');

const UUID_TENANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const BCRYPT_ROUNDS = 10;
const MAX_INTENTOS_LOGIN = 5;
const TIEMPO_BLOQUEO_LOGIN_MS = 15 * 60 * 1000; // 15 minutos

// Segundo contador por cuenta (sin IP): evita que rotar la IP permita fuerza bruta ilimitada.
// 20 intentos fallidos dentro de una ventana de 15 minutos bloquean la cuenta 15 minutos.
const MAX_INTENTOS_CUENTA = 20;
const VENTANA_INTENTOS_CUENTA_MS = 15 * 60 * 1000;
const TIEMPO_BLOQUEO_CUENTA_MS = 15 * 60 * 1000;
const PRUEBA_DISPOSITIVO_TTL_MS = 5 * 60 * 1000;

const LIMITE_LOGIN_IP = { maxIntentos: MAX_INTENTOS_LOGIN, bloqueoMs: TIEMPO_BLOQUEO_LOGIN_MS };
const LIMITE_LOGIN_CUENTA = {
    maxIntentos: MAX_INTENTOS_CUENTA,
    ventanaMs: VENTANA_INTENTOS_CUENTA_MS,
    bloqueoMs: TIEMPO_BLOQUEO_CUENTA_MS
};

function esHashBcrypt(valor) {
    return typeof valor === 'string' && /^\$2[aby]\$\d{2}\$/.test(valor);
}

function exigirTenantId(tenantId) {
    const valor = String(tenantId || '').trim();
    const contexto = obtenerContextoTenantActual();
    if (!UUID_TENANT.test(valor) || (contexto && valor !== contexto.tenantId)) {
        throw new Error('Contexto de tenant inválido o ausente.');
    }
    return valor;
}

function obtenerTenantId() {
    return exigirTenantId(exigirContextoTenant().tenantId);
}

function consultarConPoolTenant(pool, tenantId, sql, params) {
    const tenant = exigirTenantId(tenantId);
    const conexion = exigirPoolTenant(pool);
    const activo = obtenerContextoTenantActual();
    if (activo) return conexion.query(sql, params);
    return ejecutarConContextoTenant({ tenantId: tenant, tenant: { tenant_id: tenant }, pool: conexion },
        () => conexion.query(sql, params));
}

function exigirPoolTenant(pool) {
    if (!pool || typeof pool.query !== 'function') {
        throw new Error('Conexión PostgreSQL del tenant requerida.');
    }
    return pool;
}

function normalizarDeviceId(deviceId) {
    const valor = Number(deviceId);
    return Number.isSafeInteger(valor) && valor > 0 ? valor : null;
}

function decodificarFirma(firma) {
    const valor = String(firma || '').trim();
    if (!valor || valor.length > 8192) return null;
    try {
        const buffer = /^[0-9a-f]+$/i.test(valor) && valor.length % 2 === 0
            ? Buffer.from(valor, 'hex')
            : Buffer.from(valor.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        return buffer.length > 0 ? buffer : null;
    } catch (_) {
        return null;
    }
}

function errorDispositivoNoAutorizado() {
    const error = new Error('El dispositivo no está activo o la prueba criptográfica no es válida.');
    error.status = 403;
    return error;
}

/**
 * Comprueba posesión de la clave privada del terminal y su estado en el tenant.
 * El cliente firma exactamente el texto de `challenge` con la clave privada
 * correspondiente a `clave_publica` usando SHA-256.
 */
async function verificarPruebaDispositivo({ tenantId, deviceId, challenge, signature }, pool = null) {
    const tenant = exigirTenantId(tenantId);
    const id = normalizarDeviceId(deviceId);
    const desafio = String(challenge || '').trim();
    const firma = decodificarFirma(signature);
    if (!id || desafio.length < 8 || desafio.length > 2048 || !firma) throw errorDispositivoNoAutorizado();

    const consultar = pool
        ? async (sql, params) => (await consultarConPoolTenant(pool, tenant, sql, params)).rows[0]
        : getQuery;
    let dispositivo;
    try {
        dispositivo = await consultar(`
            SELECT id, tenant_id, clave_publica, estado
            FROM dispositivos_pos
            WHERE tenant_id = $1 AND id = $2
        `, [tenant, id]);
    } catch (_) {
        throw errorDispositivoNoAutorizado();
    }

    if (!dispositivo || dispositivo.estado !== 'activo') throw errorDispositivoNoAutorizado();

    let válida = false;
    try {
        const clave = crypto.createPublicKey(dispositivo.clave_publica);
        const datos = Buffer.from(desafio, 'utf8');
        válida = crypto.verify('sha256', datos, clave, firma);
        // WebCrypto entrega firmas ECDSA en formato IEEE-P1363; Node acepta DER
        // por defecto, así que se prueba también el formato interoperable.
        if (!válida) válida = crypto.verify('sha256', datos, { key: clave, dsaEncoding: 'ieee-p1363' }, firma);
    } catch (_) {
        válida = false;
    }
    if (!válida) throw errorDispositivoNoAutorizado();

    const hashDesafio = crypto.createHash('sha256').update(desafio).digest('hex');
    const limpiar = pool
        ? (sql, params) => consultarConPoolTenant(pool, tenant, sql, params)
        : async (sql, params) => ({ rowCount: (await runQuery(sql, params)).changes });
    await limpiar('DELETE FROM dispositivo_pruebas_usadas WHERE expira_en <= CURRENT_TIMESTAMP', []);
    const prueba = await limpiar(`
        INSERT INTO dispositivo_pruebas_usadas (tenant_id, device_id, hash_desafio, expira_en)
        VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '5 minutes')
        ON CONFLICT DO NOTHING
    `, [tenant, id, hashDesafio]);
    if (!prueba.rowCount) throw errorDispositivoNoAutorizado();

    const sqlActualizacion = `
        UPDATE dispositivos_pos SET ultimo_acceso = CURRENT_TIMESTAMP
        WHERE tenant_id = $1 AND id = $2 AND estado = 'activo' AND clave_publica = $3
    `;
    const parametros = [tenant, id, dispositivo.clave_publica];
    const cambios = pool
        ? (await consultarConPoolTenant(pool, tenant, sqlActualizacion, parametros)).rowCount
        : (await runQuery(sqlActualizacion, parametros)).changes;
    if (!cambios) throw errorDispositivoNoAutorizado();

    return { id, tenantId: tenant, estado: 'activo' };
}

async function obtenerEstadoDispositivoParaSesion(tenantId, deviceId, pool = null) {
    const tenant = exigirTenantId(tenantId);
    const id = normalizarDeviceId(deviceId);
    if (!id) return false;
    let dispositivo;
    try {
        const sql = `
            SELECT id, tenant_id, estado FROM dispositivos_pos
            WHERE tenant_id = $1 AND id = $2
        `;
        dispositivo = pool
            ? (await consultarConPoolTenant(pool, tenant, sql, [tenant, id])).rows[0]
            : await getQuery(sql, [tenant, id]);
    } catch (_) {
        return false;
    }
    return Boolean(dispositivo && dispositivo.estado === 'activo');
}

// Cada reactivación confirma un único comprobante inmutable (v28) en la
// transacción que devuelve la plaza. Leerlo junto con el usuario evita
// mezclar su estado y su revisión, incluso si dos cambios coinciden en hora.
const REVISION_CAJERO_SQL = `CASE WHEN usuarios.rol = 'user' THEN (
    SELECT count(*)::int FROM cupos_operaciones o
    WHERE o.tenant_id = usuarios.tenant_id AND o.usuario_id = usuarios.id AND o.tipo = 'reactivacion'
) END AS revision_cajero`;

function usuarioDeSesion(fila) {
    return {
        id: fila.id,
        tenantId: fila.tenant_id,
        nombre: fila.nombre_visible,
        nombreUsuario: fila.nombre_usuario,
        rol: fila.rol,
        ...(fila.rol === 'user' ? { revisionCajero: fila.revision_cajero } : {}),
        puedeRegistrarRespaldoFiscal: fila.puede_registrar_respaldo_fiscal
    };
}

/**
 * Variante PostgreSQL. El tenantId y el pool deben provenir del contexto
 * autenticado del servidor; no deben construirse desde el body del request.
 */
async function verificarUsuarioEnTenant(pool, tenantId, nombreUsuario, pin, ip = 'local') {
    return verificarUsuarioPostgres(
        (sql, params) => consultarConPoolTenant(pool, tenantId, sql, params),
        exigirTenantId(tenantId), nombreUsuario, pin, ip
    );
}

async function verificarUsuarioPostgres(consultar, tenant, nombreUsuario, pin, ip) {
    const usuario = String(nombreUsuario || '').trim();
    const claveCuentaIntento = `cuenta:${tenant}:usuario:${usuario.toLowerCase()}`;
    const usaProxy = String(process.env.TRUST_PROXY || '').trim().toLowerCase() === 'true';
    const claveRL = usaProxy ? `ip:${String(ip || 'local').trim().toLowerCase()}` : null;
    if (claveRL) await verificarBloqueoPersistente(
        consultar, claveRL, LIMITE_LOGIN_IP, `Acceso bloqueado temporalmente por ${MAX_INTENTOS_LOGIN} intentos fallidos.`
    );

    const candidato = await consultar(`
        SELECT id, tenant_id, nombre AS nombre_visible, nombre_usuario, rol,
               pin_o_password, puede_registrar_respaldo_fiscal, ${REVISION_CAJERO_SQL}
        FROM usuarios
        WHERE tenant_id = $1
          AND LOWER(nombre_usuario) = LOWER($2)
          AND activo = 1
        LIMIT 1
    `, [tenant, usuario]).then((resultado) => resultado.rows[0]);
    const claveCuenta = claveCuentaIntento;
    await verificarBloqueoPersistente(
        consultar, claveCuenta, LIMITE_LOGIN_CUENTA, 'Acceso bloqueado temporalmente por exceso de intentos fallidos.'
    );

    if (!candidato || !(await compararPassword(pin, candidato.pin_o_password))) {
        await registrarFalloPersistente(consultar, claveCuenta, LIMITE_LOGIN_CUENTA);
        if (claveRL) await registrarFalloPersistente(consultar, claveRL, LIMITE_LOGIN_IP);
        return undefined;
    }

    await limpiarIntentosPersistentes(consultar, claveCuenta, claveRL);
    return usuarioDeSesion(candidato);
}

async function crearUsuarioEnTenant(pool, tenantId, nombreVisible, nombreUsuario, pin, rol, operacionId) {
    const tenant = exigirTenantId(tenantId);
    const crear = () => insertarUsuarioPostgres(nombreVisible, nombreUsuario, pin, rol, operacionId);
    // Mantener el cliente transaccional de la sesión, incluso si llega otro pool.
    if (obtenerContextoTenantActual()) return crear();
    return ejecutarConContextoTenant({ tenantId: tenant, tenant: { tenant_id: tenant }, pool: exigirPoolTenant(pool) }, crear);
}

async function insertarUsuarioPostgres(nombreVisible, nombreUsuario, pin, rol, operacionId, adminId = null) {
    const tenant = obtenerTenantId();
    const visible = String(nombreVisible || '').trim();
    const usuario = String(nombreUsuario || '').trim();
    if (!visible || !usuario) throw new Error('El nombre visible y el usuario son obligatorios.');
    const pinValido = validarPoliticaPin(pin, rol);
    const operacion = identificarOperacion(operacionId);
    const hashPin = await bcrypt.hash(pinValido, BCRYPT_ROUNDS);

    async function insertar() {
        const creado = await getQuery(`
            INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            SELECT $1, $2, LOWER($3), $4, $5
            WHERE NOT EXISTS (
                SELECT 1 FROM usuarios WHERE tenant_id = $1 AND LOWER(nombre_usuario) = LOWER($3)
            )
            ON CONFLICT DO NOTHING
            RETURNING id
        `, [tenant, visible, usuario, hashPin, rol]);
        if (!creado) throw Object.assign(new Error(`Ya existe el usuario "${usuario}" en este negocio.`), { status: 409 });
        // Arranque vacío del ensayo. El primer titular inaugura la sede principal.
        if (rol === 'propietario' && await instalada(exigirContextoTenant().client)) {
            await runQuery(`INSERT INTO sucursal_accesos (tenant_id, sede_id, usuario_id)
                SELECT tenant_id, id, $2 FROM sucursales WHERE tenant_id = $1 AND principal
                    AND NOT EXISTS (SELECT FROM sucursal_accesos)`, [tenant, creado.id]);
        }
        if (adminId !== null) await registrarCambioUsuario(adminId, creado.id, 'alta_usuario');
        return creado.id;
    }

    return conBloqueoCupos(async () => {
        if (adminId !== null) await exigirPermisoAlta(adminId, rol);
        if (rol === 'developer') return insertar();
        const anterior = await operacionPrevia(operacion, 'alta', adminId);
        if (anterior) {
            const mismo = await getQuery(`
                SELECT id, pin_o_password FROM usuarios
                WHERE tenant_id = $1 AND id = $2 AND nombre = $3 AND nombre_usuario = LOWER($4) AND rol = $5
            `, [tenant, anterior.usuario_id, visible, usuario, rol]);
            if (!mismo || !await compararPassword(pinValido, mismo.pin_o_password)) throw conflicto();
            return mismo.id;
        }
        return concederPlaza({ operacionId: operacion, tipo: 'alta', actorId: adminId }, insertar);
    });
}

async function obtenerUsuarioPorIdEnTenant(pool, tenantId, usuarioId) {
    const tenant = exigirTenantId(tenantId);
    const resultado = await consultarConPoolTenant(pool, tenant, `
        SELECT id, tenant_id, nombre AS nombre_visible, nombre_usuario, rol,
               puede_registrar_respaldo_fiscal, ${REVISION_CAJERO_SQL}
        FROM usuarios
        WHERE tenant_id = $1 AND id = $2 AND activo = 1
        LIMIT 1
    `, [tenant, usuarioId]);
    return resultado.rows.length ? usuarioDeSesion(resultado.rows[0]) : null;
}

function obtenerClaveRateLimitLogin(identificadorUsuario, ip = 'local') {
    const idNorm = String(identificadorUsuario || 'desconocido').trim().toLowerCase();
    const ipNorm = String(ip || 'local').trim().toLowerCase();
    return `${idNorm}|${ipNorm}`;
}

function formatearMinutosYSegundos(segundosTotales) {
    const mins = Math.floor(segundosTotales / 60);
    const segs = segundosTotales % 60;
    return `${mins}:${segs < 10 ? '0' : ''}${segs}`;
}

async function verificarBloqueoPersistente(consultar, clave, { maxIntentos, bloqueoMs, ventanaMs = bloqueoMs }, mensaje) {
    const r = (await consultar('SELECT contador, primer_intento, bloqueado_hasta FROM login_intentos WHERE clave = $1', [clave])).rows[0];
    if (!r) return;
    const ahora = Date.now();
    const bloqueadoHasta = r.bloqueado_hasta ? new Date(r.bloqueado_hasta).getTime() : 0;
    const primer = new Date(r.primer_intento).getTime();
    if (bloqueadoHasta > ahora || (!bloqueadoHasta && ahora - primer <= ventanaMs && Number(r.contador) >= maxIntentos)) {
        const segundos = Math.ceil(((bloqueadoHasta || ahora + bloqueoMs) - ahora) / 1000);
        const error = new Error(`${mensaje} Intenta nuevamente en ${formatearMinutosYSegundos(segundos)} (min:seg).`);
        error.status = 429;
        throw error;
    }
    if ((bloqueadoHasta && bloqueadoHasta <= ahora) || ahora - primer > ventanaMs) {
        await consultar('DELETE FROM login_intentos WHERE clave = $1', [clave]);
    }
}

async function registrarFalloPersistente(consultar, clave, { maxIntentos, bloqueoMs, ventanaMs = bloqueoMs }) {
    await consultar(`
        INSERT INTO login_intentos (clave, contador, primer_intento, bloqueado_hasta)
        VALUES ($1, 1, CURRENT_TIMESTAMP, NULL)
        ON CONFLICT (clave) DO UPDATE SET
            contador = CASE WHEN login_intentos.primer_intento < CURRENT_TIMESTAMP - ($2 * INTERVAL '1 millisecond') THEN 1 ELSE login_intentos.contador + 1 END,
            primer_intento = CASE WHEN login_intentos.primer_intento < CURRENT_TIMESTAMP - ($2 * INTERVAL '1 millisecond') THEN CURRENT_TIMESTAMP ELSE login_intentos.primer_intento END,
            bloqueado_hasta = CASE WHEN login_intentos.contador + 1 >= $3 THEN CURRENT_TIMESTAMP + ($4 * INTERVAL '1 millisecond') ELSE login_intentos.bloqueado_hasta END
    `, [clave, ventanaMs, maxIntentos, bloqueoMs]);
}

async function limpiarIntentosPersistentes(consultar, ...claves) {
    for (const clave of claves.filter(Boolean)) await consultar('DELETE FROM login_intentos WHERE clave = $1', [clave]);
}

function obtenerClaveCuenta(candidato, identificadorIntentado) {
    if (candidato && candidato.id) {
        return candidato.tenant_id
            ? `cuenta:${candidato.tenant_id}:${candidato.id}`
            : `cuenta:${candidato.id}`;
    }
    return `intento:${String(identificadorIntentado || 'desconocido').trim().toLowerCase()}`;
}

async function compararPassword(pinPlano, passwordGuardado) {
    const pinStr = String(pinPlano ?? '');
    if (!pinStr || !passwordGuardado) return false;

    if (!esHashBcrypt(passwordGuardado)) return false;
    return await bcrypt.compare(pinStr, passwordGuardado);
}

async function verificarLimitePublicoIp(ip, limite = 60) {
    const clave = `publico:ip:${String(ip || 'local').trim().toLowerCase()}`;
    const r = await getQuery('SELECT contador, bloqueado_hasta FROM login_intentos WHERE clave = $1', [clave]);
    const ahora = Date.now();
    if (r?.bloqueado_hasta && new Date(r.bloqueado_hasta).getTime() > ahora) {
        const error = new Error('Demasiadas consultas públicas. Intenta nuevamente más tarde.');
        error.status = 429;
        throw error;
    }
    await runQuery(`
        INSERT INTO login_intentos (clave, contador, primer_intento, bloqueado_hasta)
        VALUES ($1, 1, CURRENT_TIMESTAMP, NULL)
        ON CONFLICT (clave) DO UPDATE SET
            contador = CASE WHEN login_intentos.primer_intento < CURRENT_TIMESTAMP - INTERVAL '1 minute' THEN 1 ELSE login_intentos.contador + 1 END,
            primer_intento = CASE WHEN login_intentos.primer_intento < CURRENT_TIMESTAMP - INTERVAL '1 minute' THEN CURRENT_TIMESTAMP ELSE login_intentos.primer_intento END,
            bloqueado_hasta = CASE WHEN login_intentos.contador + 1 >= $2 THEN CURRENT_TIMESTAMP + INTERVAL '1 minute' ELSE login_intentos.bloqueado_hasta END
    `, [clave, limite]);
}

const NIVEL_ROL = {
    user: 1,
    admin: 2,
    propietario: 3,
    developer: 4
};

function esRolAdministrativo(rol) {
    return rol === 'admin' || rol === 'propietario' || rol === 'developer';
}

async function consultarEnTenantActual(sql, params) {
    if (/^\s*SELECT/i.test(sql)) {
        const rows = await allQuery(sql, params);
        return { rows, rowCount: rows.length };
    }
    const resultado = await runQuery(sql, params);
    return { rows: [], rowCount: resultado.changes };
}

async function verificarUsuario(nombre, pin, ip = 'local') {
    return verificarUsuarioPostgres(consultarEnTenantActual, obtenerTenantId(), nombre, pin, ip);
}

async function autenticarUsuarioPorId(usuarioId, pin, nombreUsuario = null, ip = 'local') {
    const tenant = obtenerTenantId();
    if (String(nombreUsuario || '').trim()) {
        const usuario = await verificarUsuario(nombreUsuario, pin, ip);
        if (!usuario) throw new Error('Credenciales incorrectas o usuario inactivo.');
        return usuario;
    }

    const candidato = await getQuery(
        `SELECT id, nombre_usuario
         FROM usuarios WHERE id = $1 AND activo = 1 AND tenant_id = $2`,
        [usuarioId, tenant]
    );
    if (!candidato) throw new Error('Credenciales incorrectas o usuario inactivo.');
    const usuario = await verificarUsuario(candidato.nombre_usuario, pin, ip);
    if (!usuario || Number(usuario.id) !== Number(usuarioId)) throw new Error('Credenciales incorrectas o usuario inactivo.');
    return usuario;
}

async function obtenerUsuarioPorId(id) {
    const tenant = obtenerTenantId();
    const sede = await sedeActual();
    if (sede?.multisede && sede.usuarioId !== Number(id)) throw denegar();
    return await getQuery(
        `SELECT id, nombre, rol, COALESCE(puede_registrar_respaldo_fiscal, 1) as puede_registrar_respaldo_fiscal
         FROM usuarios WHERE id = $1 AND activo = 1 AND tenant_id = $2`,
        [id, tenant]
    );
}

async function obtenerUsuarios() {
    const tenant = obtenerTenantId();
    const sede = await sedeActual();
    if (sede?.multisede) throw denegar();
    // El rol 'developer' es estrictamente invisible para todos los roles en listados y selectores
    return await allQuery(
        `SELECT id, nombre, rol, COALESCE(puede_registrar_respaldo_fiscal, 1) as puede_registrar_respaldo_fiscal
         FROM usuarios WHERE activo = 1 AND rol != 'developer' AND tenant_id = $1
         ORDER BY CASE rol WHEN 'propietario' THEN 1 WHEN 'admin' THEN 2 ELSE 3 END, id ASC`,
        [tenant]
    );
}

async function actualizarPermisoFiscalUsuario(adminId, usuarioObjetivoId, habilitado) {
    if ((await sedeActual(adminId))?.multisede) throw denegar();
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede modificar permisos de registro fiscal.');
    }
    const idNum = Number(usuarioObjetivoId);
    if (!Number.isFinite(idNum) || idNum <= 0) {
        throw new Error('ID de usuario inválido.');
    }
    await actualizarUsuario('puede_registrar_respaldo_fiscal', habilitado ? 1 : 0, idNum,
        ejecutor.id, habilitado ? 'permiso_fiscal_habilitado' : 'permiso_fiscal_deshabilitado');
    return true;
}

// Lista pública mínima para el selector de login de /caja: solo cajeros activos, sin rol.
async function obtenerCajerosParaLogin() {
    if (await instalada(exigirContextoTenant().client || await obtenerPoolOperativo())) {
        // El selector público carece de una terminal verificada. En multisede
        // no debe enumerar usuarios ni siquiera si se envía una sede.
        return allQuery(`SELECT u.id, u.nombre, u.nombre_usuario AS "nombreUsuario"
            FROM usuarios u JOIN sucursal_accesos a ON a.tenant_id = u.tenant_id AND a.usuario_id = u.id
            JOIN sucursales s ON s.tenant_id = a.tenant_id AND s.id = a.sede_id
            WHERE u.tenant_id = $1 AND u.activo = 1 AND u.rol = 'user' AND a.activo AND s.activa
              AND NOT EXISTS (SELECT FROM sucursales otra WHERE otra.id <> s.id)
              AND to_regclass('sucursal_operacion') IS NULL
            ORDER BY lower(u.nombre), u.id`, [obtenerTenantId()]);
    }
    return allQuery(
        `SELECT id, nombre, nombre_usuario AS "nombreUsuario"
         FROM usuarios WHERE activo = 1 AND rol = 'user' AND tenant_id = $1
         ORDER BY LOWER(nombre) ASC, id ASC`,
        [obtenerTenantId()]
    );
}

const LONGITUD_MINIMA_PIN_POR_ROL = {
    user: 4,
    admin: 8,
    propietario: 8,
    developer: 8
};

const ROLES_VALIDOS_CREDENCIALES = ['user', 'admin', 'propietario', 'developer'];

function validarPoliticaPin(pin, rol) {
    const pinStr = String(pin ?? '').trim();
    if (!ROLES_VALIDOS_CREDENCIALES.includes(rol)) {
        throw new Error('Rol inválido para crear credenciales.');
    }
    const minimo = LONGITUD_MINIMA_PIN_POR_ROL[rol] || 8;
    if (pinStr.length < minimo) {
        const etiqueta = rol === 'user'
            ? 'el PIN de un Cajero'
            : `la contraseña de un perfil ${rol === 'propietario' ? 'Propietario(a)' : rol === 'developer' ? 'Desarrollador' : 'Administrador'}`;
        throw new Error(`Contraseña / PIN demasiado corto: ${etiqueta} debe tener al menos ${minimo} caracteres.`);
    }
    if (rol === 'user' && !/^\d+$/.test(pinStr)) {
        throw new Error('El PIN de un Cajero debe contener únicamente dígitos.');
    }
    if (rol !== 'user' && (/^\d+$/.test(pinStr) || !/[A-Za-z]/.test(pinStr) || !/[0-9]/.test(pinStr))) {
        throw new Error('La contraseña administrativa debe tener al menos una letra y un número.');
    }
    return pinStr;
}

async function crearUsuario(nombre, pin, rol, operacionId) {
    return insertarUsuarioPostgres(nombre, nombre, pin, rol, operacionId);
}

async function exigirPermisoAlta(adminId, rolNormalizado) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    const denegado = mensaje => Object.assign(new Error(mensaje), { status: 403 });
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw denegado('Permiso denegado: solo un Administrador, Propietario(a) o Developer puede registrar usuarios.');
    }
    if (!['propietario', 'admin', 'user'].includes(rolNormalizado)) {
        throw Object.assign(new Error("Rol inválido. Debe ser 'user', 'admin' o 'propietario'."), { status: 400 });
    }
    if (NIVEL_ROL[ejecutor.rol] <= NIVEL_ROL[rolNormalizado]) {
        if (rolNormalizado === 'propietario') {
            throw denegado('Permiso denegado: solo el rol Developer puede crear cuentas de Propietario(a).');
        }
        if (ejecutor.rol === 'admin') {
            throw denegado("Permiso denegado: un Administrador solo puede crear usuarios de rango inferior (Cajeros). Solo el o la Propietario(a) o Developer puede crear otros Administradores.");
        }
        throw denegado(`Permiso denegado: tu rol (${ejecutor.rol}) solo puede crear usuarios de rango estrictamente inferior.`);
    }
}

async function crearUsuarioConPermiso(adminId, nuevoNombre, pin, nuevoRol, operacionId) {
    const rol = nuevoRol === 'superadmin' ? 'propietario' : nuevoRol;
    await exigirPermisoAlta(adminId, rol);
    return insertarUsuarioPostgres(nuevoNombre, nuevoNombre, pin, rol, operacionId, adminId);
}

async function reactivarUsuarioConPermiso(adminId, usuarioId, operacionId) {
    const tenant = obtenerTenantId();
    const id = Number(usuarioId);
    if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error('Usuario inválido.'), { status: 400 });
    const operacion = identificarOperacion(operacionId);
    return conBloqueoCupos(async () => {
        const objetivo = await getQuery(`
            SELECT id, activo, rol FROM usuarios
            WHERE tenant_id = $1 AND id = $2 AND rol <> 'developer' FOR NO KEY UPDATE
        `, [tenant, id]);
        if (!objetivo) throw Object.assign(new Error('Usuario no encontrado.'), { status: 404 });
        await exigirPermisoAlta(adminId, objetivo.rol);
        const anterior = await operacionPrevia(operacion, 'reactivacion', adminId);
        if (anterior) {
            if (anterior.usuario_id !== objetivo.id) throw conflicto();
            return objetivo.id;
        }
        if (objetivo.activo === 1) {
            if (operacion) throw Object.assign(new Error('El usuario ya está activo.'), { status: 409 });
            return objetivo.id;
        }
        return concederPlaza({ operacionId: operacion, tipo: 'reactivacion', actorId: adminId }, async () => {
            const cambio = await runQuery('UPDATE usuarios SET activo = 1 WHERE tenant_id = $1 AND id = $2 AND activo = 0',
                [tenant, id]);
            if (cambio.changes !== 1) throw conflicto();
            // Invalida también sesiones anteriores a la migración.
            await runQuery(`
                UPDATE sesiones_admin SET revocada_en = clock_timestamp()
                WHERE tenant_id = $1 AND usuario_id = $2 AND revocada_en IS NULL
            `, [tenant, id]);
            await registrarCambioUsuario(adminId, id, 'reactivacion_usuario');
            return objetivo.id;
        });
    });
}

async function borrarUsuarioConPermiso(adminId, usuarioABorrarId) {
    return conBloqueoCupos(() => darDeBaja(adminId, usuarioABorrarId));
}

async function darDeBaja(adminId, usuarioABorrarId) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador o Propietario(a) puede eliminar usuarios.');
    }
    if (Number(adminId) === Number(usuarioABorrarId)) {
        throw new Error('Operación no permitida: no puedes eliminar tu propio usuario.');
    }
    const objetivo = await obtenerUsuarioPorId(usuarioABorrarId);
    if (!objetivo) {
        throw new Error('El usuario que intentas dar de baja no existe o ya está inactivo.');
    }
    if (NIVEL_ROL[ejecutor.rol] <= NIVEL_ROL[objetivo.rol]) {
        throw new Error(`Jerarquía insuficiente: como ${ejecutor.rol} no puedes borrar a un usuario de tu mismo rango (${objetivo.rol}) o superior.`);
    }
    await actualizarUsuario('activo', 0, objetivo.id, ejecutor.id, 'baja_usuario');
    return true;
}

// Solo se invoca dentro de la transacción que hizo el cambio. No guardar
// instantáneas de usuarios, ni siquiera al cambiar una credencial.
async function registrarCambioUsuario(actorId, id, evento) {
    await runQuery(
        `INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id)
         VALUES ('usuarios', $1, $2, $3)`, [id, evento, actorId]
    );
}

async function actualizarUsuario(campo, valor, id, actorId, evento, hashAnterior = null) {
    const tenant = obtenerTenantId();
    return enTransaccion(async () => {
        const actual = await getQuery(
            `SELECT ${campo} AS valor FROM usuarios
             WHERE id = $1 AND tenant_id = $2 AND activo = 1 FOR NO KEY UPDATE`, [id, tenant]
        );
        // El permiso fiscal conserva su respuesta neutra para un ID ajeno.
        if (!actual && campo === 'puede_registrar_respaldo_fiscal') return;
        if (!actual) throw new Error('El usuario no existe o ya está inactivo.');
        if (campo === 'pin_o_password' && actual.valor !== hashAnterior) {
            throw new Error('La credencial cambió durante la operación. Vuelve a intentarlo.');
        }
        if (actual.valor === valor) return;
        await runQuery(`UPDATE usuarios SET ${campo} = $1 WHERE id = $2 AND tenant_id = $3`, [valor, id, tenant]);
        await registrarCambioUsuario(actorId, id, evento);
    });
}

async function cambiarPasswordConPermiso(ejecutorId, usuarioObjetivoId, nuevoPin, pinActual = null) {
    if (!nuevoPin || String(nuevoPin).trim() === '') {
        throw new Error('La nueva contraseña / PIN no puede estar vacía.');
    }

    const tenant = obtenerTenantId();
    const ejecutor = await getQuery(
        `SELECT id, nombre, rol, pin_o_password FROM usuarios
         WHERE id = $1 AND activo = 1 AND tenant_id = $2`,
        [ejecutorId, tenant]
    );
    if (!ejecutor) {
        throw new Error('Usuario ejecutor no válido.');
    }

    const propia = Number(ejecutorId) === Number(usuarioObjetivoId);
    const objetivo = propia ? ejecutor : await getQuery(
        `SELECT id, rol, pin_o_password FROM usuarios
         WHERE id = $1 AND activo = 1 AND tenant_id = $2`, [usuarioObjetivoId, tenant]
    );
    if (!objetivo) {
        throw new Error('Usuario objetivo no encontrado.');
    }

    const nuevoPinValido = validarPoliticaPin(nuevoPin, objetivo.rol);

    // Caso 1: El usuario cambia su propia contraseña/PIN (pinActual es OBLIGATORIO)
    if (propia) {
        if (pinActual === null || pinActual === undefined || String(pinActual).trim() === '') {
            throw new Error('Debes ingresar tu contraseña / PIN actual para cambiar tu propia clave.');
        }
        const coincide = await compararPassword(String(pinActual), ejecutor.pin_o_password);
        if (!coincide) {
            throw new Error('Tu contraseña / PIN actual es incorrecto.');
        }
    } else if (!esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: un cajero no puede cambiar la contraseña de otros usuarios.');
    } else if (NIVEL_ROL[ejecutor.rol] <= NIVEL_ROL[objetivo.rol]) {
        throw new Error(`Jerarquía insuficiente: un ${ejecutor.rol} no puede cambiar la contraseña de otro ${objetivo.rol} ni de un superior.`);
    }

    // Comparar fuera del bloqueo. Repetir la misma clave no genera otro
    // hash con sal distinta ni invalida de nuevo el PIN de aprobación.
    const anterior = objetivo.pin_o_password;
    const nuevoHash = await compararPassword(nuevoPinValido, anterior)
        ? anterior : await bcrypt.hash(nuevoPinValido, BCRYPT_ROUNDS);
    await actualizarUsuario('pin_o_password', nuevoHash, objetivo.id, ejecutor.id, 'cambio_credencial', anterior);
    return true;
}

module.exports = {
    BCRYPT_ROUNDS,
    NIVEL_ROL,
    LONGITUD_MINIMA_PIN_POR_ROL,
    esRolAdministrativo,
    validarPoliticaPin,
    verificarUsuario,
    autenticarUsuarioPorId,
    obtenerUsuarioPorId,
    obtenerUsuarios,
    actualizarPermisoFiscalUsuario,
    obtenerCajerosParaLogin,
    crearUsuario,
    crearUsuarioConPermiso,
    reactivarUsuarioConPermiso,
    borrarUsuarioConPermiso,
    cambiarPasswordConPermiso,
    verificarPruebaDispositivo,
    obtenerEstadoDispositivoParaSesion,
    verificarUsuarioEnTenant,
    verificarLimitePublicoIp,
    consultarEnTenantActual,
    verificarBloqueoPersistente,
    registrarFalloPersistente,
    limpiarIntentosPersistentes,
    crearUsuarioEnTenant,
    obtenerUsuarioPorIdEnTenant
};
