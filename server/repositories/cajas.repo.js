/**
 * server/repositories/cajas.repo.js
 * Repositorio para estaciones de caja físicas, turnos de operación, arqueo ciego,
 * reaperturas auditadas y métricas de cierre de caja.
 * Usa transacciones y consultas parametrizadas.
 */

const { runQuery, getQuery, allQuery, enTransaccion } = require('./db');
const { bolivianosACentavos, centavosABolivianos, sumarCentavos, restarCentavos } = require('../../lib/dinero');
const { obtenerUsuarioPorId, esRolAdministrativo } = require('./auth.repo');
const { obtenerConfiguracionNegocio, sistemaEstaInstalado } = require('./configuracion.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { obtenerTenantPorId } = require('../tenancy/tenant-registry');
const { exigirAperturaLocal } = require('./planes.repo');
const { obtenerDatosReporteExcel } = require('./reportes.repo');
const { encolarCorreoCierre } = require('./correos-cierre.repo');
const { sedeActual, exigirTurno, denegar } = require('./sucursales.repo');

const fechaLocal = (columna) => `TO_CHAR(${columna} AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD HH24:MI:SS')`;

async function bloquearEstaciones() {
    // Las altas, bajas y aperturas comparten las reglas de estación y titular.
    await runQuery('LOCK TABLE cajas_fisicas IN SHARE ROW EXCLUSIVE MODE');
}

async function exigirEstacion(id, actorId) {
    const sede = await sedeActual(actorId);
    if (sede && !await getQuery(`SELECT 1 FROM sucursal_estaciones
        WHERE tenant_id = $1 AND sede_id = $2 AND estacion_id = $3`, [sede.tenantId, sede.id, id])) throw denegar();
    return sede;
}

async function exigirIncorporacionCompleta() {
    // La extensión pertenece a la preparación de altas sintéticas. Los
    // negocios con el esquema operativo habitual mantienen su entrada actual.
    const { incorporacion } = await getQuery("SELECT to_regclass('invitaciones_primer_propietario') IS NOT NULL AS incorporacion");
    if (!incorporacion) return;
    const { tenantId } = exigirContextoTenant();
    const config = await getQuery(`
        SELECT c.configurado, i.tenant_id IS NOT NULL AS vinculada, EXISTS (
            SELECT FROM eventos_auditoria e WHERE e.entidad_id = i.usuario_id AND e.actor_id = i.usuario_id
              AND e.entidad = 'configuracion_inicial' AND e.evento = 'finalizar'
              AND e.despues->>'altaId' = i.operacion_id::text
        ) AS confirmada FROM configuracion_negocio c
        LEFT JOIN invitaciones_primer_propietario i ON i.tenant_id = $1 WHERE c.id = 1
    `, [tenantId]);
    if (sistemaEstaInstalado(config) && !config.vinculada) return;
    if (!sistemaEstaInstalado(config) || !config.confirmada || !await obtenerTenantPorId(tenantId)) {
        throw Object.assign(new Error('Completa la configuración inicial antes de abrir un turno.'), { status: 403 });
    }
    await exigirAperturaLocal();
}

// ==========================================
// ESTACIONES DE CAJA FÍSICA
// ==========================================

async function obtenerCajasFisicas(soloActivas = false) {
    const sede = await sedeActual();
    if (sede) {
        return allQuery(`SELECT cf.id, cf.nombre, cf.activa,
                CASE WHEN $4::bigint IS NULL OR c.usuario_id = $4 THEN c.id END AS turno_abierto_id,
                CASE WHEN $4::bigint IS NULL OR c.usuario_id = $4 THEN u.nombre END AS operador_abierto
            FROM sucursal_estaciones e JOIN cajas_fisicas cf ON cf.id = e.estacion_id
            LEFT JOIN cajas c ON c.caja_fisica_id = cf.id AND c.estado = 'abierta'
            LEFT JOIN usuarios u ON u.id = c.usuario_id AND u.tenant_id = e.tenant_id
            WHERE e.tenant_id = $1 AND e.sede_id = $2 AND (NOT $3 OR cf.activa = 1) ORDER BY cf.id`,
        [sede.tenantId, sede.id, soloActivas, sede.rol === 'user' ? sede.usuarioId : null]);
    }
    return await allQuery(
        `SELECT cf.*,
                (SELECT c.id FROM cajas c WHERE c.caja_fisica_id = cf.id AND c.estado = 'abierta' LIMIT 1) as turno_abierto_id,
                (SELECT u.nombre FROM cajas c LEFT JOIN usuarios u ON c.usuario_id = u.id WHERE c.caja_fisica_id = cf.id AND c.estado = 'abierta' LIMIT 1) as operador_abierto
         FROM cajas_fisicas cf
         ${soloActivas ? 'WHERE cf.activa = 1' : ''}
         ORDER BY cf.id ASC`
    );
}

async function crearCajaFisica(nombre, adminId) {
    const sede = await sedeActual(adminId);
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede registrar estaciones de caja.');
    }
    const nombreLimpio = String(nombre || '').trim();
    if (!nombreLimpio || nombreLimpio.length < 2) {
        throw new Error('Debes ingresar un nombre válido para la caja física (mínimo 2 caracteres).');
    }
    return await enTransaccion(async () => {
        await bloquearEstaciones();
        const existente = await getQuery(`SELECT id FROM cajas_fisicas WHERE LOWER(nombre) = LOWER($1)`, [nombreLimpio]);
        if (existente) {
            throw new Error(`Ya existe una caja física registrada con el nombre "${nombreLimpio}".`);
        }
        const res = await runQuery(`INSERT INTO cajas_fisicas (nombre, activa) VALUES ($1, 1) RETURNING id`, [nombreLimpio]);
        if (sede) await runQuery('INSERT INTO sucursal_estaciones VALUES ($1,$2,$3)', [sede.tenantId, sede.id, res.lastID]);
        return res.lastID;
    });
}

