const { randomUUID } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { generateSecret } = require('otplib');
const { obtenerPool, enTransaccionPostgres } = require('../../database/postgres');
const { hayConflictoPanel } = require('../tenancy/tenant-registry');
const { ErrorEntrada } = require('../tenancy/host-plataforma');
const {
    RETO, aleatorio, esToken, resumen, opcionesCookie, crearCsrf, entradaPlataforma,
    cifrarFactor, verificarFactor, sesionVigente
} = require('../lib/sesion-plataforma');
const { nuevoEvento, registrarEvento, registrarRechazoEntrada } = require('./auditoria-plataforma.repo');

const PERMISOS = ['sesion', 'cerrar', 'cerrar_todas', 'cambiar_password', 'negocios.leer', 'auditoria.leer'];
const COSTE = 12;

function control() {
    return obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 });
}

function rechazo(motivo = 'credencial', status = 401) {
    return { ok: false, status, motivo };
}

function exito(data = null, status = 200) {
    return { ok: true, status, motivo: 'ok', data };
}

function respuesta(resultado) {
    const { ok, status } = resultado;
    return ok ? { ok, status, data: resultado.data }
        : { ok, status, error: 'No se pudo autorizar la solicitud.' };
}

function passwordValido(valor) {
    return typeof valor === 'string' && valor.length <= 72 && [...valor.trim()].length >= 15
        && Buffer.byteLength(valor) <= 72 && !valor.includes('\0');
}

async function comprobarPassword(cuenta, datos) {
    const valida = passwordValido(datos.password);
    // Mismo trabajo para usuario desconocido o estado no habilitado.
    const coincide = await bcrypt.compare(valida ? datos.password : '', cuenta.password_hash);
    return valida && coincide && datos.usuario === cuenta.usuario;
}

async function crearReto(client, cuenta, origen, fase, token, factor = null) {
    await client.query(`INSERT INTO plataforma_retos (actor, resumen, fase, expira_en, factor)
        VALUES ($1, $2, $3, clock_timestamp() + $4 * INTERVAL '1 second', $5)`,
    [cuenta.id, resumen(origen, 'reto', token), fase, RETO, factor]);
}

// Solo el CLI de mantenimiento llama a esta función. El rol web no recibe
// INSERT sobre plataforma_identidad. Renovar exige la misma cuenta pendiente.
async function prepararAltaPrivada(datos, renovar = false) {
    const evento = nuevoEvento(renovar ? 'renovar_alta' : 'alta');
    const { usuario, password, invitacion, origen, base } = datos;
    if (typeof usuario !== 'string' || !/^[a-z0-9._-]{3,64}$/.test(usuario)
        || !passwordValido(password) || !esToken(invitacion) || !origen || origen !== process.env.PANEL_ORIGEN
        || await hayConflictoPanel()) return false;
    const hash = renovar ? null : await bcrypt.hash(password, COSTE);
    return enTransaccionPostgres(control(), async client => {
        const { rows: [destino] } = await client.query('SELECT current_database() AS base');
        if (destino.base !== base) return false;
        let cuenta;
        if (renovar) {
            const { rows: [pendiente] } = await client.query(`
                SELECT * FROM plataforma_identidad WHERE estado = 'pendiente' FOR UPDATE`);
            if (pendiente && await comprobarPassword(pendiente, datos)) {
                const { rowCount } = await client.query(`SELECT 1 FROM plataforma_retos
                    WHERE actor = $1 AND ((consumido_en IS NULL AND expira_en > clock_timestamp())
                        OR resumen = $2)`, [pendiente.id, resumen(origen, 'reto', invitacion)]);
                if (!rowCount) cuenta = pendiente;
            }
        } else {
            const { rows } = await client.query(`INSERT INTO plataforma_identidad (id, usuario, password_hash)
                VALUES ($1, $2, $3) ON CONFLICT (titular) DO NOTHING RETURNING id`, [randomUUID(), usuario, hash]);
            cuenta = rows[0];
        }
        if (cuenta) {
            evento.destino = cuenta.id;
            await crearReto(client, cuenta, origen, 'alta', invitacion);
        }
        await registrarEvento(client, evento, cuenta ? 'ok' : 'credencial');
        return Boolean(cuenta);
    });
}

