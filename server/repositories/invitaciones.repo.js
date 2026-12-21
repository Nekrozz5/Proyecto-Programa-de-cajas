const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { request: enviarHttp } = require('node:http');
const { lstat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const bcrypt = require('bcryptjs');
const { obtenerPool, enTransaccionPostgres } = require('../../database/postgres');
const { camposExactos, identificar } = require('../domain/alta');
const { limitesDePlan } = require('../domain/cupos');
const { clasificarHost, exigirEntradaNegocio, ErrorEntrada } = require('../tenancy/host-plataforma');
const { obtenerContextoTenantActual, ejecutarConContextoTenant } = require('../tenancy/tenant-context');
const { aleatorio, esToken } = require('../lib/sesion-plataforma');
const { obtenerIpCliente } = require('../lib/ip-cliente');
const { consultarConSesionPlataforma } = require('./identidad-plataforma.repo');
const { registrarRechazoEntrada } = require('./auditoria-plataforma.repo');
const { getQuery, runQuery } = require('./db');
const { entornoDePrueba, conBloqueoCupos } = require('./cupos.repo');
const { BCRYPT_ROUNDS, validarPoliticaPin, verificarUsuarioEnTenant } = require('./auth.repo');

const BASE_TEMPORAL = /^pos_f3_[a-f0-9]{20}_\d+$/;
const PERMISOS_ALTA = ['planes.leer', 'suscripciones.leer', 'negocios.crear', 'planes.asignar', 'suscripciones.gestionar'];
const ALCANCE = 'primer-propietario';
const bien = data => ({ ok: true, status: 200, data });
const fallo = (status, error) => ({ ok: false, status, error });
const noDisponible = () => fallo(409, 'La invitación ya no está disponible.');
const servicio = () => fallo(503, 'No se pudo verificar la incorporación. Inténtalo nuevamente.');
const control = () => obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });

function correo(valor) {
    if (typeof valor !== 'string' || valor.length > 254) return null;
    const limpio = valor.trim().toLowerCase();
    return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(limpio) ? limpio : null;
}

async function leerAlta(client, { operacionId = null, slug = null }, bloquear) {
    if (!entornoDePrueba()) return null;
    const { rows: [destino] } = await client.query(`
        SELECT current_database() AS base, to_regclass('plataforma_altas') IS NOT NULL AS altas
    `);
    if (!destino.altas || !BASE_TEMPORAL.test(destino.base)) return null;
    const { rows: [fila] } = await client.query(`
        SELECT a.tenant_id, a.operacion_id, a.slug, a.base_fisica, a.nombre, a.usuarios,
            p.revision, p.codigo, p.version
        FROM plataforma_altas a JOIN control_tenants t USING (tenant_id)
        JOIN plataforma_asignaciones p USING (tenant_id, codigo, version, operacion_id)
        JOIN plataforma_planes v USING (codigo, version)
        WHERE ($1::uuid IS NULL OR a.operacion_id = $1) AND ($2::text IS NULL OR a.slug = $2)
          AND a.etapa = 'incorporacion' AND a.error IS NULL AND t.estado = 'suspendido'
          AND t.slug = a.slug AND t.schema_version >= 28
          AND (SELECT array_agg(version ORDER BY version) FROM plataforma_migraciones) = ARRAY[1,2,3]
          AND p.revision = 1 AND v.efectiva_desde <= statement_timestamp()
          AND NOT EXISTS (SELECT FROM plataforma_asignaciones ultima
              WHERE ultima.tenant_id = a.tenant_id AND ultima.revision > p.revision)
        ${bloquear ? 'FOR UPDATE OF a, t' : ''}
    `, [operacionId, slug]);
    if (!fila || !BASE_TEMPORAL.test(fila.base_fisica) || fila.base_fisica === destino.base
        || fila.base_fisica.slice(0, 27) !== destino.base.slice(0, 27)
        || limitesDePlan(fila.codigo).usuarios !== fila.usuarios) return null;
    return { ...fila, baseControl: destino.base };
}