async function desactivarCajaFisica(cajaFisicaId, adminId) {
    const sede = await exigirEstacion(cajaFisicaId, adminId);
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede desactivar estaciones de caja.');
    }
    const idNum = Number(cajaFisicaId);
    if (!Number.isFinite(idNum) || idNum <= 0) {
        throw new Error('ID de caja física inválido.');
    }
    return await enTransaccion(async () => {
        await bloquearEstaciones();
        const caja = await getQuery(`SELECT * FROM cajas_fisicas WHERE id = $1`, [idNum]);
        if (!caja) {
            throw new Error('La caja física indicada no existe.');
        }
        if (Number(caja.activa) === 0) {
            throw new Error('Esta caja física ya se encuentra inactiva.');
        }

        // Regla obligatoria: Mínimo 1 caja física activa en el sistema
        const conteoActivas = sede
            ? await getQuery(`SELECT count(*) AS total FROM cajas_fisicas f JOIN sucursal_estaciones e ON f.id = e.estacion_id
                WHERE f.activa = 1 AND e.tenant_id = $1 AND e.sede_id = $2`, [sede.tenantId, sede.id])
            : await getQuery('SELECT COUNT(*) as total FROM cajas_fisicas WHERE activa = 1');
        if (!conteoActivas || Number(conteoActivas.total) <= 1) {
            throw new Error('Operación denegada: El sistema debe mantener al menos una caja física activa disponible.');
        }

        // Validar que no tenga turno abierto en curso
        const turnoAbierto = await getQuery(
            `SELECT id FROM cajas WHERE caja_fisica_id = $1 AND estado = 'abierta'`,
            [idNum]
        );
        if (turnoAbierto) {
            throw new Error(`No puedes desactivar "${caja.nombre}" porque tiene el Turno #${turnoAbierto.id} actualmente abierto. Debes cerrarlo primero.`);
        }

        await runQuery(`UPDATE cajas_fisicas SET activa = 0 WHERE id = $1`, [idNum]);
        return true;
    });
}

async function reactivarCajaFisica(cajaFisicaId, adminId) {
    await exigirEstacion(cajaFisicaId, adminId);
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede reactivar estaciones de caja.');
    }
    const idNum = Number(cajaFisicaId);
    if (!Number.isFinite(idNum) || idNum <= 0) {
        throw new Error('ID de caja física inválido.');
    }
    return await enTransaccion(async () => {
        const caja = await getQuery(`SELECT id, activa FROM cajas_fisicas WHERE id = $1`, [idNum]);
        if (!caja) {
            throw new Error('La caja física indicada no existe.');
        }
        await runQuery(`UPDATE cajas_fisicas SET activa = 1 WHERE id = $1`, [idNum]);
        return true;
    });
}

async function actualizarPermisoFiscalCajaFisica(cajaFisicaId, habilitado, adminId) {
    if ((await exigirEstacion(cajaFisicaId, adminId))?.multisede) throw denegar();
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede modificar las opciones fiscales de una estación.');
    }
    const idNum = Number(cajaFisicaId);
    if (!Number.isFinite(idNum) || idNum <= 0) {
        throw new Error('ID de caja física inválido.');
    }
    await runQuery(`UPDATE cajas_fisicas SET habilita_respaldo_fiscal = $1 WHERE id = $2`, [habilitado ? 1 : 0, idNum]);
    return true;
}

// ==========================================
// APERTURA DE TURNOS, MULTICAJA Y REAPERTURAS
// ==========================================

async function obtenerCajasAbiertas() {
    const sede = await sedeActual();
    return await allQuery(
        `SELECT c.*,
                ${fechaLocal('c.fecha_apertura')} as fecha_apertura,
                ${fechaLocal('c.fecha_cierre')} as fecha_cierre,
                cf.nombre as caja_fisica_nombre,
                COALESCE(cf.habilita_respaldo_fiscal, 1) as habilita_respaldo_fiscal,
                u.nombre as usuario_nombre,
                u.rol as usuario_rol
         FROM cajas c
         LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
         LEFT JOIN usuarios u ON c.usuario_id = u.id
         WHERE c.estado = 'abierta'
         ${sede ? `AND c.id IN (SELECT turno_id FROM sucursal_turnos WHERE tenant_id = $1 AND sede_id = $2)
             AND ($3::bigint IS NULL OR c.usuario_id = $3)` : ''}
         ORDER BY c.id ASC`, sede ? [sede.tenantId, sede.id, sede.rol === 'user' ? sede.usuarioId : null] : []
    );
}

