const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { allQuery, getQuery, runQuery, obtenerPoolOperativo } = require('./db');

const denegar = () => Object.assign(new Error('Acceso a la sede no autorizado.'), { status: 403 });
const conflicto = () => Object.assign(new Error('La sede tiene operaciones o recursos pendientes.'), { status: 409 });
const verificadas = new WeakMap();

function idValido(id) {
    if (!['number', 'string'].includes(typeof id) || !/^[1-9]\d*$/.test(String(id)) ||
        !Number.isSafeInteger(Number(id))) throw denegar();
    return Number(id);
}

async function instalada(conexion) {
    const { rows: [base] } = await conexion.query(`
        SELECT current_database() AS nombre, to_regclass('sucursal_corte') IS NOT NULL AS instalada
    `);
    if (!base.instalada) return false;
    if (process.env.NODE_ENV !== 'test' || !process.env.POSTGRES_TEST_URL ||
        !/^pos_f3_[a-f0-9]{20}_\d+$/.test(base.nombre)) throw denegar();
    return true;
}

// La selección solo puede reducir el alcance. En una sesión emitida se exige
// además la misma concesión, incluso si entretanto se volvió a dar de alta.
async function resolverAcceso(conexion, actor, { emision = false, bloquear = false } = {}) {
    if (!await instalada(conexion)) {
        if (actor.sedeId != null || actor.vigenciaSede != null) throw denegar();
        return null;
    }
    const { tenantId, id, rol, deviceId, sedeId, vigenciaSede } = actor;
    if (!['user', 'admin', 'propietario'].includes(rol) || (!emision && (!vigenciaSede || !sedeId))) throw denegar();
    const { rows: [sede] } = await conexion.query(`
        SELECT s.id, s.nombre, s.codigo, a.vigencia, a.consolidar AND u.rol = 'propietario' AS consolidar,
               to_regclass('sucursal_operacion') IS NOT NULL AS operativa,
               EXISTS (SELECT FROM sucursales otra WHERE otra.id <> s.id) AS multisede
        FROM sucursal_accesos a JOIN usuarios u ON u.tenant_id = a.tenant_id AND u.id = a.usuario_id
        JOIN sucursales s ON s.tenant_id = a.tenant_id AND s.id = a.sede_id
        WHERE a.tenant_id = $1 AND a.usuario_id = $2 AND u.rol = $3 AND u.activo = 1 AND a.activo AND s.activa
          AND ($4::bigint IS NULL OR s.id = $4)
          AND ($5::uuid IS NULL OR a.vigencia = $5)
          AND NOT EXISTS (SELECT FROM cajas c LEFT JOIN sucursal_turnos t ON c.id = t.turno_id
              WHERE c.usuario_id = u.id AND c.estado = 'abierta' AND t.sede_id IS DISTINCT FROM s.id)
          AND ($3 <> 'user' OR EXISTS (
              SELECT FROM sucursal_terminales x JOIN dispositivos_pos d
                ON d.tenant_id = x.tenant_id AND d.id = x.dispositivo_id
              WHERE x.tenant_id = s.tenant_id AND x.sede_id = s.id AND d.id = $6 AND d.estado = 'activo'))
        ORDER BY s.principal DESC, s.id LIMIT 1 ${bloquear ? 'FOR SHARE OF u, a, s' : ''}
    `, [tenantId, idValido(id), rol, sedeId == null ? null : idValido(sedeId),
        emision ? null : vigenciaSede, rol === 'user' ? idValido(deviceId) : null]);
    if (!sede) throw denegar();
    // La preparación de una segunda sede ya cierra las entradas sin alcance,
    // incluso antes del alta de la primera secundaria. Nunca fijar datos en el pool.
    if (sede.operativa) {
        sede.multisede = true;
        if (bloquear) {
            const { rowCount } = await conexion.query(`SELECT set_config('app.sede_id', $1, true)
                FROM sucursal_operacion WHERE tenant_id = $2 AND version = 2`, [sede.id, tenantId]);
            if (!rowCount) throw denegar();
        }
    }
    const alcance = Object.freeze({ ...sede, usuarioId: idValido(id), rol, tenantId,
        terminalId: rol === 'user' ? idValido(deviceId) : null });
    if (bloquear) verificadas.set(alcance, conexion);
    return alcance;
}

// Un repositorio antiguo sin contexto verificado nunca cae en el alcance global
// de una base del ensayo. Las bases ordinarias conservan el contrato anterior.
async function sedeActual(actorId) {
    const { sede, tenantId, client } = exigirContextoTenant();
    if (!sede) {
        if (await instalada(client || await obtenerPoolOperativo())) throw denegar();
        return null;
    }
    if (!client || verificadas.get(sede) !== client || sede.tenantId !== tenantId ||
        (actorId !== undefined && idValido(actorId) !== sede.usuarioId)) {
        throw denegar();
    }
    return sede;
}