async function conectar(alta) {
    // El procesador 17.02 reserva una base hermana del control temporal.
    // El navegador nunca elige el nombre, la URL ni las credenciales.
    const url = new URL(process.env.CONTROL_DATABASE_URL);
    if (url.pathname !== '/' + alta.baseControl) throw new Error('Control incompatible.');
    url.pathname = '/' + alta.base_fisica;
    const pool = obtenerPool(url.href);
    const { rows: [destino] } = await pool.query(`
        SELECT current_database() AS nombre, to_regclass('invitaciones_primer_propietario') IS NOT NULL AS instalada,
            to_regclass('control_tenants') IS NULL AS operativa
    `);
    if (destino.nombre !== alta.base_fisica || !destino.instalada || !destino.operativa) {
        throw new Error('Destino de incorporación no disponible.');
    }
    return { tenantId: alta.tenant_id, tenant: alta, pool };
}

function verificador(alta, origen, destinatario, token) {
    return createHash('sha256').update(JSON.stringify([
        ALCANCE, alta.tenant_id, alta.operacion_id, origen, destinatario, token
    ])).digest();
}

async function estadoLocal(alta, origen, bloquear) {
    const config = await getQuery(`
        SELECT configurado FROM configuracion_negocio WHERE id = 1 ${bloquear ? 'FOR UPDATE' : ''}
    `);
    if (config?.configurado !== 0) return null;
    const fila = await getQuery(`
        SELECT i.operacion_id, i.origen, i.invitacion_id, i.destinatario, i.verificador, i.usuario_id,
            i.vence_en > clock_timestamp() AS vigente, u.nombre_usuario, u.activo
        FROM invitaciones_primer_propietario i
        LEFT JOIN usuarios u ON (u.tenant_id, u.id, u.rol) = (i.tenant_id, i.usuario_id, 'propietario')
        WHERE i.tenant_id = $1
    `, [alta.tenant_id]);
    if (fila && (fila.operacion_id !== alta.operacion_id || fila.origen !== origen)) return null;
    if (fila?.usuario_id) return fila;
    const previo = await getQuery(`
        SELECT EXISTS (SELECT FROM usuarios WHERE tenant_id <> $1 OR rol = 'propietario') AS ocupado,
            EXISTS (SELECT FROM usuarios WHERE tenant_id = $1 AND rol = 'developer' AND activo = 1) AS preparada
    `, [alta.tenant_id]);
    return previo.ocupado || !previo.preparada ? null : (fila ?? {});
}

async function conciliar(client, alta, fila) {
    if (!fila?.usuario_id) return;
    await client.query(`
        INSERT INTO plataforma_eventos (id, operacion, destino, resultado, motivo, correlacion)
        VALUES ($1, 'altas.propietario', $2, 'aceptado', 'ok', $3) ON CONFLICT (id) DO NOTHING
    `, [fila.invitacion_id, alta.tenant_id, alta.operacion_id]);
}

function estadoInvitacion(fila) {
    if (fila.usuario_id) return 'canjeada';
    if (!fila.invitacion_id) return 'sin_invitacion';
    if (!fila.verificador) return 'revocada';
    return fila.vigente ? 'vigente' : 'vencida';
}

async function cambiarInvitacion(accion, alta, origen, entrada, token) {
    const contexto = await conectar(alta);
    return ejecutarConContextoTenant(contexto, () => conBloqueoCupos(async () => {
        const fila = await estadoLocal(alta, origen, true);
        if (!fila) return { respuesta: noDisponible() };
        const estado = estadoInvitacion(fila);
        if (accion === 'consultar') return { fila, respuesta: bien({ estado }) };
        if (estado === 'canjeada' || (accion === 'emitir') !== (estado === 'sin_invitacion')) {
            return { fila, respuesta: noDisponible() };
        }
        if (accion === 'revocar') {
            await runQuery('UPDATE invitaciones_primer_propietario SET verificador = NULL WHERE tenant_id = $1', [alta.tenant_id]);
            return { respuesta: bien({ estado: 'revocada' }) };
        }
        const destinatario = accion === 'emitir' ? correo(entrada.destinatario) : fila.destinatario;
        const huella = verificador(alta, origen, destinatario, token);
        await runQuery(`
            INSERT INTO invitaciones_primer_propietario
                (tenant_id, operacion_id, invitacion_id, origen, destinatario, verificador, vence_en)
            VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp() + interval '24 hours')
            ON CONFLICT (tenant_id) DO UPDATE SET invitacion_id = excluded.invitacion_id,
                verificador = excluded.verificador, vence_en = excluded.vence_en
        `, [alta.tenant_id, alta.operacion_id, randomUUID(), origen, destinatario, huella]);
        return { entrega: { destinatario, enlace: origen + '/activar', codigo: token }, respuesta: bien({ estado: 'vigente' }) };
    }));
}