async function obtenerCajaAbierta(usuarioId = null, cajaFisicaId = null) {
    const sede = cajaFisicaId ? await exigirEstacion(cajaFisicaId) : await sedeActual();
    if (sede) {
        if (sede.rol === 'user' && usuarioId != null && Number(usuarioId) !== sede.usuarioId) throw denegar();
        return (await obtenerCajasAbiertas()).find(c => (!cajaFisicaId || String(c.caja_fisica_id) === String(cajaFisicaId))
            && (!usuarioId || String(c.usuario_id) === String(usuarioId)));
    }
    let sql = `
        SELECT c.*,
               ${fechaLocal('c.fecha_apertura')} as fecha_apertura,
               ${fechaLocal('c.fecha_cierre')} as fecha_cierre,
               cf.nombre as caja_fisica_nombre,
               COALESCE(cf.habilita_respaldo_fiscal, 1) as habilita_respaldo_fiscal,
               u.nombre as usuario_nombre,
               u.rol as usuario_rol
        FROM cajas c
        LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
        LEFT JOIN usuarios u ON c.usuario_id = u.id
        WHERE c.estado = 'abierta'
    `;
    const params = [];
    if (cajaFisicaId) {
        sql += ` AND c.caja_fisica_id = $1`;
        params.push(cajaFisicaId);
    } else if (usuarioId) {
        sql += ` AND c.usuario_id = $1`;
        params.push(usuarioId);
    }
    sql += ` ORDER BY c.id DESC LIMIT 1`;
    return await getQuery(sql, params);
}

async function obtenerHistorialCajas(cajaFisicaId = null) {
    const sede = cajaFisicaId ? await exigirEstacion(cajaFisicaId) : await sedeActual();
    if (sede?.rol === 'user') throw denegar();
    let sql = `
        SELECT c.*,
               ${fechaLocal('c.fecha_apertura')} as fecha_apertura,
               ${fechaLocal('c.fecha_cierre')} as fecha_cierre,
               cf.nombre as caja_fisica_nombre,
               COALESCE(cf.habilita_respaldo_fiscal, 1) as habilita_respaldo_fiscal,
               u.nombre as usuario_nombre,
               u.rol as usuario_rol
        FROM cajas c
        LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
        LEFT JOIN usuarios u ON c.usuario_id = u.id
    `;
    const params = [];
    if (cajaFisicaId) {
        sql += ` WHERE c.caja_fisica_id = $1`;
        params.push(cajaFisicaId);
    }
    if (sede) {
        sql += ` ${params.length ? 'AND' : 'WHERE'} c.id IN (SELECT turno_id FROM sucursal_turnos
            WHERE tenant_id = $${params.length + 1} AND sede_id = $${params.length + 2})`;
        params.push(sede.tenantId, sede.id);
    }
    sql += ` ORDER BY c.id DESC`;
    return await allQuery(sql, params);
}

async function abrirCaja(usuarioId, montoInicial, cajaFisicaId = null) {
    const montoInicialValidado = centavosABolivianos(bolivianosACentavos(montoInicial));

    if (usuarioId === null || usuarioId === undefined || usuarioId === '') {
        throw new Error('El usuario que abre la caja es obligatorio.');
    }

    return await enTransaccion(async () => {
        const usuario = await obtenerUsuarioPorId(usuarioId);
        if (!usuario) {
            throw new Error('Usuario no válido o inactivo.');
        }

        await exigirIncorporacionCompleta();
        await bloquearEstaciones();
        const sede = await sedeActual(usuarioId);
        if (sede) {
            if (cajaFisicaId == null) cajaFisicaId = (await obtenerCajasFisicas(true))[0]?.id;
            if (!cajaFisicaId) throw denegar();
            await exigirEstacion(cajaFisicaId);
        }

        // Resolver caja física asignada
        let cajaFisica = null;
        if (cajaFisicaId) {
            cajaFisica = await getQuery(`SELECT * FROM cajas_fisicas WHERE id = $1 AND activa = 1`, [cajaFisicaId]);
            if (!cajaFisica) {
                throw new Error('La caja física seleccionada no existe o está inactiva.');
            }
        } else {
            cajaFisica = await getQuery(`SELECT * FROM cajas_fisicas WHERE activa = 1 ORDER BY id ASC LIMIT 1`);
            if (!cajaFisica) {
                throw new Error('No hay ninguna caja física activa en el sistema para abrir turno.');
            }
        }

        // Validar que la estación física no tenga ya un turno abierto
        const turnoAbiertoEstacion = await getQuery(
            `SELECT c.id, u.nombre as operador
             FROM cajas c
             LEFT JOIN usuarios u ON c.usuario_id = u.id
             WHERE c.caja_fisica_id = $1 AND c.estado = 'abierta'`,
            [cajaFisica.id]
        );
        if (turnoAbiertoEstacion) {
            if (sede) throw denegar();
            throw new Error(
                `La ${cajaFisica.nombre} ya tiene un turno abierto (Turno #${turnoAbiertoEstacion.id} a cargo de ${turnoAbiertoEstacion.operador || 'otro cajero'}). Debe cerrarse antes de iniciar uno nuevo en esta misma estación.`
            );
        }

        // Validar que el usuario no tenga otro turno abierto en otra caja simultáneamente
        const turnoAbiertoUsuario = await getQuery(
            `SELECT c.id, cf.nombre as caja_nombre
             FROM cajas c
             LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
             WHERE c.usuario_id = $1 AND c.estado = 'abierta'`,
            [usuario.id]
        );
        if (turnoAbiertoUsuario) {
            if (sede) throw denegar();
            throw new Error(
                `El usuario ${usuario.nombre} ya tiene activo el Turno #${turnoAbiertoUsuario.id} en ${turnoAbiertoUsuario.caja_nombre || 'otra caja'}. Debe cerrar su turno anterior antes de abrir uno nuevo.`
            );
        }

        const res = await runQuery(
            `INSERT INTO cajas (caja_fisica_id, usuario_id, monto_inicial, estado) VALUES ($1, $2, $3, 'abierta') RETURNING id`,
            [cajaFisica.id, usuario.id, montoInicialValidado]
        );
        return res.lastID;
    });
}