// La fila del único titular serializa retos, límites y sesiones entre procesos.
// Conservar los rechazos como resultados para confirmar contador y auditoría.
async function conIdentidad(evento, ejecutar) {
    return enTransaccionPostgres(control(), async client => {
        const { rows: [cuenta] } = await client.query('SELECT * FROM plataforma_identidad WHERE titular FOR UPDATE');
        evento.destino = cuenta?.id || null;
        const resultado = cuenta ? await ejecutar(client, cuenta) : rechazo();
        await registrarEvento(client, evento, resultado.motivo);
        return resultado;
    });
}

async function conLimite(client, fase, entrada, ejecutar) {
    // El agregado de fase cubre al único titular, incluso sin IP o si cambia
    // el identificador enviado. Las IP no se conservan en claro.
    const claves = [fase + ':titular'];
    if (entrada.ip !== 'default') claves.push(fase + ':' + resumen(entrada.origen, 'ip', entrada.ip));
    const { rows } = await client.query(`SELECT clave, fallos, bloqueo_hasta FROM plataforma_limites
        WHERE clave = ANY($1::text[])`, [claves]);
    const ahora = Date.now();
    if (rows.some(fila => fila.bloqueo_hasta > ahora)) return rechazo('limite', 429);
    const resultado = await ejecutar();
    if (resultado.ok) {
        await client.query('DELETE FROM plataforma_limites WHERE clave = ANY($1::text[])', [claves]);
    } else {
        const instante = new Date();
        for (const clave of claves) {
            const fila = rows.find(r => r.clave === clave);
            const fallos = (fila?.fallos || []).filter(f => instante - f < 900000);
            fallos.push(instante);
            const bloqueo = fallos.length >= 5 ? new Date(instante.getTime() + 900000) : null;
            await client.query(`INSERT INTO plataforma_limites (clave, fallos, bloqueo_hasta)
                VALUES ($1, $2, $3) ON CONFLICT (clave) DO UPDATE
                SET fallos = EXCLUDED.fallos, bloqueo_hasta = EXCLUDED.bloqueo_hasta`, [clave, fallos, bloqueo]);
        }
    }
    return resultado;
}

async function revocarTodo(client, actor) {
    await client.query(`UPDATE plataforma_sesiones SET revocada_en = clock_timestamp()
        WHERE actor = $1 AND revocada_en IS NULL`, [actor]);
    await client.query(`UPDATE plataforma_retos SET consumido_en = clock_timestamp(), factor = NULL
        WHERE actor = $1 AND consumido_en IS NULL`, [actor]);
}

async function buscarReto(client, actor, origen, token) {
    if (!esToken(token)) return null;
    const { rows } = await client.query(`SELECT resumen, fase, factor FROM plataforma_retos
        WHERE actor = $1 AND resumen = $2 AND consumido_en IS NULL AND expira_en > clock_timestamp()`,
    [actor, resumen(origen, 'reto', token)]);
    return rows[0];
}

async function consumirReto(client, reto) {
    await client.query(`UPDATE plataforma_retos SET consumido_en = clock_timestamp(), factor = NULL
        WHERE resumen = $1`, [reto.resumen]);
}

function entregarCookie(origen, tipo, token, data, status) {
    return {
        ...exito({ ...data, csrf: crearCsrf(origen, tipo, token) }, status),
        cookie: { tipo, token }
    };
}

async function nuevoReto(client, cuenta, origen, fase) {
    const token = aleatorio();
    const semilla = fase === 'ingreso' ? null : generateSecret();
    await crearReto(client, cuenta, origen, fase, token, semilla && cifrarFactor(cuenta.id, semilla));
    return entregarCookie(origen, 'reto', token, semilla ? { fase, semilla } : { fase }, 202);
}

async function primerPaso(client, cuenta, evento, entrada, datos) {
    if (!await comprobarPassword(cuenta, datos)) return rechazo();
    evento.actor = cuenta.id;
    if (evento.operacion === 'inscribir') {
        const reto = await buscarReto(client, cuenta.id, entrada.origen, datos.invitacion);
        if (cuenta.estado !== 'pendiente' || reto?.fase !== 'alta') return rechazo();
        await consumirReto(client, reto);
        return nuevoReto(client, cuenta, entrada.origen, 'inscripcion');
    }
    if (cuenta.estado !== 'activa') return rechazo();
    return nuevoReto(client, cuenta, entrada.origen, 'ingreso');
}