// El ensayo recibe el mensaje en memoria por un socket local de su propio lote.
// Solo pasa por este canal después de confirmar la decisión auditada.
async function entregarSimulada(base, mensaje) {
    const socketPath = join(tmpdir(), 'admicash-invitacion-' + base + '.sock');
    const socket = await lstat(socketPath);
    if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o077)) {
        throw new Error('Buzón privado no disponible.');
    }
    await new Promise((resolve, reject) => {
        const req = enviarHttp({ socketPath, method: 'POST', path: '/', headers: { 'content-type': 'application/json' } }, res => {
            res.resume();
            res.once('end', () => res.statusCode === 204 ? resolve() : reject(new Error('Entrega no confirmada.')));
            res.once('error', reject);
        });
        req.setTimeout(2000, () => req.destroy(new Error('Buzón no disponible.')));
        req.once('error', reject);
        req.end(JSON.stringify(mensaje));
    });
}

async function gestionar(request, accion, datos, entregar = entregarSimulada) {
    const evento = { operacion: 'invitaciones.' + accion, correlacion: randomUUID() };
    try {
        if (request.method !== 'POST' || obtenerContextoTenantActual()) throw new ErrorEntrada(403);
        const { origen } = clasificarHost(request.headers);
        const campos = ['operacionId', 'csrf'];
        if (accion === 'emitir') campos.push('destinatario');
        const id = camposExactos(datos, campos) && identificar({ operacionId: datos.operacionId, csrf: datos.csrf });
        const token = accion === 'emitir' || accion === 'reenviar' ? aleatorio() : null;
        let mensaje;
        let base;
        const sesion = await consultarConSesionPlataforma(request, 'negocios.leer', async (client, actor) => {
            const { rowCount } = await client.query('SELECT FROM plataforma_identidad WHERE id = $1 AND permisos @> $2::text[]',
                [actor.id, PERMISOS_ALTA]);
            let respuesta;
            let alta;
            if (!rowCount) respuesta = fallo(403, 'Permiso de plataforma insuficiente.');
            else if (!id || (accion === 'emitir' && !correo(datos.destinatario))) respuesta = fallo(400, 'Revisa los datos de la invitación.');
            else {
                alta = await leerAlta(client, id, true);
                if (!alta) respuesta = noDisponible();
                else {
                    base = alta.baseControl;
                    const resultado = await cambiarInvitacion(accion, alta, origen.replace('://panel.', '://' + alta.slug + '.'), datos, token);
                    ({ respuesta, entrega: mensaje } = resultado);
                    await conciliar(client, alta, resultado.fila);
                }
            }
            await client.query(`
                INSERT INTO plataforma_eventos (id, actor, operacion, destino, resultado, motivo, correlacion)
                VALUES ($1,$2,$3,$4,$5,$6,$7)
            `, [randomUUID(), actor.id, evento.operacion, alta?.tenant_id ?? null,
                respuesta.ok ? 'aceptado' : 'rechazado', { 200: 'ok', 400: 'entrada', 403: 'permiso', 409: 'vigencia' }[respuesta.status],
                id?.operacionId ?? evento.correlacion]);
            return respuesta;
        }, datos?.csrf);
        if (!sesion.ok) {
            registrarRechazoEntrada(evento, sesion.status === 503 ? 'servicio' : 'entrada');
            return sesion;
        }
        if (mensaje) {
            try { await entregar(base, mensaje); } catch {
                registrarRechazoEntrada(evento, 'servicio');
                return fallo(503, 'No se confirmó la entrega privada. Consulta el estado antes de reenviar.');
            }
        }
        return sesion.data;
    } catch (error) {
        registrarRechazoEntrada(evento, error instanceof ErrorEntrada ? 'entrada' : 'servicio');
        return error instanceof ErrorEntrada ? fallo(error.status, 'Solicitud no permitida.') : servicio();
    }
}