async function reabrirCajaConPermiso(adminId, cajaId, motivo = 'Revisión administrativa') {
    const sede = await exigirTurno(cajaId, adminId);
    if (!motivo || String(motivo).trim() === '') {
        throw new Error('Debes indicar el motivo de la reapertura de caja.');
    }

    return await enTransaccion(async () => {
        const ejecutor = await obtenerUsuarioPorId(adminId);
        if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
            throw new Error('Permiso denegado: solo el Administrador puede reabrir un turno cerrado.');
        }
        await bloquearEstaciones();

        const caja = await getQuery(`SELECT * FROM cajas WHERE id = $1 FOR NO KEY UPDATE`, [cajaId]);
        if (!caja) throw new Error('Turno de caja no encontrado.');
        if (sede && !await getQuery(`SELECT 1 FROM sucursal_accesos a JOIN usuarios u
            ON u.tenant_id = a.tenant_id AND u.id = a.usuario_id JOIN cajas_fisicas f ON f.id = $4
            WHERE a.tenant_id = $1 AND a.sede_id = $2 AND a.usuario_id = $3 AND a.activo AND u.activo = 1 AND f.activa = 1`,
        [sede.tenantId, sede.id, caja.usuario_id, caja.caja_fisica_id])) throw denegar();
        if (caja.estado === 'abierta') {
            throw new Error(`El Turno #${cajaId} ya se encuentra abierto.`);
        }

        // Verificar si la caja física correspondiente ya tiene otro turno abierto
        const turnoAbierto = await getQuery(
            `SELECT c.id, cf.nombre as caja_nombre
             FROM cajas c
             LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
             WHERE c.caja_fisica_id = $1 AND c.estado = 'abierta'`,
            [caja.caja_fisica_id]
        );
        if (turnoAbierto) {
            throw new Error(
                `No se puede reabrir el Turno #${cajaId}: la estación "${turnoAbierto.caja_nombre || 'Caja'}" ya tiene el Turno #${turnoAbierto.id} abierto actualmente.`
            );
        }

        // Verificar que el cajero titular del turno no tenga otro turno abierto en otra estación
        const turnoAbiertoTitular = await getQuery(
            `SELECT c.id, cf.nombre as caja_nombre
             FROM cajas c
             LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
             WHERE c.usuario_id = $1 AND c.estado = 'abierta'`,
            [caja.usuario_id]
        );
        if (turnoAbiertoTitular) {
            if (sede) throw denegar();
            throw new Error(
                `No se puede reabrir el Turno #${cajaId}: su operador titular ya tiene abierto el Turno #${turnoAbiertoTitular.id} en "${turnoAbiertoTitular.caja_nombre || 'otra estación'}".`
            );
        }

        const numReapertura = (Number(caja.veces_reabierta) || 0) + 1;
        const notaPrevia = `Reapertura #${numReapertura} por ${ejecutor.nombre} (${String(motivo).trim()}) — Arqueo previo: Esperado Bs ${Number(caja.efectivo_esperado || 0).toFixed(2)}, Real Bs ${Number(caja.efectivo_real || 0).toFixed(2)}, Dif: Bs ${Number(caja.diferencia_efectivo || 0).toFixed(2)}`;
        const nuevoHistorial = caja.historial_reaperturas
            ? `${caja.historial_reaperturas} | ${notaPrevia}`
            : notaPrevia;

        await runQuery(`SELECT set_config('app.actor_id', $1, true)`, [String(ejecutor.id)]);
        await runQuery(`SELECT set_config('app.audit_reason', $1, true)`, [String(motivo).trim()]);
        await runQuery(
            `UPDATE cajas
             SET estado = 'abierta',
                 veces_reabierta = $1,
                 historial_reaperturas = $2,
                 efectivo_esperado = NULL,
                 efectivo_real = NULL,
                 diferencia_efectivo = NULL,
                 qr_esperado = 0,
                 qr_real = NULL,
                 diferencia_qr = NULL,
                 fecha_cierre = NULL
             WHERE id = $3`,
            [numReapertura, nuevoHistorial, cajaId]
        );
        return true;
    });
}