async function recuperar(client, cuenta, origen, codigo) {
    if (!esToken(codigo)) return rechazo();
    const usado = await client.query(`UPDATE plataforma_reservas SET consumido_en = clock_timestamp()
        WHERE actor = $1 AND resumen = $2 AND consumido_en IS NULL AND invalidado_en IS NULL`,
    [cuenta.id, resumen(origen, 'reserva', codigo)]);
    if (!usado.rowCount) return rechazo();
    await client.query(`UPDATE plataforma_reservas SET invalidado_en = clock_timestamp()
        WHERE actor = $1 AND consumido_en IS NULL AND invalidado_en IS NULL`, [cuenta.id]);
    await revocarTodo(client, cuenta.id);
    await client.query(`UPDATE plataforma_identidad SET estado = 'reinscripcion', factor = NULL,
        ultimo_paso = NULL WHERE id = $1`, [cuenta.id]);
    return nuevoReto(client, cuenta, origen, 'reinscripcion');
}

async function verificarReto(client, cuenta, evento, entrada, datos) {
    const { origen, token } = entrada;
    const reto = await buscarReto(client, cuenta.id, origen, token);
    if (!reto) return rechazo();
    const ingreso = reto.fase === 'ingreso' && cuenta.estado === 'activa';
    const alta = reto.fase === 'inscripcion' && cuenta.estado === 'pendiente';
    const recuperacion = reto.fase === 'reinscripcion' && cuenta.estado === 'reinscripcion';
    if (evento.operacion === 'confirmar' ? !(alta || recuperacion) : !ingreso) return rechazo();
    evento.actor = cuenta.id;
    if (evento.operacion === 'recuperar') return recuperar(client, cuenta, origen, datos.codigo);

    const paso = verificarFactor(cuenta.id, ingreso ? cuenta.factor : reto.factor,
        datos.codigo, cuenta.ultimo_paso, Date.now());
    if (paso === null) return rechazo();
    await consumirReto(client, reto);
    if (ingreso) {
        if (!cuenta.permisos.includes('sesion')) return rechazo('permiso', 403);
        await client.query('UPDATE plataforma_identidad SET ultimo_paso = $2 WHERE id = $1', [cuenta.id, paso]);
        const sesion = aleatorio();
        await client.query(`INSERT INTO plataforma_sesiones (actor, resumen, mfa_en, actividad_en)
            VALUES ($1, $2, statement_timestamp(), statement_timestamp())`,
        [cuenta.id, resumen(origen, 'sesion', sesion)]);
        return entregarCookie(origen, 'sesion', sesion, { actor: cuenta.id }, 200);
    }
    // Reinscribir nunca amplía permisos ni concede sesión.
    await client.query(`UPDATE plataforma_identidad SET factor = $2, ultimo_paso = $3,
        estado = 'activa', permisos = CASE WHEN estado = 'pendiente' THEN $4 ELSE permisos END
        WHERE id = $1`, [cuenta.id, reto.factor, paso, PERMISOS]);
    const codigos = Array.from({ length: 8 }, aleatorio);
    await client.query(`INSERT INTO plataforma_reservas (actor, resumen)
        SELECT $1, unnest($2::text[])`, [cuenta.id, codigos.map(c => resumen(origen, 'reserva', c))]);
    return exito({ codigos });
}

