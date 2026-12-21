const { randomUUID } = require('node:crypto');
const { obtenerContextoTenantActual } = require('../tenancy/tenant-context');
const { consultarConSesionPlataforma } = require('./identidad-plataforma.repo');
const { registrarRechazoEntrada } = require('./auditoria-plataforma.repo');
const { fechaLaPaz } = require('../domain/suscripciones');
const { consultaValida, movimientoValido, resumenValido, conciliarMes } = require('../domain/cobros-plataforma');

const exito = data => ({ ok: true, status: 200, data });
const fallo = (status, error) => ({ ok: false, status, error });
const conflicto = () => fallo(409, 'Operación incompatible con el historial. Revisa el periodo y su saldo.');
const indisponible = () => fallo(503, 'Registro de cobros no disponible.');
const ausente = () => fallo(404, 'Negocio no encontrado.');

function consultaFichaValida(datos) {
    if (datos?.gestion !== true) return consultaValida(datos);
    const { gestion, ...consulta } = datos;
    return consultaValida(consulta);
}

function consultaMensualValida(datos) {
    if (datos?.desglose !== true) return resumenValido(datos);
    const { desglose, tenantId = null, moneda = null, ...consulta } = datos;
    return resumenValido(consulta) && (moneda === null || ['BOB', 'USD'].includes(moneda))
        && (tenantId === null || consultaValida({ csrf: consulta.csrf, tenantId, periodo: consulta.mes }));
}

async function disponible(client) {
    if (process.env.NODE_ENV === 'production' || !process.env.POSTGRES_TEST_URL
        || !(process.env.NODE_ENV === 'test' || process.env.POS_E2E_BOUND_PORT)) return false;
    const { rows: [fila] } = await client.query(`
        SELECT current_database() AS base,
            ARRAY(SELECT version FROM plataforma_migraciones ORDER BY version) = ARRAY[1,2,3]
            AND to_regclass('plataforma_suscripciones') IS NOT NULL
            AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('plataforma_cobros')
                AND tgname = 'plataforma_cobros_inmutables' AND tgenabled = 'O') AS lista
    `);
    return fila.lista && /^pos_f3_[a-f0-9]{20}_\d+$/.test(fila.base);
}

const importes = `tenant_id AS "tenantId", to_char(periodo, 'YYYY-MM') AS periodo, tipo, moneda,
    importe_menor::text AS "importeMenor", to_char(fecha_efectiva, 'YYYY-MM-DD') AS "fechaEfectiva"`;
const columnas = `${importes}, operacion_id AS "operacionId", origen_id AS "origenId", referencia,
    motivo, actor, registrado_en AS "registradoEn"`;

function detalle(fila) {
    return { ...fila, importeMenor: Number(fila.importeMenor), registradoEn: fila.registradoEn.toISOString() };
}

async function historialPeriodo(client, { tenantId, periodo }) {
    const { rows } = await client.query(`
        SELECT ${columnas} FROM plataforma_cobros WHERE tenant_id = $1 AND periodo = $2
        ORDER BY registrado_en, operacion_id
    `, [tenantId, periodo + '-01']);
    return rows.map(detalle);
}

async function consultar(client, datos, actor) {
    const { tenantId, periodo } = datos;
    const { rows: [negocio] } = await client.query(`
        SELECT EXISTS (SELECT FROM plataforma_suscripciones WHERE tenant_id = $1) AS suscripcion
        FROM control_tenants WHERE tenant_id = $1`, [tenantId]);
    if (!negocio) return ausente();
    const historial = await historialPeriodo(client, datos);
    const [saldo] = conciliarMes(periodo, historial).saldos;
    const ficha = { tenantId, periodo, historial, saldo: saldo ?? null };
    if (datos.gestion) Object.assign(ficha, {
        puedeGestionar: actor.permisos.includes('cobros.gestionar'),
        tieneSuscripcion: negocio.suscripcion, hoy: fechaLaPaz(Date.now())
    });
    return exito(ficha);
}

async function resumen(client, { mes, desglose, tenantId = null, moneda = null }) {
    const negocios = desglose ? (await client.query(`
        SELECT tenant_id AS "tenantId", slug, nombre FROM control_tenants ORDER BY slug`)).rows : [];
    if (tenantId && !negocios.some(negocio => negocio.tenantId === tenantId)) return ausente();
    // Una sola lectura. El OR incluye una sola vez un pago efectivo en su periodo.
    const { rows } = await client.query(`
        SELECT ${importes}${desglose ? ', operacion_id AS "operacionId", referencia' : ''}
        FROM plataforma_cobros
        WHERE (periodo = $1::date OR (tipo <> 'compromiso' AND fecha_efectiva >= $1::date
            AND fecha_efectiva < ($1::date + interval '1 month')::date))
            AND ($2::uuid IS NULL OR tenant_id = $2) AND ($3::text IS NULL OR moneda = $3)
        ORDER BY moneda, tenant_id, fecha_efectiva, operacion_id
    `, [mes + '-01', tenantId, moneda]);
    const totales = conciliarMes(mes, rows);
    return exito(desglose ? { ...totales, negocios, movimientos: rows } : totales);
}

