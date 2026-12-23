const { SignJWT, jwtVerify } = require('jose');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { obtenerUsuarioPorIdEnTenant, obtenerEstadoDispositivoParaSesion } = require('../repositories/auth.repo');
const { resolverAcceso, denegar } = require('../repositories/sucursales.repo');
const { conBloqueoCupos } = require('../repositories/cupos.repo');
const { obtenerPoolTenant, obtenerTenantPorId, conexionTenant, identificarBase } = require('../tenancy/tenant-registry');
const { ErrorEntrada, exigirEntradaNegocio } = require('../tenancy/host-plataforma');
const {
    ejecutarConContextoTenant,
    obtenerContextoTenantDesdeRequest,
    obtenerContextoTenantActual,
    tenantDelPayload
} = require('../tenancy/tenant-context');
const { esProduccion, exigirSecretoSesionProduccion } = require('./secretos');

const NOMBRE_COOKIE_SESION = 'pos_session';
const COOKIE_INCORPORACION = 'admicash_incorporacion';
const ALCANCE_INCORPORACION = 'incorporacion';
const UUID_TENANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ROLES_ADMINISTRATIVOS_O_TECNICOS = ['developer', 'propietario', 'admin'];

const TTL_POR_ROL = {
    developer: 15 * 60,    // 15 minutos (rol técnico de diagnóstico puntual)
    propietario: 30 * 60,  // 30 minutos
    admin: 30 * 60,        // 30 minutos
    user: 8 * 60 * 60      // 8 horas (turno normal de cajero)
};

const DURACION_SESION_SEGUNDOS = TTL_POR_ROL.user;