// ==========================================
// ARQUEO CIEGO Y CIERRE DE CAJA
// ==========================================

// Las lecturas conservan el respaldo de cabecera para movimientos antiguos.
// El cierre se basa en pagos registrados. Cada movimiento aporta su importe
// y su descuento una sola vez, aunque tenga varias filas de pago.
async function obtenerTotalesTurno(cajaId, fondo, { respaldoCabecera = false } = {}) {
    const fila = await getQuery(
        `WITH por_movimiento AS (
            SELECT m.id, m.monto, m.descuento_total, m.metodo_pago,
                   CASE
                       WHEN m.tipo = 'egreso' THEN 'egreso'
                       WHEN m.categoria_contable = 'aporte_cambio'
                           OR (m.categoria_contable IS NULL AND (LOWER(m.descripcion) LIKE 'inyección%'
                                    OR LOWER(m.descripcion) LIKE '[reposición%')) THEN 'aporte'
                       WHEN m.canal_venta = 'pedidos_ya' OR m.metodo_pago::text = 'pedidos_ya' THEN 'pedidos_ya'
                       WHEN m.canal_venta = 'yango' OR m.metodo_pago::text = 'yango' THEN 'yango'
                       WHEN m.canal_venta = 'mototaxi' THEN 'mototaxi'
                       ELSE 'local'
                   END AS clase,
                   COALESCE(SUM(p.monto) FILTER (WHERE p.metodo_pago = 'efectivo'),
                            CASE WHEN $2 THEN m.monto_efectivo END, 0) AS efectivo,
                   COALESCE(SUM(p.monto) FILTER (WHERE p.metodo_pago = 'qr'),
                            CASE WHEN $2 THEN m.monto_qr END, 0) AS qr,
                   SUM(p.monto) FILTER (WHERE p.metodo_pago = 'pedidos_ya') AS pedidos_ya,
                   SUM(p.monto) FILTER (WHERE p.metodo_pago = 'yango') AS yango
            FROM movimientos m
            LEFT JOIN movimientos_pagos p ON p.movimiento_id = m.id
            WHERE m.caja_id = $1 AND m.estado = 'completado' AND m.tipo IN ('ingreso', 'egreso')
              AND ($2 OR p.movimiento_id IS NOT NULL)
            GROUP BY m.id, m.monto, m.descuento_total, m.metodo_pago, m.tipo, m.categoria_contable,
                     m.descripcion, m.canal_venta, m.monto_efectivo, m.monto_qr
        ), custodia AS (
            SELECT t.importe, t.medio
            FROM por_movimiento m JOIN propinas t ON t.venta_id = m.id
            JOIN cajas c ON c.id = $1
            WHERE (SELECT o.tipo FROM operaciones_propina o
                   WHERE o.venta_id = t.venta_id AND o.desde_apertura <= COALESCE(c.veces_reabierta, 0)
                   ORDER BY o.version DESC LIMIT 1) IS DISTINCT FROM 'liquidar'
        )
        SELECT COALESCE(SUM(efectivo) FILTER (WHERE clase IN ('local', 'mototaxi')), 0)::text AS ventas_efectivo,
               (SELECT COALESCE(SUM(importe), 0)::text FROM custodia WHERE medio = 'efectivo') AS propinas_efectivo,
               (SELECT COALESCE(SUM(importe), 0)::text FROM custodia WHERE medio = 'qr') AS propinas_qr,
               COALESCE(SUM(qr) FILTER (WHERE clase IN ('local', 'mototaxi')), 0)::text AS ventas_qr,
               COALESCE(SUM(monto) FILTER (WHERE clase = 'local'), 0)::text AS ventas_locales,
               COALESCE(SUM(monto) FILTER (WHERE clase = 'mototaxi'), 0)::text AS ventas_mototaxi,
               COALESCE(SUM(COALESCE(pedidos_ya, monto)) FILTER (WHERE clase = 'pedidos_ya'), 0)::text AS ventas_pedidos_ya,
               COALESCE(SUM(COALESCE(yango, monto)) FILTER (WHERE clase = 'yango'), 0)::text AS ventas_yango,
               COALESCE(SUM(efectivo) FILTER (WHERE clase = 'aporte'), 0)::text AS aportes,
               COALESCE(SUM(efectivo) FILTER (WHERE clase = 'egreso'), 0)::text AS egresos_efectivo,
               COALESCE(SUM(qr) FILTER (WHERE clase = 'egreso'), 0)::text AS egresos_qr,
               COALESCE(SUM(monto) FILTER (WHERE clase = 'egreso'), 0)::text AS total_egresos,
               COALESCE(SUM(descuento_total) FILTER (WHERE clase NOT IN ('egreso', 'aporte')), 0)::text AS descuentos,
               COUNT(*) FILTER (WHERE clase NOT IN ('egreso', 'aporte'))::int AS ventas,
               COUNT(*) FILTER (WHERE clase NOT IN ('egreso', 'aporte') AND metodo_pago = 'mixto')::int AS mixtas,
               COUNT(*) FILTER (WHERE clase = 'egreso')::int AS egresos
        FROM por_movimiento`,
        [cajaId, respaldoCabecera]
    );

    // ::text evita que el parser global convierta los NUMERIC antes de validarlos.
    const fondoInicial = bolivianosACentavos(fondo);
    const ventasEfectivo = bolivianosACentavos(fila.ventas_efectivo);
    const ventasQr = bolivianosACentavos(fila.ventas_qr);
    const pedidosYa = bolivianosACentavos(fila.ventas_pedidos_ya);
    const yango = bolivianosACentavos(fila.ventas_yango);
    const ventasApps = sumarCentavos(pedidosYa, yango);
    const aportes = bolivianosACentavos(fila.aportes);
    const ingresosEfectivo = sumarCentavos(ventasEfectivo, aportes);
    const egresosEfectivo = bolivianosACentavos(fila.egresos_efectivo);
    const egresosQr = bolivianosACentavos(fila.egresos_qr);
    const propinasEfectivo = bolivianosACentavos(fila.propinas_efectivo);
    const propinasQr = bolivianosACentavos(fila.propinas_qr);

    return {
        fondoInicial, ventasEfectivo, ventasQr, pedidosYa, yango, ventasApps,
        aportes, ingresosEfectivo, egresosEfectivo, egresosQr,
        propinasEfectivo, propinasQr,
        efectivoEsperado: sumarCentavos(restarCentavos(sumarCentavos(fondoInicial, ingresosEfectivo), egresosEfectivo), propinasEfectivo),
        qrEsperado: sumarCentavos(restarCentavos(ventasQr, egresosQr), propinasQr),
        totalVentas: sumarCentavos(sumarCentavos(ventasEfectivo, ventasQr), ventasApps),
        ventasLocales: bolivianosACentavos(fila.ventas_locales),
        ventasMototaxi: bolivianosACentavos(fila.ventas_mototaxi),
        totalEgresos: bolivianosACentavos(fila.total_egresos),
        descuentos: bolivianosACentavos(fila.descuentos),
        cantidadVentas: fila.ventas,
        cantidadVentasMixtas: fila.mixtas,
        cantidadEgresos: fila.egresos
    };
}