async function registrar(client, datos, { id: actor, sesionReciente }) {
    const { tenantId, periodo, operacionId, tipo, moneda, importeMenor, fechaEfectiva,
        referencia, motivo, origenId = null } = datos;
    // Serializar saldo e inserción por empresa y mes, sin pedir permisos de
    // actualización del directorio. La siguiente consulta ya ve el último commit.
    const { rows: [negocio] } = await client.query(`
        SELECT pg_advisory_xact_lock(hashtextextended('cobros:' || t.tenant_id::text || ':' || $2::text, 0)),
            EXISTS (SELECT FROM plataforma_suscripciones s WHERE s.tenant_id = t.tenant_id) AS suscripcion
        FROM control_tenants t WHERE t.tenant_id = $1
    `, [tenantId, periodo]);
    if (!negocio) return ausente();
    const historial = await historialPeriodo(client, datos);
    if (!sesionReciente()) return fallo(428, 'Vuelve a verificar tu acceso para confirmar la operación.');
    const previa = historial.find(fila => fila.operacionId === operacionId);
    if (previa) {
        // Un reintento se compara antes de revisar el saldo o una reversión posterior.
        return previa.actor === actor && previa.tipo === tipo && previa.origenId === origenId
            && previa.moneda === moneda && previa.importeMenor === importeMenor
            && previa.fechaEfectiva === fechaEfectiva && previa.referencia === referencia && previa.motivo === motivo
            ? exito(previa) : conflicto();
    }
    if (fechaEfectiva > fechaLaPaz(Date.now())) return conflicto();
    if (tipo === 'compromiso') {
        if (!negocio.suscripcion) return conflicto();
    } else {
        const origen = historial.find(fila => fila.operacionId === origenId);
        if (!origen || origen.moneda !== moneda || fechaEfectiva < origen.fechaEfectiva) return conflicto();
        if (tipo === 'pago') {
            if (origen.tipo !== 'compromiso') return conflicto();
            const [saldo] = conciliarMes(periodo, historial).saldos;
            if (BigInt(importeMenor) > BigInt(saldo.saldoMenor)) return conflicto();
        } else if (origen.tipo !== 'pago' || importeMenor !== origen.importeMenor) return conflicto();
    }

    const { rows: [fila] } = await client.query(`
        INSERT INTO plataforma_cobros (operacion_id, tenant_id, periodo, tipo, moneda, importe_menor,
            fecha_efectiva, referencia, motivo, origen_id, actor)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT DO NOTHING RETURNING ${columnas}
    `, [operacionId, tenantId, periodo + '-01', tipo, moneda, importeMenor, fechaEfectiva, referencia, motivo, origenId, actor]);
    return fila ? exito(detalle(fila)) : conflicto();
}

// El contrato del panel valida entrada, origen, sesión y CSRF antes de
// entregar el cliente transaccional. No aceptar el actor desde el formulario.
async function ejecutar(operacion, permiso, validar, resolver, datos) {
    const evento = { operacion, correlacion: randomUUID() };
    try {
        if (obtenerContextoTenantActual()) {
            registrarRechazoEntrada(evento, 'entrada');
            return fallo(403, 'Solicitud no permitida.');
        }
        const { headers } = require('next/headers');
        const request = { method: 'POST', headers: await headers() };
        const sesion = await consultarConSesionPlataforma(request, 'negocios.leer', async (client, actor) => {
            const { rows: [cuenta] } = await client.query(`
                SELECT permisos FROM plataforma_identidad WHERE id = $1 AND titular
            `, [actor.id]);
            const valido = validar(datos);
            let resultado;
            if (!cuenta?.permisos.includes(permiso)) resultado = {
                ...fallo(403, 'Permiso de cobros requerido.'), motivo: 'permiso_cobros'
            };
            else if (!valido) resultado = fallo(400, 'Parámetros de cobros no válidos.');
            else if (!await disponible(client)) resultado = indisponible();
            else resultado = await resolver(client, datos, { ...actor, permisos: cuenta.permisos });

            const motivos = { 400: 'entrada', 403: 'permiso', 404: 'ausente', 409: 'conflicto', 428: 'vigencia', 503: 'servicio' };
            await client.query(`
                INSERT INTO plataforma_eventos (id, actor, operacion, destino, resultado, motivo, correlacion)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            `, [randomUUID(), actor.id, operacion, valido ? datos.tenantId ?? null : null,
                resultado.ok ? 'aceptado' : 'rechazado', resultado.ok ? 'ok' : motivos[resultado.status],
                valido ? datos.operacionId ?? evento.correlacion : evento.correlacion]);
            return resultado;
        }, datos?.csrf);
        if (sesion.ok) return sesion.data;
        registrarRechazoEntrada(evento, sesion.status === 503 ? 'servicio' : 'entrada');
        return sesion;
    } catch {
        registrarRechazoEntrada(evento, 'servicio');
        return indisponible();
    }
}

module.exports = {
    registrarCobro: datos => ejecutar('cobros.registrar', 'cobros.gestionar', movimientoValido, registrar, datos),
    consultarCobros: datos => ejecutar('cobros.consultar', 'cobros.leer', consultaFichaValida, consultar, datos),
    resumenCobros: datos => ejecutar('cobros.resumen', 'cobros.leer', consultaMensualValida, resumen, datos)
};