// Validación perezosa: se ejecuta en el primer uso real (crear/verificar token), nunca al importar
// el módulo, para no romper `next build` (que también corre con NODE_ENV=production).
function obtenerSecretoSesion() {
    if (globalThis.__POS_SECRETO_CACHE__) return globalThis.__POS_SECRETO_CACHE__;

    // Producción: el secreto debe venir del entorno y ser apto. Nunca se genera ni se escribe .env.local.
    if (esProduccion()) {
        globalThis.__POS_SECRETO_CACHE__ = new TextEncoder().encode(exigirSecretoSesionProduccion());
        return globalThis.__POS_SECRETO_CACHE__;
    }

    if (process.env.SESSION_SECRET && String(process.env.SESSION_SECRET).trim().length >= 32) {
        globalThis.__POS_SECRETO_CACHE__ = new TextEncoder().encode(String(process.env.SESSION_SECRET).trim());
        return globalThis.__POS_SECRETO_CACHE__;
    }

    const envLocalPath = path.resolve(process.cwd(), '.env.local');
    try {
        if (fs.existsSync(envLocalPath)) {
            const contenido = fs.readFileSync(envLocalPath, 'utf8');
            for (const linea of contenido.split(/\r?\n/)) {
                const limpia = linea.trim();
                if (!limpia || limpia.startsWith('#')) continue;
                const match = limpia.match(/^SESSION_SECRET\s*=\s*(.+)$/);
                if (match) {
                    const valor = match[1].trim().replace(/^['"]|['"]$/g, '');
                    if (valor.length >= 32) {
                        process.env.SESSION_SECRET = valor;
                        globalThis.__POS_SECRETO_CACHE__ = new TextEncoder().encode(valor);
                        return globalThis.__POS_SECRETO_CACHE__;
                    }
                }
            }
        }

        // Si no existe SESSION_SECRET, generar uno aleatorio seguro y persistirlo en .env.local (ignorado en git)
        const nuevoSecreto = crypto.randomBytes(32).toString('hex');
        const prefijo = fs.existsSync(envLocalPath) && !fs.readFileSync(envLocalPath, 'utf8').endsWith('\n') ? '\n' : '';
        fs.appendFileSync(envLocalPath, `${prefijo}SESSION_SECRET=${nuevoSecreto}\n`, 'utf8');
        process.env.SESSION_SECRET = nuevoSecreto;
        globalThis.__POS_SECRETO_CACHE__ = new TextEncoder().encode(nuevoSecreto);
        return globalThis.__POS_SECRETO_CACHE__;
    } catch (err) {
        // Respaldo en memoria si el sistema de archivos fuera de solo lectura
        const secretoMemoria = crypto.randomBytes(32).toString('hex');
        globalThis.__POS_SECRETO_CACHE__ = new TextEncoder().encode(secretoMemoria);
        return globalThis.__POS_SECRETO_CACHE__;
    }
}

function revisionValida(revision) {
    return Number.isSafeInteger(revision) && revision >= 0;
}

// El dump lógico conserva las filas, pero no la identidad física de la base
// ni de usuarios. La generación central cambia incluso al volver al origen.
function vinculoSesion(base, tenant) {
    if (!base?.usuarios_oid || !base.oid || !base.datname) {
        throw new ErrorEntrada(503, 'Servicio no disponible.');
    }
    return crypto.createHash('sha256').update(JSON.stringify([
        base.datname, base.oid, base.usuarios_oid, tenant?.generacion_acceso
    ])).digest('hex');
}

async function crearTokenSesion(usuario, incorporacion = null) {
    const secreto = obtenerSecretoSesion();
    const rol = String(usuario.rol || 'user');
    const esAdminODev = ROLES_ADMINISTRATIVOS_O_TECNICOS.includes(rol);
    const ttlSegundos = TTL_POR_ROL[rol] || TTL_POR_ROL.user;
    const tenantId = tenantDelPayload(usuario);
    if (!UUID_TENANT.test(tenantId)) {
        throw new Error('No se puede crear una sesión sin un tenant válido.');
    }

    // Lista explícita de claims: nunca se serializan PIN, contraseña, hash ni el objeto usuario completo.
    const payload = {
        id: Number(usuario.id),
        nombre: String(usuario.nombre),
        rol,
        tenantId
    };
    if (incorporacion) {
        if (rol !== 'propietario' || incorporacion.tenantId !== tenantId || !incorporacion.pool) {
            throw new Error('Contexto de incorporación no válido.');
        }
        payload.alcance = ALCANCE_INCORPORACION;
    }

    if (rol === 'user') {
        const deviceId = Number(usuario.deviceId ?? usuario.device_id);
        if (!Number.isSafeInteger(deviceId) || deviceId <= 0) {
            throw new Error('No se puede crear una sesión de cajero sin dispositivo válido.');
        }
        payload.deviceId = deviceId;
    }

    const contextoActual = obtenerContextoTenantActual();
    if (contextoActual && contextoActual.tenantId !== tenantId) throw denegar();
    const tenant = incorporacion ? null : await obtenerTenantPorId(tenantId);
    if (!incorporacion && !tenant) throw new Error('No se puede crear una sesión sin acceso al tenant.');
    const { pool, base } = incorporacion
        ? { pool: incorporacion.pool, base: await identificarBase(incorporacion.pool) }
        : await conexionTenant(tenant, contextoActual?.client ?? contextoActual?.pool);
    payload.vinculo = vinculoSesion(base, tenant);
    if (rol === 'user') {
        const activo = await obtenerUsuarioPorIdEnTenant(pool, tenantId, payload.id);
        // Una baja entre la verificación de credenciales y la prueba de la
        // terminal tampoco debe conceder la revisión de un ingreso posterior.
        if (activo?.rol !== 'user' || !revisionValida(activo.revisionCajero) ||
            (usuario.revisionCajero !== undefined && usuario.revisionCajero !== activo.revisionCajero)) {
            throw new ErrorEntrada(401, 'Vuelve a iniciar sesión en caja.');
        }
        payload.revisionCajero = activo.revisionCajero;
    }
    if (!incorporacion) {
        const sede = await resolverAcceso(pool, { ...payload, sedeId: usuario.sedeId }, { emision: true });
        if (sede) {
            payload.sedeId = sede.id;
            payload.vigenciaSede = sede.vigencia;
        }
    }
    if (usuario.sedeId != null && !payload.sedeId) throw denegar();

    // Las sesiones administrativas se registran en PostgreSQL para ser válidas detrás del balanceador.
    if (esAdminODev) {
        payload.sid = crypto.randomUUID();
        const expiraEn = new Date(Date.now() + ttlSegundos * 1000).toISOString();
        await pool.query(`
            INSERT INTO sesiones_admin (tenant_id, sesion_id, usuario_id, expira_en)
            VALUES ($1, $2, $3, $4)
        `, [tenantId, payload.sid, payload.id, expiraEn]);
    }

    return await new SignJWT(payload)
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(String(usuario.id))
        .setIssuedAt()
        .setExpirationTime(`${ttlSegundos}s`)
        .sign(secreto);
}

async function verificarFirmaSesion(token) {
    if (!token || typeof token !== 'string') return null;
    // Fuera del try: un error de configuración del secreto debe propagarse, no confundirse con un token inválido
    const secreto = obtenerSecretoSesion();
    try {
        const { payload } = await jwtVerify(token, secreto, {
            algorithms: ['HS256']
        });
        if (!payload || !payload.id || !payload.tenantId || !UUID_TENANT.test(String(payload.tenantId))) return null;

        if (typeof payload.vinculo !== 'string' || !/^[a-f0-9]{64}$/.test(payload.vinculo)) return null;
        if (payload.rol === 'user') {
            if (!revisionValida(payload.revisionCajero) ||
                !Number.isSafeInteger(Number(payload.deviceId)) || Number(payload.deviceId) <= 0) return null;
        } else if (!ROLES_ADMINISTRATIVOS_O_TECNICOS.includes(payload.rol) || !payload.sid) {
            return null;
        }

        return payload;
    } catch {
        return null;
    }
}

// Verificación autónoma para procesos internos. Las entradas HTTP contrastan
// primero la firma con el tenant resuelto desde Host en usuarioEnContexto.
async function verificarTokenSesion(token) {
    const payload = await verificarFirmaSesion(token);
    if (!payload || payload.alcance) return null;
    const contexto = obtenerContextoTenantActual();
    if (contexto && contexto.tenantId !== payload.tenantId) return null;
    try {
        const tenant = await obtenerTenantPorId(payload.tenantId);
        if (!tenant) return null;
        const { pool, base } = await conexionTenant(tenant, contexto?.client ?? contexto?.pool);
        if (!await usuarioVigente(payload, pool, vinculoSesion(base, tenant), () => null)) return null;
        const sede = await resolverAcceso(pool, payload);
        return sede?.multisede ? null : payload;
    } catch {
        return null;
    }
}

async function exigirSesionAdministrativaEnPool(payload, pool, bloquear = false) {
    const { rows } = await pool.query(`
        SELECT 1 FROM sesiones_admin
        WHERE tenant_id = $1 AND sesion_id = $2 AND usuario_id = $3
          AND revocada_en IS NULL AND expira_en > clock_timestamp()
        ${bloquear ? 'FOR SHARE' : ''}
    `, [payload.tenantId, payload.sid, payload.id]);
    if (!rows.length) return false;
    return true;
}

async function guardarSesionIncorporacion(cookies, usuario, contexto, request) {
    const opciones = obtenerOpcionesCookieSesion('propietario', null, request);
    cookies.set(COOKIE_INCORPORACION, await crearTokenSesion(usuario, contexto), {
        ...opciones, name: COOKIE_INCORPORACION, path: '/activar', sameSite: 'strict'
    });
}

async function verificarSesionIncorporacion(cookies, { tenantId, pool }, usuarioId) {
    const token = cookies.get(COOKIE_INCORPORACION)?.value;
    const payload = await verificarFirmaSesion(token);
    return Boolean(payload?.alcance === ALCANCE_INCORPORACION && payload.rol === 'propietario'
        && payload.tenantId === tenantId && String(payload.id) === String(usuarioId)
        && payload.vinculo === vinculoSesion(await identificarBase(pool), null)
        && await exigirSesionAdministrativaEnPool(payload, pool));
}

async function revocarSesionesAdministrativas(tenantId, usuarioId = null) {
    const tenant = await obtenerTenantPorId(String(tenantId));
    const pool = tenant ? await obtenerPoolTenant(tenant) : null;
    if (!pool) throw new Error('Tenant inválido para revocar sesiones administrativas.');
    const params = [tenantId];
    const filtro = usuarioId ? ' AND usuario_id = $2' : '';
    if (usuarioId) params.push(Number(usuarioId));
    await pool.query(`UPDATE sesiones_admin SET revocada_en = CURRENT_TIMESTAMP WHERE tenant_id = $1${filtro} AND revocada_en IS NULL`, params);
}

/**
 * Determina si un token válido ha superado el 50% de su TTL para renovarlo de forma transparente
 * mientras el operador mantenga actividad en el sistema.
 */
function tokenRequiereRenovacion(payload) {
    if (!payload || !payload.exp || !payload.iat) return false;
    const ahora = Math.floor(Date.now() / 1000);
    const vidaTotal = payload.exp - payload.iat;
    const tiempoRestante = payload.exp - ahora;
    return tiempoRestante < (vidaTotal * 0.5);
}

function extraerTokenDeRequest(request) {
    if (!request) return null;

    if (request.cookies && typeof request.cookies.get === 'function') {
        const cookieObj = request.cookies.get(NOMBRE_COOKIE_SESION);
        if (cookieObj && cookieObj.value) return cookieObj.value;
    }

    const cookieHeader = request.headers && typeof request.headers.get === 'function'
        ? request.headers.get('cookie')
        : null;

    if (!cookieHeader) return null;

    const partes = cookieHeader.split(';');
    for (const parte of partes) {
        const [nombre, ...resto] = parte.trim().split('=');
        if (nombre === NOMBRE_COOKIE_SESION) {
            try {
                return decodeURIComponent(resto.join('='));
            } catch {
                return null;
            }
        }
    }
    return null;
}

function obtenerOpcionesCookieSesion(rol = null, maxAge = null, request = null) {
    const esAdminODev = rol && ROLES_ADMINISTRATIVOS_O_TECNICOS.includes(rol);
    const entrada = request && exigirEntradaNegocio(request);

    const opciones = {
        name: NOMBRE_COOKIE_SESION,
        httpOnly: true,
        sameSite: 'lax',
        secure: entrada ? entrada.perfilHost.protocolo === 'https' : process.env.NODE_ENV === 'production',
        path: '/'
    };

    if (maxAge === 0) {
        opciones.maxAge = 0;
    } else if (!esAdminODev) {
        // Para cajeros (user), persiste durante su turno
        opciones.maxAge = maxAge !== null ? maxAge : TTL_POR_ROL.user;
    }
    // NOTA: Para developer y administradores NO se especifica maxAge.
    // Esto convierte la cookie en una 'Session Cookie' que el navegador destruye
    // automáticamente al cerrar la ventana o navegador.

    return opciones;
}

function adjuntarCookieSesion(response, token, rol = null, request = null) {
    const opciones = obtenerOpcionesCookieSesion(rol, null, request);
    response.cookies.set(opciones.name, token, opciones);
    return response;
}

function limpiarCookieSesion(response, request) {
    if (request?.method !== 'POST') throw new ErrorEntrada(403);
    const opciones = obtenerOpcionesCookieSesion(null, 0, request);
    response.cookies.set(opciones.name, '', opciones);
    return response;
}

async function obtenerUsuarioSesion(request) {
    const contexto = await obtenerContextoTenantDesdeRequest(request);
    return usuarioEnContexto(request, contexto);
}

// Tras verificar la firma y el negocio, aplicar la misma vigencia a consultas,
// acciones y verificaciones internas, también desde otros procesos.
async function usuarioVigente(payload, pool, vinculo, rechazar) {
    if (payload.vinculo !== vinculo) return rechazar('Vuelve a iniciar sesión.');
    const usuario = await obtenerUsuarioPorIdEnTenant(pool, payload.tenantId, Number(payload.id));
    if (!usuario) return rechazar('Usuario no encontrado o inactivo.');
    if (usuario.rol !== payload.rol ||
        (usuario.rol === 'user' && usuario.revisionCajero !== payload.revisionCajero)) {
        return rechazar('Sesión inválida o expirada. Por favor, inicia sesión nuevamente.');
    }
    if (usuario.rol === 'user') {
        if (!await obtenerEstadoDispositivoParaSesion(payload.tenantId, payload.deviceId, pool)) {
            return rechazar('La sesión del cajero fue invalidada porque su dispositivo ya no está activo.');
        }
    } else if (!await exigirSesionAdministrativaEnPool(payload, pool)) {
        return rechazar('La sesión administrativa fue revocada o expiró.');
    }
    return usuario;
}

async function usuarioEnContexto(request, contexto, { accion = false, porSede = false } = {}) {
    // GET de sesión devuelve null. Las acciones conservan los motivos del POS
    // para que una caja abierta pueda distinguir una baja de una revocación.
    function rechazar(mensaje) {
        if (accion) throw new ErrorEntrada(401, mensaje);
        return null;
    }
    const token = extraerTokenDeRequest(request);
    if (!token) return null;
    const payload = await verificarFirmaSesion(token);
    if (!payload || payload.alcance || contexto.tenantId !== payload.tenantId) {
        return rechazar('Sesión inválida o expirada. Por favor, inicia sesión nuevamente.');
    }

    const { pool, base } = await conexionTenant(contexto.tenant);
    const usuarioActivo = await usuarioVigente(payload, pool, vinculoSesion(base, contexto.tenant), rechazar);
    if (!usuarioActivo) return null;

    const sede = await resolverAcceso(pool, payload).catch(error => {
        if (error.status === 403) return false;
        throw error;
    });
    if (sede === false) return rechazar('Acceso a la sede revocado.');
    if ((sede?.multisede && !porSede) || (porSede && !sede)) {
        if (accion) throw denegar();
        return null;
    }
    if (accion) contexto.pool = pool;
    if (sede && accion) contexto.sesionSede = payload;

    return {
        id: usuarioActivo.id,
        nombre: usuarioActivo.nombre,
        rol: usuarioActivo.rol,
        tenantId: contexto.tenantId,
        nombreUsuario: usuarioActivo.nombreUsuario,
        ...(sede ? { sedeId: sede.id } : {}),
        ...(usuarioActivo.rol === 'user' ? { deviceId: Number(payload.deviceId) } : {})
    };
}

async function exigirUsuarioSesion(request, rolesPermitidos = null) {
    const usuario = await obtenerUsuarioSesion(request);
    return exigirRol(usuario, rolesPermitidos);
}

function exigirRol(usuario, rolesPermitidos) {
    if (!usuario) {
        const err = new Error('No autenticado. Debes iniciar sesión para realizar esta operación.');
        err.status = 401;
        throw err;
    }

    if (Array.isArray(rolesPermitidos) && rolesPermitidos.length > 0) {
        if (!rolesPermitidos.includes(usuario.rol)) {
            const err = new Error('Permiso denegado: tu rol no tiene autorización para esta operación.');
            err.status = 403;
            throw err;
        }
    }

    return usuario;
}

// La acción toma Host, Origin y la cookie de la misma petición de Next.
async function ejecutarConSesionAction(rolesPermitidos, fn, { porSede = false } = {}) {
    const { headers } = require('next/headers');
    const request = { method: 'POST', headers: await headers() };
    const contexto = await obtenerContextoTenantDesdeRequest(request);
    const usuario = exigirRol(await usuarioEnContexto(request, contexto, { accion: true, porSede }), rolesPermitidos);
    const payload = contexto.sesionSede;
    if (!payload) return ejecutarConContextoTenant(contexto, () => fn(usuario));
    delete contexto.sesionSede;
    // La revocación, la concesión de plazas y la operación comparten el bloqueo
    // por negocio. Tras la espera se comprueban de nuevo identidad y alcance.
    return ejecutarConContextoTenant(contexto, () => conBloqueoCupos(async () => {
        const tx = obtenerContextoTenantActual();
        const sede = await resolverAcceso(tx.client, payload, { bloquear: true });
        if (!sede || (sede.multisede && !porSede)) throw denegar();
        if (payload.exp <= Date.now() / 1000 ||
            (payload.sid && !await exigirSesionAdministrativaEnPool(payload, tx.client, true))) throw denegar();
        return ejecutarConContextoTenant({ ...tx, sede }, () => fn(usuario));
    }));
}

async function exigirUsuarioSesionAction(rolesPermitidos = null) {
    return ejecutarConSesionAction(rolesPermitidos, (usuario) => usuario);
}

module.exports = {
    NOMBRE_COOKIE_SESION,
    DURACION_SESION_SEGUNDOS,
    TTL_POR_ROL,
    ROLES_ADMINISTRATIVOS_O_TECNICOS,
    crearTokenSesion,
    guardarSesionIncorporacion,
    verificarSesionIncorporacion,
    verificarTokenSesion,
    tokenRequiereRenovacion,
    extraerTokenDeRequest,
    obtenerUsuarioSesion,
    exigirUsuarioSesion,
    exigirUsuarioSesionAction,
    ejecutarConSesionAction,
    adjuntarCookieSesion,
    limpiarCookieSesion,
    revocarSesionesAdministrativas
};