async function cerrarCaja(
    cajaId, efectivoRealFisico, usuarioId = null, qrRealConciliado = null, observacionesCierre = '',
    { notificarCierre = false } = {}
) {
    const efectivoContado = bolivianosACentavos(efectivoRealFisico);
    if ((await exigirTurno(cajaId, usuarioId))?.multisede && notificarCierre) throw denegar();
    const qrContado = qrRealConciliado == null || qrRealConciliado === ''
        ? null
        : bolivianosACentavos(qrRealConciliado);

    if (usuarioId === null || usuarioId === undefined || usuarioId === '') {
        throw new Error('El usuario que cierra la caja es obligatorio.');
    }

    return await enTransaccion(async () => {
        const ejecutor = await obtenerUsuarioPorId(usuarioId);
        if (!ejecutor) {
            throw new Error('El usuario que intenta cerrar la caja no existe o está inactivo.');
        }

        const caja = await getQuery(
            `SELECT usuario_id, estado, veces_reabierta, monto_inicial::text AS monto_inicial
             FROM cajas WHERE id = $1 FOR NO KEY UPDATE`,
            [cajaId]
        );
        if (!caja) throw new Error('Caja no encontrada.');
        if (caja.estado !== 'abierta') throw new Error('Esta caja ya fue cerrada.');

        if (Number(caja.usuario_id) !== Number(ejecutor.id) && !esRolAdministrativo(ejecutor.rol)) {
            throw new Error('Permiso denegado: solo el cajero titular de la caja o un Administrador puede cerrarla.');
        }

        // Abrir una cuenta toma el mismo bloqueo de turno antes de ocupar la mesa.
        if (await getQuery('SELECT 1 FROM cuentas_mesa WHERE caja_id = $1 AND venta_id IS NULL LIMIT 1', [cajaId])) {
            throw Object.assign(new Error('Hay cuentas de mesa abiertas en el turno. Confirma sus ventas antes de cerrar.'), { status: 409 });
        }

        const totales = await obtenerTotalesTurno(cajaId, caja.monto_inicial);
        const efectivoEsperado = centavosABolivianos(totales.efectivoEsperado);
        const qrEsperado = centavosABolivianos(totales.qrEsperado);
        const efectivoRealValidado = centavosABolivianos(efectivoContado);
        const qrRealValidado = qrContado === null ? null : centavosABolivianos(qrContado);
        const diferenciaEfectivo = centavosABolivianos(restarCentavos(efectivoContado, totales.efectivoEsperado));
        const diferenciaQr = qrContado === null ? null : centavosABolivianos(restarCentavos(qrContado, totales.qrEsperado));

        const motivoDiferencia = String(observacionesCierre || '').trim() || null;
        if ((diferenciaEfectivo !== 0 || (diferenciaQr !== null && diferenciaQr !== 0)) && !motivoDiferencia) {
            throw new Error('Debes indicar el motivo del faltante o sobrante en las observaciones del cierre.');
        }
        await runQuery(`SELECT set_config('app.actor_id', $1, true)`, [String(ejecutor.id)]);
        await runQuery(
            `UPDATE cajas
             SET estado = 'cerrada',
                 efectivo_esperado = $1,
                 efectivo_real = $2,
                 qr_esperado = $3,
                 qr_real = $4,
                 diferencia_efectivo = $5,
                 diferencia_qr = $6,
                 observaciones_cierre = $7,
                 fecha_cierre = CURRENT_TIMESTAMP,
                 motivo_diferencia = $9
             WHERE id = $8`,
            [
                efectivoEsperado,
                efectivoRealValidado,
                qrEsperado,
                qrRealValidado,
                diferenciaEfectivo,
                diferenciaQr,
                String(observacionesCierre || '').trim(),
                cajaId,
                motivoDiferencia
            ]
        );

        if (notificarCierre) {
            // El mismo cliente ve el arqueo recién escrito y mantiene bloqueada la reapertura.
            const cierre = await obtenerDatosCierreParaNotificacion(cajaId);
            const excel = await obtenerDatosReporteExcel(cajaId, {
                usuarioGenerador: cierre.caja.cajero_nombre || 'Sistema Cierre'
            });
            await encolarCorreoCierre(cajaId, Number(caja.veces_reabierta || 0), { cierre, excel });
        }

        return {
            cajaId,
            fondoInicial: centavosABolivianos(totales.fondoInicial),
            ventasEfectivo: centavosABolivianos(totales.ventasEfectivo),
            reposicionesEfectivo: centavosABolivianos(totales.aportes),
            ingresosEfectivo: centavosABolivianos(totales.ingresosEfectivo),
            propinasEfectivo: centavosABolivianos(totales.propinasEfectivo),
            propinasQr: centavosABolivianos(totales.propinasQr),
            egresosEfectivo: centavosABolivianos(totales.egresosEfectivo),
            efectivoEsperado,
            efectivoReal: efectivoRealValidado,
            diferenciaEfectivo,
            ingresosQR: centavosABolivianos(totales.ventasQr),
            egresosQR: centavosABolivianos(totales.egresosQr),
            qrEsperado,
            qrReal: qrRealValidado,
            diferenciaQr,
            ventas_pedidos_ya: centavosABolivianos(totales.pedidosYa),
            ventas_yango: centavosABolivianos(totales.yango),
            ventas_apps_total: centavosABolivianos(totales.ventasApps),
            ventasTotalesTurno: centavosABolivianos(totales.totalVentas)
        };
    });
}