async function conSesion(client, cuenta, evento, entrada, datos, consultar) {
    const { token, origen } = entrada;
    if (!token || cuenta.estado !== 'activa') return rechazo();
    const clave = resumen(origen, 'sesion', token);
    const { rows: [sesion] } = await client.query(`SELECT mfa_en, actividad_en, revocada_en
        FROM plataforma_sesiones WHERE actor = $1 AND resumen = $2 FOR UPDATE`, [cuenta.id, clave]);
    const permiso = evento.operacion;
    const reciente = permiso === 'cerrar_todas' || permiso === 'cambiar_password';
    if (!sesionVigente(sesion, Date.now(), reciente)) return rechazo('vigencia');
    evento.actor = cuenta.id;
    if (!cuenta.permisos.includes('sesion') || !cuenta.permisos.includes(permiso)) return rechazo('permiso', 403);
    if (permiso === 'cerrar') {
        await client.query('UPDATE plataforma_sesiones SET revocada_en = clock_timestamp() WHERE resumen = $1', [clave]);
        return exito(null, 204);
    }
    if (reciente) {
        if (permiso === 'cambiar_password') {
            if (!passwordValido(datos.nueva)) return rechazo();
            const hash = await bcrypt.hash(datos.nueva, COSTE);
            await client.query('UPDATE plataforma_identidad SET password_hash = $2 WHERE id = $1', [cuenta.id, hash]);
        }
        await revocarTodo(client, cuenta.id);
        return exito(null, 204);
    }
    await client.query('UPDATE plataforma_sesiones SET actividad_en = clock_timestamp() WHERE resumen = $1', [clave]);
    if (permiso === 'sesion') return exito({ actor: cuenta.id, csrf: crearCsrf(origen, 'sesion', token) });
    return exito(await consultar(client, {
        id: cuenta.id, sesionReciente: () => sesionVigente(sesion, Date.now(), true)
    }));
}

const INICIALES = ['inscribir', 'ingreso'];
const RETOS = ['factor', 'confirmar', 'recuperar'];

async function procesar(request, operacion, datos, cookies, consultar) {
    const evento = nuevoEvento(operacion);
    const inicial = INICIALES.includes(operacion);
    const tipo = inicial ? 'intento' : RETOS.includes(operacion) ? 'reto' : 'sesion';
    try {
        const entrada = await entradaPlataforma(request, tipo, datos?.csrf);
        const { origen } = entrada;
        const lectura = request.method === 'GET' && ['sesion', 'negocios.leer', 'auditoria.leer'].includes(operacion);
        if (request.method !== 'POST' && !lectura) throw new ErrorEntrada(405);
        if (operacion === 'preparar') {
            const intento = aleatorio();
            cookies.set({ ...opcionesCookie(origen, 'intento'), value: intento });
            return respuesta(exito({ csrf: crearCsrf(origen, 'intento', intento) }));
        }
        const resultado = await conIdentidad(evento, async (client, cuenta) => {
            if (!lectura && !entrada.prueba) return rechazo('prueba', 403);
            if (tipo === 'sesion') return conSesion(client, cuenta, evento, entrada, datos, consultar);
            return conLimite(client, inicial ? 'password' : operacion, entrada, () =>
                (inicial ? primerPaso : verificarReto)(client, cuenta, evento, entrada, datos));
        });

        // Solo después del COMMIT. No serializar el portador en la respuesta.
        if (resultado.ok && cookies) {
            if (resultado.cookie?.tipo !== tipo) cookies.set({ ...opcionesCookie(origen, tipo, true), value: '' });
            if (resultado.cookie) {
                cookies.set({ ...opcionesCookie(origen, resultado.cookie.tipo), value: resultado.cookie.token });
            }
        }
        return respuesta(resultado);
    } catch (error) {
        const entrada = error instanceof ErrorEntrada;
        registrarRechazoEntrada(evento, entrada ? 'entrada' : 'servicio');
        return respuesta(rechazo('servicio', entrada ? error.status : 503));
    }
}

// Para páginas o consultas internas de servidor. El permiso y el callback
// se eligen en código, nunca en los argumentos de una Server Action.
function consultarConSesionPlataforma(request, permiso, consultar, csrf) {
    if (!['sesion', 'negocios.leer', 'auditoria.leer'].includes(permiso)) {
        return respuesta(rechazo('permiso', 403));
    }
    return procesar(request, permiso, { csrf }, null, consultar);
}

async function accionIdentidad(operacion, datos) {
    const { headers, cookies } = require('next/headers');
    return procesar({ method: 'POST', headers: await headers() }, operacion, datos, await cookies());
}

module.exports = { prepararAltaPrivada, accionIdentidad, consultarConSesionPlataforma };
