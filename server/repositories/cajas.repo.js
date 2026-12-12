/**
 * server/repositories/cajas.repo.js
 * Repositorio para estaciones de caja físicas, turnos de operación, arqueo ciego,
 * reaperturas auditadas y métricas de cierre de caja.
 * Usa transacciones y consultas parametrizadas.
 */

const { runQuery, getQuery, allQuery, enTransaccion, redondear2, numeroNoNegativo } = require('./db');
const { obtenerUsuarioPorId, esRolAdministrativo } = require('./auth.repo');
const { obtenerConfiguracionNegocio } = require('./configuracion.repo');
const { obtenerDatosReporteExcel } = require('./reportes.repo');
const { encolarCorreoCierre } = require('./correos-cierre.repo');

const fechaLocal = (columna) => `TO_CHAR(${columna} AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD HH24:MI:SS')`;

async function bloquearEstaciones() {
    // Las altas, bajas y aperturas comparten las reglas de estación y titular.
    await runQuery('LOCK TABLE cajas_fisicas IN SHARE ROW EXCLUSIVE MODE');
}

// ==========================================
// ESTACIONES DE CAJA FÍSICA
// ==========================================

async function obtenerCajasFisicas(soloActivas = false) {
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
        return res.lastID;
    });
}

async function desactivarCajaFisica(cajaFisicaId, adminId) {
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
        const conteoActivas = await getQuery(`SELECT COUNT(*) as total FROM cajas_fisicas WHERE activa = 1`);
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
         ORDER BY c.id ASC`
    );
}

async function obtenerCajaAbierta(usuarioId = null, cajaFisicaId = null) {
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
    sql += ` ORDER BY c.id DESC`;
    return await allQuery(sql, params);
}

async function abrirCaja(usuarioId, montoInicial, cajaFisicaId = null) {
    const montoInicialValidado = redondear2(numeroNoNegativo(montoInicial, 'El monto inicial'));

    if (usuarioId === null || usuarioId === undefined || usuarioId === '') {
        throw new Error('El usuario que abre la caja es obligatorio.');
    }

    return await enTransaccion(async () => {
        const usuario = await obtenerUsuarioPorId(usuarioId);
        if (!usuario) {
            throw new Error('Usuario no válido o inactivo.');
        }

        await bloquearEstaciones();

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

async function cerrarCaja(
    cajaId, efectivoRealFisico, usuarioId = null, qrRealConciliado = null, observacionesCierre = '',
    { notificarCierre = false } = {}
) {
    const efectivoRealValidado = redondear2(numeroNoNegativo(efectivoRealFisico, 'El efectivo real físico'));
    const tieneQrReal = qrRealConciliado !== null && qrRealConciliado !== undefined && qrRealConciliado !== '';
    const qrRealValidado = tieneQrReal ? redondear2(numeroNoNegativo(qrRealConciliado, 'El monto QR conciliado')) : null;

    if (usuarioId === null || usuarioId === undefined || usuarioId === '') {
        throw new Error('El usuario que cierra la caja es obligatorio.');
    }

    return await enTransaccion(async () => {
        const ejecutor = await obtenerUsuarioPorId(usuarioId);
        if (!ejecutor) {
            throw new Error('El usuario que intenta cerrar la caja no existe o está inactivo.');
        }

        const caja = await getQuery(`SELECT * FROM cajas WHERE id = $1 FOR NO KEY UPDATE`, [cajaId]);
        if (!caja) throw new Error('Caja no encontrada.');
        if (caja.estado !== 'abierta') throw new Error('Esta caja ya fue cerrada.');

        if (Number(caja.usuario_id) !== Number(ejecutor.id) && !esRolAdministrativo(ejecutor.rol)) {
            throw new Error('Permiso denegado: solo el cajero titular de la caja o un Administrador puede cerrarla.');
        }

        // Fuente de verdad del dinero: tabla movimientos_pagos vinculada a movimientos completados
        const resumen = await allQuery(
            `SELECT
                m.tipo,
                COALESCE(m.canal_venta, 'local') as canal_venta,
                m.metodo_pago,
                COALESCE(m.categoria_contable, CASE WHEN m.tipo = 'egreso' THEN 'gasto_operativo' ELSE 'venta' END) as cat,
                COALESCE(SUM(CASE WHEN mp.metodo_pago = 'efectivo' THEN mp.monto ELSE 0 END), 0) as total_efectivo,
                COALESCE(SUM(CASE WHEN mp.metodo_pago = 'qr' THEN mp.monto ELSE 0 END), 0) as total_qr,
                COALESCE(SUM(CASE WHEN mp.metodo_pago = 'pedidos_ya' THEN mp.monto ELSE 0 END), 0) as total_pedidos_ya,
                COALESCE(SUM(CASE WHEN mp.metodo_pago = 'yango' THEN mp.monto ELSE 0 END), 0) as total_yango,
                COALESCE(SUM(m.monto), 0) as monto_grupo
             FROM movimientos m
             INNER JOIN movimientos_pagos mp ON mp.movimiento_id = m.id
             WHERE m.caja_id = $1 AND m.estado = 'completado'
             GROUP BY m.tipo, canal_venta, m.metodo_pago, cat`,
            [cajaId]
        );

        let ventasEfectivo = 0;
        let reposicionesEfectivo = 0;
        let egresosEfectivo = 0;
        let ingresosQR = 0;
        let egresosQR = 0;
        let ventasPedidosYa = 0;
        let ventasYango = 0;

        for (const fila of resumen) {
            const canal = fila.canal_venta || 'local';
            if (fila.tipo === 'ingreso') {
                if (fila.cat === 'aporte_cambio') {
                    reposicionesEfectivo = redondear2(reposicionesEfectivo + fila.total_efectivo);
                } else if (canal === 'pedidos_ya' || fila.metodo_pago === 'pedidos_ya') {
                    ventasPedidosYa = redondear2(ventasPedidosYa + (fila.total_pedidos_ya > 0 ? fila.total_pedidos_ya : fila.monto_grupo));
                } else if (canal === 'yango' || fila.metodo_pago === 'yango') {
                    ventasYango = redondear2(ventasYango + (fila.total_yango > 0 ? fila.total_yango : fila.monto_grupo));
                } else {
                    // Ventas físicas locales o mototaxi que impactan arqueo de efectivo o QR
                    ventasEfectivo = redondear2(ventasEfectivo + fila.total_efectivo);
                    ingresosQR = redondear2(ingresosQR + fila.total_qr);
                }
            } else if (fila.tipo === 'egreso') {
                egresosEfectivo = redondear2(egresosEfectivo + fila.total_efectivo);
                egresosQR = redondear2(egresosQR + fila.total_qr);
            }
        }

        const ventasAppsTotal = redondear2(ventasPedidosYa + ventasYango);
        const ingresosEfectivo = redondear2(ventasEfectivo + reposicionesEfectivo);
        const fondoInicial = redondear2(caja.monto_inicial);
        const efectivoEsperado = redondear2(fondoInicial + ingresosEfectivo - egresosEfectivo);
        const qrEsperado = redondear2(ingresosQR - egresosQR);
        const diferenciaEfectivo = redondear2(efectivoRealValidado - efectivoEsperado);
        const diferenciaQr = qrRealValidado !== null ? redondear2(qrRealValidado - qrEsperado) : null;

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
            fondoInicial,
            ventasEfectivo,
            reposicionesEfectivo,
            ingresosEfectivo,
            egresosEfectivo,
            efectivoEsperado,
            efectivoReal: efectivoRealValidado,
            diferenciaEfectivo,
            ingresosQR,
            egresosQR,
            qrEsperado,
            qrReal: qrRealValidado,
            diferenciaQr,
            ventas_pedidos_ya: ventasPedidosYa,
            ventas_yango: ventasYango,
            ventas_apps_total: ventasAppsTotal,
            ventasTotalesTurno: redondear2(ventasEfectivo + ingresosQR + ventasAppsTotal)
        };
    });
}

async function obtenerResumenCaja(cajaId) {
    const caja = await getQuery(
        `SELECT c.*,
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
    if (!caja) throw new Error('Caja no encontrada.');

    const movimientos = await allQuery(
        `SELECT m.id, m.tipo, m.categoria_contable, m.metodo_pago, m.monto,
                COALESCE(m.canal_venta, 'local') as canal_venta,
                COALESCE(m.descuento_total, 0) as descuento_total,
                m.monto_efectivo, m.monto_qr,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'efectivo'), m.monto_efectivo, 0) as pagado_efectivo,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'qr'), m.monto_qr, 0) as pagado_qr,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'pedidos_ya'), 0) as pagado_pedidos_ya,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'yango'), 0) as pagado_yango,
                m.descripcion, ${fechaLocal('m.fecha_hora')} as fecha_hora
         FROM movimientos m
         WHERE m.caja_id = $1 AND m.estado = 'completado'
         ORDER BY m.id ASC`,
        [cajaId]
    );

    let ventasEfectivo = 0;
    let ventasQr = 0;
    let ventasPedidosYa = 0;
    let ventasYango = 0;
    let ventasLocales = 0;
    let ventasMototaxi = 0;
    let reposicionesEfectivo = 0;
    let egresosEfectivo = 0;
    let egresosQr = 0;
    let totalEgresos = 0;
    let totalDescuentos = 0;
    let cantidadVentas = 0;
    let cantidadEgresos = 0;

    for (const m of movimientos) {
        const monto = Number(m.monto || 0);
        const ef = Number(m.pagado_efectivo || 0);
        const qr = Number(m.pagado_qr || 0);
        const canal = m.canal_venta || 'local';

        if (m.tipo === 'ingreso') {
            const desc = (m.descripcion || '').toLowerCase();
            const esAporteCambio = m.categoria_contable === 'aporte_cambio'
                || desc.startsWith('inyección')
                || desc.startsWith('[reposición');

            if (esAporteCambio) {
                reposicionesEfectivo = redondear2(reposicionesEfectivo + ef);
            } else {
                cantidadVentas++;
                totalDescuentos = redondear2(totalDescuentos + Number(m.descuento_total || 0));

                if (canal === 'pedidos_ya' || m.metodo_pago === 'pedidos_ya') {
                    ventasPedidosYa = redondear2(ventasPedidosYa + monto);
                } else if (canal === 'yango' || m.metodo_pago === 'yango') {
                    ventasYango = redondear2(ventasYango + monto);
                } else if (canal === 'mototaxi') {
                    ventasMototaxi = redondear2(ventasMototaxi + monto);
                    ventasEfectivo = redondear2(ventasEfectivo + ef);
                    ventasQr = redondear2(ventasQr + qr);
                } else {
                    ventasLocales = redondear2(ventasLocales + monto);
                    ventasEfectivo = redondear2(ventasEfectivo + ef);
                    ventasQr = redondear2(ventasQr + qr);
                }
            }
        } else if (m.tipo === 'egreso') {
            cantidadEgresos++;
            egresosEfectivo = redondear2(egresosEfectivo + ef);
            egresosQr = redondear2(egresosQr + qr);
            totalEgresos = redondear2(totalEgresos + monto);
        }
    }

    const ventasAppsTotal = redondear2(ventasPedidosYa + ventasYango);
    const fondoInicial = redondear2(caja.monto_inicial || 0);
    const ingresosEfectivo = redondear2(ventasEfectivo + reposicionesEfectivo);
    const efectivoEsperado = redondear2(fondoInicial + ingresosEfectivo - egresosEfectivo);
    const qrEsperado = redondear2(ventasQr - egresosQr);

    return {
        cajaId: caja.id,
        caja,
        estado: caja.estado,
        fondo_inicial: fondoInicial,
        monto_inicial: fondoInicial,
        ventas_efectivo: ventasEfectivo,
        ventas_qr: ventasQr,
        ventas_pedidos_ya: ventasPedidosYa,
        ventas_yango: ventasYango,
        ventas_apps_total: ventasAppsTotal,
        ventas_locales: ventasLocales,
        ventas_mototaxi: ventasMototaxi,
        reposiciones_efectivo: reposicionesEfectivo,
        ingresos_efectivo: ingresosEfectivo,
        egresos_efectivo: egresosEfectivo,
        egresos_qr: egresosQr,
        total_egresos: totalEgresos,
        efectivo_esperado: efectivoEsperado,
        efectivo_real: caja.efectivo_real !== null ? Number(caja.efectivo_real) : null,
        diferencia_efectivo: caja.diferencia_efectivo !== null ? Number(caja.diferencia_efectivo) : null,
        qr_esperado: qrEsperado,
        qr_real: caja.qr_real !== null ? Number(caja.qr_real) : null,
        diferencia_qr: caja.diferencia_qr !== null ? Number(caja.diferencia_qr) : null,
        total_ventas: redondear2(ventasEfectivo + ventasQr + ventasAppsTotal),
        total_descuentos: totalDescuentos,
        cantidad_ventas: cantidadVentas,
        cantidad_egresos: cantidadEgresos
    };
}