async function obtenerResumenCaja(cajaId) {
    await exigirTurno(cajaId);
    const registro = await getQuery(
        `SELECT c.*, c.monto_inicial::text AS fondo_exacto,
                ${fechaLocal('c.fecha_apertura')} as fecha_apertura,
                ${fechaLocal('c.fecha_cierre')} as fecha_cierre,
                COALESCE(cf.nombre, 'Caja Principal') as caja_fisica_nombre,
                COALESCE(cf.habilita_respaldo_fiscal, 1) as habilita_respaldo_fiscal,
                COALESCE(u.nombre, '—') as usuario_nombre,
                COALESCE(u.rol, 'user') as usuario_rol
         FROM cajas c
         LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
         LEFT JOIN usuarios u ON c.usuario_id = u.id
         WHERE c.id = $1`,
        [cajaId]
    );
    if (!registro) throw new Error('Caja no encontrada.');
    const { fondo_exacto, ...caja } = registro;
    const totales = await obtenerTotalesTurno(cajaId, fondo_exacto, { respaldoCabecera: true });
    const fondoInicial = centavosABolivianos(totales.fondoInicial);

    return {
        cajaId: caja.id,
        caja,
        estado: caja.estado,
        fondo_inicial: fondoInicial,
        monto_inicial: fondoInicial,
        ventas_efectivo: centavosABolivianos(totales.ventasEfectivo),
        ventas_qr: centavosABolivianos(totales.ventasQr),
        ventas_pedidos_ya: centavosABolivianos(totales.pedidosYa),
        ventas_yango: centavosABolivianos(totales.yango),
        ventas_apps_total: centavosABolivianos(totales.ventasApps),
        ventas_locales: centavosABolivianos(totales.ventasLocales),
        ventas_mototaxi: centavosABolivianos(totales.ventasMototaxi),
        reposiciones_efectivo: centavosABolivianos(totales.aportes),
        ingresos_efectivo: centavosABolivianos(totales.ingresosEfectivo),
        propinas_efectivo: centavosABolivianos(totales.propinasEfectivo),
        propinas_qr: centavosABolivianos(totales.propinasQr),
        egresos_efectivo: centavosABolivianos(totales.egresosEfectivo),
        egresos_qr: centavosABolivianos(totales.egresosQr),
        total_egresos: centavosABolivianos(totales.totalEgresos),
        efectivo_esperado: centavosABolivianos(totales.efectivoEsperado),
        efectivo_real: caja.efectivo_real,
        diferencia_efectivo: caja.diferencia_efectivo,
        qr_esperado: centavosABolivianos(totales.qrEsperado),
        qr_real: caja.qr_real,
        diferencia_qr: caja.diferencia_qr,
        total_ventas: centavosABolivianos(totales.totalVentas),
        total_descuentos: centavosABolivianos(totales.descuentos),
        cantidad_ventas: totales.cantidadVentas,
        cantidad_egresos: totales.cantidadEgresos
    };
}

