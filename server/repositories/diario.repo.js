const { randomUUID } = require('node:crypto');
const { exigirSedeUnica } = require('./sucursales.repo');
const { isDeepStrictEqual } = require('node:util');
const { getQuery, allQuery, runQuery, enTransaccion } = require('./db');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { listarDestinatariosNotificaciones } = require('./notificaciones.repo');
const {
    calendarioDiario, fechaCerrada, resumirDia, esBuzonIndividual, errorDiario, validarProgramacion
} = require('../domain/diario');

async function autorizar(usuario, escritura = false) {
    await exigirSedeUnica();
    const { tenantId } = exigirContextoTenant();
    if (usuario?.tenantId !== tenantId || !await getQuery(`
        SELECT 1 FROM usuarios WHERE tenant_id = $1 AND id = $2
          AND activo = 1 AND rol IN ('propietario', 'developer')
        ${escritura ? 'FOR SHARE' : ''}
    `, [tenantId, usuario.id])) {
        throw errorDiario('Sin permiso para administrar el correo diario.', 403);
    }
}

async function destinatariosVigentes() {
    const unicos = new Map();
    for (const { id, email } of await listarDestinatariosNotificaciones(true)) {
        const buzon = email?.trim().toLowerCase();
        if (esBuzonIndividual(buzon) && !unicos.has(buzon)) unicos.set(buzon, id);
    }
    return unicos;
}

async function calcularResumen(fecha) {
    const { tenantId } = exigirContextoTenant();
    // Un único corte SQL. Ni el detalle ni un pago mixto multiplican la cabecera.
    const filas = await allQuery(`
        WITH comercial AS (
            SELECT m.id, m.caja_id, m.tipo = 'egreso' AS devolucion, m.monto,
                   COALESCE(sum(p.monto), 0) AS pagado,
                   sum(p.monto) FILTER (WHERE p.metodo_pago = 'efectivo') AS efectivo,
                   sum(p.monto) FILTER (WHERE p.metodo_pago = 'qr') AS qr,
                   sum(p.monto) FILTER (WHERE p.metodo_pago = 'pedidos_ya') AS pedidos_ya,
                   sum(p.monto) FILTER (WHERE p.metodo_pago = 'yango') AS yango,
                   m.monto <> round(m.monto, 2) OR m.monto < 0
                       OR bool_or(p.monto <> round(p.monto, 2)) AS impreciso
            FROM movimientos m
            JOIN usuarios u ON u.id = m.usuario_id AND u.tenant_id = $2
            LEFT JOIN movimientos_pagos p ON p.movimiento_id = m.id
            WHERE m.estado = 'completado'
              AND m.fecha_hora >= ($1::date::timestamp AT TIME ZONE 'America/La_Paz')
              AND m.fecha_hora < (($1::date + 1)::timestamp AT TIME ZONE 'America/La_Paz')
              AND ((m.tipo = 'ingreso' AND m.categoria_contable = 'venta'
                    AND EXISTS (SELECT 1 FROM detalle_movimientos d WHERE d.movimiento_id = m.id))
                OR (m.tipo = 'egreso' AND m.categoria_contable = 'devolucion'
                    AND EXISTS (SELECT 1 FROM devoluciones d WHERE d.movimiento_id = m.id)))
            GROUP BY m.id
        )
        SELECT devolucion, count(*)::int AS cantidad, sum(monto)::text AS total,
               (SELECT count(DISTINCT caja_id)::int FROM comercial) AS turnos,
               count(*) FILTER (WHERE monto <> pagado)::int AS sin_conciliar,
               bool_or(impreciso) AS impreciso,
               COALESCE(sum(efectivo), 0)::text AS efectivo, COALESCE(sum(qr), 0)::text AS qr,
               COALESCE(sum(pedidos_ya), 0)::text AS pedidos_ya, COALESCE(sum(yango), 0)::text AS yango
        FROM comercial GROUP BY devolucion
    `, [fecha, tenantId]);
    return resumirDia(filas);
}

async function guardarProgramacion(usuario, datos) {
    const { tenantId } = exigirContextoTenant();
    return enTransaccion(async () => {
        await autorizar(usuario, true);
        const { activo, hora } = validarProgramacion(datos);
        return getQuery(`
            INSERT INTO programacion_diario (tenant_id, activo, hora, usuario_id)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (tenant_id) DO UPDATE
            SET activo = excluded.activo, hora = excluded.hora, usuario_id = excluded.usuario_id
            RETURNING activo, hora
        `, [tenantId, activo, hora, usuario.id]);
    });
}

async function configuracion(bloquear = false) {
    const { tenantId } = exigirContextoTenant();
    return await getQuery(`
        SELECT activo, hora FROM programacion_diario WHERE tenant_id = $1 ${bloquear ? 'FOR UPDATE' : ''}
    `, [tenantId]) || { activo: false, hora: '00:00' };
}