async function canjear(alta, origen, fila, datos) {
    if (!fila?.vigente || !fila.verificador || fila.destinatario !== datos.destinatario
        || !timingSafeEqual(fila.verificador, verificador(alta, origen, datos.destinatario, datos.codigo))) return null;
    const consumo = await getQuery(`
        SELECT count(*)::int AS usuarios FROM usuarios WHERE tenant_id = $1 AND activo = 1 AND rol <> 'developer'
    `, [alta.tenant_id]);
    if (consumo.usuarios >= alta.usuarios) throw new ErrorEntrada(409, 'No hay plaza disponible para el primer propietario.');
    const hash = await bcrypt.hash(datos.password, BCRYPT_ROUNDS);
    const persona = await getQuery(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1,$2,$2,$3,'propietario') ON CONFLICT DO NOTHING
        RETURNING id, nombre, rol, tenant_id AS "tenantId"
    `, [alta.tenant_id, fila.destinatario, hash]);
    if (!persona) throw new ErrorEntrada(409, 'La cuenta de incorporación no está disponible.');
    const consumida = await runQuery(`
        UPDATE invitaciones_primer_propietario
        SET verificador = NULL, destinatario = NULL, usuario_id = $2, canjeada_en = clock_timestamp()
        WHERE tenant_id = $1 AND vence_en > clock_timestamp()
    `, [alta.tenant_id, persona.id]);
    if (!consumida.changes) throw new ErrorEntrada(409, 'La invitación ya no está disponible.');
    await runQuery(`
        INSERT INTO cupos_operaciones (tenant_id, operacion_id, tipo, usuario_id, revision_plan, codigo_plan, version_plan, limite)
        VALUES ($1,$2,'alta',$3,$4,$5,$6,$7)
    `, [alta.tenant_id, fila.invitacion_id, persona.id, alta.revision, alta.codigo, alta.version, alta.usuarios]);
    await runQuery(`
        INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id) VALUES ('usuarios', $1, 'alta_primer_propietario', $1)
    `, [persona.id]);
    fila.usuario_id = persona.id;
    return persona;
}

async function acceder(request, accion, entrada) {
    try {
        const { slug, origen } = exigirEntradaNegocio(request);
        const destinatario = correo(entrada.destinatario);
        const password = typeof entrada.password === 'string' && entrada.password.trim();
        if (request.method !== 'POST' || !destinatario || !password || Buffer.byteLength(password) > 72) return noDisponible();
        if (accion === 'canjear') {
            if (!esToken(entrada.codigo) || entrada.confirmar !== 'si' || entrada.password !== entrada.repetir) return noDisponible();
            try { validarPoliticaPin(password, 'propietario'); } catch {
                return fallo(400, 'Elige una contraseña de al menos ocho caracteres, con una letra y un número.');
            }
        }
        return await enTransaccionPostgres(control(), async client => {
            const alta = await leerAlta(client, { slug }, true);
            if (!alta) return noDisponible();
            const contexto = await conectar(alta);
            const local = await ejecutarConContextoTenant(contexto, () => conBloqueoCupos(async () => {
                const fila = await estadoLocal(alta, origen, true);
                if (accion === 'canjear') {
                    const usuario = await canjear(alta, origen, fila, { destinatario, password, codigo: entrada.codigo });
                    return { fila, usuario };
                }
                if (!fila?.usuario_id || fila.activo !== 1 || fila.nombre_usuario !== destinatario) return {};
                const { client: local } = obtenerContextoTenantActual();
                const usuario = await verificarUsuarioEnTenant(local, alta.tenant_id, destinatario, password, obtenerIpCliente(request));
                return { fila, usuario: String(usuario?.id) === String(fila.usuario_id) ? usuario : null };
            }));
            if (!local.usuario) return noDisponible();
            await conciliar(client, alta, local.fila);
            return bien({ usuario: local.usuario, contexto });
        });
    } catch (error) {
        return error instanceof ErrorEntrada ? fallo(error.status, error.message) : servicio();
    }
}

async function consultarIncorporacion(request) {
    const { slug, origen } = exigirEntradaNegocio(request);
    const alta = await leerAlta(control(), { slug }, false);
    if (!alta) return null;
    const contexto = await conectar(alta);
    const fila = await ejecutarConContextoTenant(contexto, () => estadoLocal(alta, origen, false));
    if (!fila) return null;
    return { contexto, usuarioId: fila.activo === 1 ? fila.usuario_id : null, negocio: alta.nombre };
}

module.exports = { gestionar, acceder, consultarIncorporacion };