async function obtenerDatosCierreParaNotificacion(cajaId) {
    if ((await exigirTurno(cajaId))?.multisede) throw denegar();
    const registro = await getQuery(
        `SELECT c.id, c.monto_inicial, c.monto_inicial::text AS fondo_exacto, c.efectivo_esperado, c.efectivo_real,
                c.diferencia_efectivo, c.qr_esperado, c.qr_real, c.diferencia_qr, c.veces_reabierta,
                COALESCE(c.observaciones_cierre, '') as observaciones_cierre,
                ${fechaLocal('c.fecha_apertura')} as fecha_apertura,
                ${fechaLocal('c.fecha_cierre')} as fecha_cierre,
                c.estado,
                COALESCE(cf.nombre, 'Caja Principal') as caja_nombre,
                COALESCE(u.nombre, '—') as cajero_nombre,
                COALESCE(u.nombre, '—') as cajero_usuario
         FROM cajas c
         LEFT JOIN cajas_fisicas cf ON c.caja_fisica_id = cf.id
         LEFT JOIN usuarios u ON c.usuario_id = u.id
         WHERE c.id = $1`,
        [cajaId]
    );
    if (!registro) return null;
    const { fondo_exacto, ...caja } = registro;
    const negocio = await obtenerConfiguracionNegocio();
    const totales = await obtenerTotalesTurno(cajaId, fondo_exacto, { respaldoCabecera: true });

    return {
        caja,
        negocio,
        metricas: {
            fondoInicial: centavosABolivianos(totales.fondoInicial),
            totalVentas: centavosABolivianos(totales.totalVentas),
            totalVentasEfectivo: centavosABolivianos(totales.ventasEfectivo),
            totalVentasQR: centavosABolivianos(totales.ventasQr),
            propinasEfectivo: centavosABolivianos(totales.propinasEfectivo),
            propinasQr: centavosABolivianos(totales.propinasQr),
            ventas_pedidos_ya: centavosABolivianos(totales.pedidosYa),
            ventas_yango: centavosABolivianos(totales.yango),
            ventas_apps_total: centavosABolivianos(totales.ventasApps),
            totalDescuentos: centavosABolivianos(totales.descuentos),
            totalInyeccionSencillo: centavosABolivianos(totales.aportes),
            totalEgresosEfectivo: centavosABolivianos(totales.egresosEfectivo),
            totalEgresosQR: centavosABolivianos(totales.egresosQr),
            totalEgresos: centavosABolivianos(totales.totalEgresos),
            efectivoEsperado: caja.efectivo_esperado ?? 0,
            efectivoReal: caja.efectivo_real ?? 0,
            diferenciaEfectivo: caja.diferencia_efectivo ?? 0,
            qrEsperado: caja.qr_esperado ?? 0,
            qrReal: caja.qr_real,
            diferenciaQr: caja.diferencia_qr,
            observacionesCierre: caja.observaciones_cierre || '',
            cantidadVentas: totales.cantidadVentas,
            cantidadVentasMixtas: totales.cantidadVentasMixtas,
            cantidadEgresos: totales.cantidadEgresos
        }
    };
}

module.exports = {
    bloquearEstaciones,
    obtenerCajasFisicas,
    crearCajaFisica,
    desactivarCajaFisica,
    reactivarCajaFisica,
    actualizarPermisoFiscalCajaFisica,
    obtenerCajasAbiertas,
    obtenerCajaAbierta,
    obtenerHistorialCajas,
    abrirCaja,
    reabrirCajaConPermiso,
    cerrarCaja,
    obtenerResumenCaja,
    obtenerDatosCierreParaNotificacion
};