function ultimaVersion(fecha) {
    const { tenantId } = exigirContextoTenant();
    return getQuery(`
        SELECT version, resumen, generado_en FROM reportes_diarios
        WHERE tenant_id = $1 AND fecha = $2 ORDER BY version DESC LIMIT 1
    `, [tenantId, fecha]);
}

async function vistaPrevia(fecha, ahora) {
    await exigirSedeUnica();
    // Estado y versión deben venir de la misma instantánea incluso durante una corrección.
    if (exigirContextoTenant().client) return leerVista(fecha, ahora);
    return enTransaccion(async () => {
        await runQuery('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        return leerVista(fecha, ahora);
    });
}

async function leerVista(fecha, ahora) {
    const { tenantId } = exigirContextoTenant();
    const calendario = calendarioDiario(ahora);
    const dia = fechaCerrada(fecha === undefined ? calendario.ayer : fecha, calendario);
    const programacion = await configuracion();
    const resumen = await calcularResumen(dia);
    const destinatarios = await destinatariosVigentes();
    const ultima = await ultimaVersion(dia);
    const envios = await allQuery(`
        SELECT version, destinatario_id AS "destinatarioId", estado, intentos,
               enviado_en AS "enviadoEn",
               CASE WHEN estado IN ('pendiente','reservado','enviando','fallido') THEN disponible_en END AS "disponibleEn"
        FROM envios_diarios WHERE tenant_id = $1 AND fecha = $2 ORDER BY version, destinatario_id
    `, [tenantId, dia]);
    return {
        fecha: dia, zona: calendario.zona, alcance: 'Todas las cajas y canales',
        programacion, vencido: programacion.activo && (dia < calendario.ayer || calendario.hora >= programacion.hora),
        destinatarios: destinatarios.size, resumen, envios,
        version: ultima?.version || 0, correccion: ultima?.version > 1,
        cambios: Boolean(ultima && !isDeepStrictEqual(ultima.resumen, resumen)),
        resumenEmitido: ultima?.resumen ?? null, generadoEn: ultima?.generado_en ?? null
    };
}

async function consultarDiario(usuario, fecha, ahora = new Date()) {
    await autorizar(usuario);
    return vistaPrevia(fecha, ahora);
}

// Solo el trabajo interno genera versiones. Una fecha explícita permite recuperar
// un día omitido o corregir un resumen que cambió después del primer corte.
async function prepararDiario(ahora, fecha) {
    await exigirSedeUnica();
    const { tenantId } = exigirContextoTenant();
    const calendario = calendarioDiario(ahora);
    const dia = fechaCerrada(fecha === undefined ? calendario.ayer : fecha, calendario);
    return enTransaccion(async () => {
        const config = await configuracion(true);
        if (!config.activo) return 'inactivo';
        if (dia === calendario.ayer && calendario.hora < config.hora) return 'temprano';
        const anterior = await ultimaVersion(dia);
        if (anterior && fecha === undefined) return 'existente';
        const resumen = await calcularResumen(dia);
        if (anterior && isDeepStrictEqual(anterior.resumen, resumen)) return 'existente';
        const destinatarios = await destinatariosVigentes();
        if (!destinatarios.size) return 'sin_destinatarios';
        const version = (anterior?.version || 0) + 1;
        if (anterior) {
            const estados = await allQuery(`
                SELECT estado FROM envios_diarios WHERE tenant_id = $1 AND fecha = $2 AND version = $3
                ORDER BY destinatario_id FOR UPDATE
            `, [tenantId, dia, anterior.version]);
            if (estados.some(e => e.estado === 'enviando')) return 'en_curso';
            await runQuery(`
                UPDATE envios_diarios SET estado = 'cancelado', reserva_token = NULL, email = NULL
                WHERE tenant_id = $1 AND fecha = $2 AND version = $3
                  AND estado IN ('pendiente','reservado','fallido')
            `, [tenantId, dia, anterior.version]);
        }
        await runQuery(`
            INSERT INTO reportes_diarios (tenant_id, fecha, version, resumen, generado_en)
            VALUES ($1, $2, $3, $4, $5)
        `, [tenantId, dia, version, resumen, ahora]);
        await runQuery(`
            INSERT INTO envios_diarios (tenant_id, fecha, version, destinatario_id, email, disponible_en)
            SELECT $1, $2, $3, d.id, d.email, $4 FROM unnest($5::bigint[], $6::text[]) d(id, email)
        `, [tenantId, dia, version, ahora, [...destinatarios.values()], [...destinatarios.keys()]]);
        return anterior ? 'correccion' : 'generado';
    });
}

async function recuperarEnvios(ahora, fecha) {
    await exigirSedeUnica();
    const { tenantId } = exigirContextoTenant();
    // Si SMTP pudo recibir el mensaje, un crash nunca habilita otro intento automático.
    return runQuery(`
        UPDATE envios_diarios SET estado = 'incierto', email = NULL, reserva_token = NULL, intentos = intentos + 1
        WHERE tenant_id = $1 AND estado = 'enviando' AND disponible_en <= $2
          AND ($3::date IS NULL OR fecha = $3)
    `, [tenantId, ahora, fecha ?? null]);
}

async function reservarEnvio(ahora, fecha) {
    await exigirSedeUnica();
    const { tenantId } = exigirContextoTenant();
    const trabajo = await getQuery(`
        WITH siguiente AS (
            SELECT fecha, version, destinatario_id FROM envios_diarios
            WHERE tenant_id = $1 AND estado IN ('pendiente','fallido','reservado')
              AND ($4::date IS NULL OR fecha = $4)
              AND disponible_en <= $2 AND EXISTS (
                  SELECT 1 FROM programacion_diario WHERE tenant_id = $1 AND activo
              )
            ORDER BY disponible_en, fecha, version, destinatario_id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE envios_diarios e
        SET estado = 'reservado', reserva_token = $3, disponible_en = $2::timestamptz + interval '5 minutes'
        FROM siguiente s JOIN reportes_diarios r ON r.tenant_id = $1 AND r.fecha = s.fecha AND r.version = s.version
        WHERE e.tenant_id = $1 AND (e.fecha,e.version,e.destinatario_id) = (s.fecha,s.version,s.destinatario_id)
        RETURNING to_char(e.fecha,'YYYY-MM-DD') AS fecha, e.version, e.destinatario_id, e.email, e.reserva_token, r.resumen
    `, [tenantId, ahora, randomUUID(), fecha ?? null]);
    if (!trabajo) return null;
    const messageId = `<diario.${tenantId}.${trabajo.fecha}.${trabajo.version}.${trabajo.destinatario_id}@programa-cajas.invalid>`;
    return { ...trabajo, messageId };
}

function claveEnvio(trabajo) {
    return [exigirContextoTenant().tenantId, trabajo.fecha, trabajo.version, trabajo.destinatario_id, trabajo.reserva_token];
}

async function iniciarEnvio(trabajo, ahora) {
    await exigirSedeUnica();
    return enTransaccion(async () => {
        const clave = claveEnvio(trabajo);
        const activa = await getQuery('SELECT 1 FROM programacion_diario WHERE tenant_id = $1 AND activo FOR SHARE', [clave[0]]);
        if (!activa) return false;
        const destinatario = await getQuery(`
            SELECT email FROM notificacion_destinatarios WHERE id = $1 AND activo = 1 AND verificado = 1 FOR SHARE
        `, [trabajo.destinatario_id]);
        const vigente = destinatario?.email?.trim().toLowerCase() === trabajo.email;
        const fila = await getQuery(`
            UPDATE envios_diarios
            SET estado = CASE WHEN $8 THEN 'enviando' ELSE 'cancelado' END,
                email = CASE WHEN $8 THEN email END,
                reserva_token = CASE WHEN $8 THEN reserva_token END,
                disponible_en = $6::timestamptz + interval '5 minutes'
            WHERE tenant_id = $1 AND fecha = $2 AND version = $3 AND destinatario_id = $4
              AND reserva_token = $5 AND estado = 'reservado' AND disponible_en > $6 AND email = $7
            RETURNING estado
        `, [...clave, ahora, trabajo.email, vigente]);
        return fila?.estado === 'enviando';
    });
}

async function finalizarEnvio(trabajo, estado, ahora) {
    await exigirSedeUnica();
    if (!['enviado', 'incierto', 'fallido', 'cancelado'].includes(estado)) throw errorDiario('Resultado inválido.');
    const resultado = await runQuery(`
        UPDATE envios_diarios
        SET estado = $6, reserva_token = NULL, intentos = intentos + 1,
            enviado_en = CASE WHEN $6 = 'enviado' THEN $7::timestamptz END,
            email = CASE WHEN $6 = 'fallido' THEN email END,
            disponible_en = $7::timestamptz + LEAST(3600, 30 * power(2, LEAST(intentos, 7))) * interval '1 second'
        WHERE tenant_id = $1 AND fecha = $2 AND version = $3 AND destinatario_id = $4
          AND reserva_token = $5 AND (estado = 'enviando' OR (estado = 'reservado' AND $6 IN ('fallido','cancelado')))
    `, [...claveEnvio(trabajo), estado, ahora]);
    return resultado.changes === 1;
}

module.exports = {
    consultarDiario, guardarProgramacion, vistaPrevia, prepararDiario,
    recuperarEnvios, reservarEnvio, iniciarEnvio, finalizarEnvio
};