async function sedeOperacion(actorId, administrativa = false) {
    const sede = await sedeActual(actorId);
    if (sede && ((sede.multisede && !sede.operativa) || (administrativa && sede.rol === 'user'))) throw denegar();
    return sede;
}

async function exigirSedeUnica() {
    if ((await sedeActual())?.multisede) throw denegar();
}

async function exigirTurno(id, actorId) {
    const sede = await sedeActual(actorId);
    if (sede && !await getQuery(`SELECT 1 FROM sucursal_turnos t JOIN cajas c ON t.turno_id = c.id
        WHERE t.tenant_id = $1 AND t.sede_id = $2 AND c.id = $3 AND t.estacion_id = c.caja_fisica_id
          AND ($4::bigint IS NULL OR c.usuario_id = $4)`,
    [sede.tenantId, sede.id, idValido(id), sede.rol === 'user' ? sede.usuarioId : null])) throw denegar();
    return sede;
}

async function exigirPropietario(sedeId) {
    const sede = await sedeActual();
    if (sede?.rol !== 'propietario') throw denegar();
    const id = idValido(sedeId);
    const autorizada = await getQuery(`
        SELECT s.id, s.principal FROM sucursales s JOIN sucursal_accesos a
          ON a.tenant_id = s.tenant_id AND a.sede_id = s.id
        WHERE s.tenant_id = $1 AND s.id = $2 AND s.activa AND a.usuario_id = $3 AND a.activo
        FOR UPDATE OF s
    `, [sede.tenantId, id, sede.usuarioId]);
    if (!autorizada) throw denegar();
    return { ...sede, ...autorizada };
}

async function directorioSedes() {
    const sede = await sedeActual();
    if (!sede || sede.rol === 'user') throw denegar();
    const gestiona = sede.rol === 'propietario';
    const sedes = await allQuery(`
        SELECT s.id, s.nombre, s.codigo, s.principal, a.consolidar
        FROM sucursal_accesos a JOIN sucursales s ON (s.tenant_id,s.id)=(a.tenant_id,a.sede_id)
        WHERE a.tenant_id=$1 AND a.usuario_id=$2 AND a.activo AND s.activa
          AND ($3 OR s.id=$4) ORDER BY s.principal DESC, s.id`,
    [sede.tenantId, sede.usuarioId, gestiona, sede.id]);
    const usuarios = gestiona ? await allQuery(`
        SELECT u.id, u.nombre, u.rol, ARRAY(
            SELECT a.sede_id::text FROM sucursal_accesos a
            WHERE a.tenant_id=u.tenant_id AND a.usuario_id=u.id AND a.activo
              AND a.sede_id=ANY($2::bigint[]) ORDER BY a.sede_id
        ) AS sedes FROM usuarios u
        WHERE u.tenant_id=$1 AND u.activo=1 AND u.rol IN ('user','admin')
        ORDER BY u.nombre, u.id`, [sede.tenantId, sedes.map(s => s.id)]) : [];
    return { sedes, usuarios, gestiona, operativa: sede.operativa, consolidar: sede.consolidar };
}

// Solo el censo interno puede completar el origen de un ticket anterior al corte.
// La clave sigue en el censo tras confirmar para recuperar respuestas perdidas.
async function pendientesAcreditados(clave = null) {
    const sede = await sedeOperacion();
    if (!sede?.operativa) throw denegar();
    return allQuery(`
        SELECT p.clave AS "claveVenta", p.turno_id AS "cajaId", p.apertura,
               t.estacion_id AS "cajaFisicaId", t.sede_id AS "sedeId", p.terminal_id AS "deviceId"
        FROM operacion.pendientes p JOIN sucursal_turnos t ON t.turno_id=p.turno_id
        WHERE t.tenant_id=$1 AND t.sede_id=$2 AND p.usuario_id=$3
          AND p.terminal_id IS NOT DISTINCT FROM $4::bigint AND ($5::uuid IS NULL OR p.clave=$5)`,
    [sede.tenantId, sede.id, sede.usuarioId, sede.terminalId, clave]);
}

async function auditar(sede, evento, usuarioId = null) {
    await runQuery(`INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id, despues)
        VALUES ('sucursales', $1, $2, $3, jsonb_build_object('usuarioId', $4::bigint))`,
    [sede.id, evento, sede.usuarioId, usuarioId]);
}