async function obtenerDatosCierreParaNotificacion(cajaId) {
    const caja = await getQuery(
        `SELECT c.id, c.monto_inicial, c.efectivo_esperado, c.efectivo_real,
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
    if (!caja) return null;

    const negocio = await obtenerConfiguracionNegocio();

    const movimientos = await allQuery(
        `SELECT m.id, m.tipo, m.categoria_contable, m.metodo_pago, m.monto,
                COALESCE(m.canal_venta, 'local') as canal_venta,
                COALESCE(m.descuento_total, 0) as descuento_total,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'efectivo'), m.monto_efectivo, 0) as pagado_efectivo,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'qr'), m.monto_qr, 0) as pagado_qr,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'pedidos_ya'), 0) as pagado_pedidos_ya,
                COALESCE((SELECT SUM(mp.monto) FROM movimientos_pagos mp WHERE mp.movimiento_id = m.id AND mp.metodo_pago = 'yango'), 0) as pagado_yango,
                m.descripcion, ${fechaLocal('m.fecha_hora')} as fecha_hora
         FROM movimientos m
         WHERE m.caja_id = $1 AND m.estado = 'completado'
         ORDER BY m.id ASC`,
        [cajaId]
    );

    let totalVentasEfectivo = 0;
    let totalVentasQR = 0;
    let totalVentasPedidosYa = 0;
    let totalVentasYango = 0;
    let totalDescuentos = 0;
    let totalInyeccionSencillo = 0;
    let totalEgresosEfectivo = 0;
    let totalEgresosQR = 0;
    let totalEgresos = 0;
    let cantidadVentas = 0;
    let cantidadVentasMixtas = 0;
    let cantidadEgresos = 0;

    for (const m of movimientos) {
        const monto = Number(m.monto || 0);
        const ef = Number(m.pagado_efectivo || 0);
        const qr = Number(m.pagado_qr || 0);
        const canal = m.canal_venta || 'local';

        if (m.tipo === 'ingreso') {
            const desc = (m.descripcion || '').toLowerCase();
            const esAporteCambio = m.categoria_contable === 'aporte_cambio'
                || desc.startsWith('inyección')
                || desc.startsWith('[reposición');
            if (esAporteCambio) {
                totalInyeccionSencillo = redondear2(totalInyeccionSencillo + ef);
            } else {
                cantidadVentas++;
                if (m.metodo_pago === 'mixto') cantidadVentasMixtas++;
                totalDescuentos = redondear2(totalDescuentos + Number(m.descuento_total || 0));

                if (canal === 'pedidos_ya' || m.metodo_pago === 'pedidos_ya') {
                    totalVentasPedidosYa = redondear2(totalVentasPedidosYa + monto);
                } else if (canal === 'yango' || m.metodo_pago === 'yango') {
                    totalVentasYango = redondear2(totalVentasYango + monto);
                } else {
                    totalVentasEfectivo = redondear2(totalVentasEfectivo + ef);
                    totalVentasQR = redondear2(totalVentasQR + qr);
                }
            }
        } else if (m.tipo === 'egreso') {
            cantidadEgresos++;
            totalEgresosEfectivo = redondear2(totalEgresosEfectivo + ef);
            totalEgresosQR = redondear2(totalEgresosQR + qr);
            totalEgresos = redondear2(totalEgresos + monto);
        }
    }

    const totalVentasApps = redondear2(totalVentasPedidosYa + totalVentasYango);

    return {
        caja,
        negocio,
        metricas: {
            fondoInicial: Number(caja.monto_inicial || 0),
            totalVentas: redondear2(totalVentasEfectivo + totalVentasQR + totalVentasApps),
            totalVentasEfectivo: redondear2(totalVentasEfectivo),
            totalVentasQR: redondear2(totalVentasQR),
            ventas_pedidos_ya: totalVentasPedidosYa,
            ventas_yango: totalVentasYango,
            ventas_apps_total: totalVentasApps,
            totalDescuentos: redondear2(totalDescuentos),
            totalInyeccionSencillo: redondear2(totalInyeccionSencillo),
            totalEgresosEfectivo: redondear2(totalEgresosEfectivo),
            totalEgresosQR: redondear2(totalEgresosQR),
            totalEgresos: redondear2(totalEgresos),
            efectivoEsperado: caja.efectivo_esperado !== null ? Number(caja.efectivo_esperado) : 0,
            efectivoReal: caja.efectivo_real !== null ? Number(caja.efectivo_real) : 0,
            diferenciaEfectivo: caja.diferencia_efectivo !== null ? Number(caja.diferencia_efectivo) : 0,
            qrEsperado: Number(caja.qr_esperado || 0),
            qrReal: caja.qr_real !== null && caja.qr_real !== undefined ? Number(caja.qr_real) : null,
            diferenciaQr: caja.diferencia_qr !== null && caja.diferencia_qr !== undefined ? Number(caja.diferencia_qr) : null,
            observacionesCierre: caja.observaciones_cierre || '',
            cantidadVentas,
            cantidadVentasMixtas,
            cantidadEgresos
        }
    };
}

module.exports = {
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