async function crearSede({ codigo, nombre, estacion }) {
    const sede = await exigirPropietario(exigirContextoTenant().sede?.id);
    if (typeof codigo !== 'string' || !/^[A-Z0-9_-]{1,32}$/.test(codigo) ||
        [nombre, estacion].some(v => typeof v !== 'string' || v.trim().length < 2 || v.length > 120)) throw denegar();
    await runQuery('LOCK TABLE cajas_fisicas IN SHARE ROW EXCLUSIVE MODE');
    if (await getQuery('SELECT FROM cajas_fisicas WHERE lower(nombre) = lower($1)', [estacion.trim()])) throw conflicto();
    const nueva = await getQuery(`INSERT INTO sucursales (tenant_id, codigo, nombre)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [sede.tenantId, codigo, nombre.trim()]);
    if (!nueva) throw conflicto();
    await runQuery(`WITH estacion AS (INSERT INTO cajas_fisicas (nombre) VALUES ($3) RETURNING id)
        INSERT INTO sucursal_estaciones SELECT $1, $2, id FROM estacion`, [sede.tenantId, nueva.id, estacion.trim()]);
    await runQuery('INSERT INTO sucursal_accesos (tenant_id, sede_id, usuario_id) VALUES ($1,$2,$3)',
        [sede.tenantId, nueva.id, sede.usuarioId]);
    await auditar({ ...sede, id: nueva.id }, 'alta_sede');
    return nueva.id;
}

async function cambiarAcceso({ sedeId, usuarioId, activo, consolidar = false }) {
    const sede = await exigirPropietario(sedeId);
    const id = idValido(usuarioId);
    const usuario = await getQuery(`SELECT rol FROM usuarios WHERE tenant_id = $1 AND id = $2
        AND activo = 1 AND rol <> 'developer' FOR UPDATE`, [sede.tenantId, id]);
    if (!usuario || typeof activo !== 'boolean' || typeof consolidar !== 'boolean' ||
        (usuario.rol === 'propietario' && (id !== sede.usuarioId || !activo)) ||
        (consolidar && usuario.rol !== 'propietario')) throw denegar();
    const resultado = await runQuery(`
        INSERT INTO sucursal_accesos (tenant_id, sede_id, usuario_id, activo, consolidar)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, usuario_id, sede_id)
        DO UPDATE SET activo = EXCLUDED.activo, consolidar = EXCLUDED.consolidar, vigencia = gen_random_uuid()
        WHERE (sucursal_accesos.activo, sucursal_accesos.consolidar) IS DISTINCT FROM (EXCLUDED.activo, EXCLUDED.consolidar)
    `, [sede.tenantId, sede.id, id, activo, consolidar]);
    if (resultado.changes) await auditar(sede, activo ? 'asignar_sede' : 'revocar_sede', id);
}

async function desactivarSede({ sedeId }) {
    const sede = await exigirPropietario(sedeId);
    await runQuery('LOCK TABLE cajas_fisicas IN SHARE ROW EXCLUSIVE MODE');
    // La baja no sirve para archivar existencias o pedidos sin conciliar.
    const params = [sede.tenantId, sede.id];
    if (sede.principal || await getQuery(`
        SELECT FROM sucursal_turnos t JOIN cajas c ON c.id = t.turno_id
          WHERE t.tenant_id = $1 AND t.sede_id = $2 AND c.estado = 'abierta'
        UNION ALL SELECT FROM sucursal_terminales t JOIN dispositivos_pos d ON d.id = t.dispositivo_id
          WHERE t.tenant_id = $1 AND t.sede_id = $2 AND d.estado <> 'revocado'
        UNION ALL SELECT FROM sucursal_origenes WHERE tenant_id = $1 AND sede_id = $2
        UNION ALL SELECT FROM correos_cierre r JOIN sucursal_turnos t ON r.caja_id = t.turno_id
          WHERE t.tenant_id = $1 AND t.sede_id = $2 AND r.enviado_en IS NULL
    `, params)) throw conflicto();
    await runQuery(`UPDATE cajas_fisicas SET activa = 0 WHERE id IN
        (SELECT estacion_id FROM sucursal_estaciones WHERE tenant_id = $1 AND sede_id = $2)`, params);
    await runQuery('UPDATE sucursales SET activa = false, baja_en = clock_timestamp() WHERE tenant_id = $1 AND id = $2', params);
    await auditar(sede, 'baja_sede');
}

module.exports = {
    instalada, resolverAcceso, sedeActual, sedeOperacion, exigirSedeUnica, exigirTurno,
    crearSede, cambiarAcceso, desactivarSede, directorioSedes, pendientesAcreditados, denegar
};
