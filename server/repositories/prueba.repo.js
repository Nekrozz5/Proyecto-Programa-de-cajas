const { finPrueba, situacionPrueba } = require('../domain/prueba');
const { transicion } = require('../domain/suscripciones');
const { obtenerPool } = require('../../database/postgres');

// Extensión opcional del control v3. Una instalación parcial no debe dar acceso.
async function instalada(client) {
    const { rows: [tablas] } = await client.query(`
        SELECT to_regclass('plataforma_pruebas') IS NOT NULL AS pruebas,
               to_regclass('plataforma_conversiones') IS NOT NULL AS conversiones
    `);
    if (tablas.pruebas !== tablas.conversiones) throw new Error('Instalación de pruebas incompleta.');
    return tablas.pruebas;
}

// Señal de presentación después de comprobar la sesión y el laboratorio v3.
async function disponible() {
    return instalada(obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 5 }));
}

// Relaciones 1:1 por negocio, incluso tras renovar o sustituir el plan.
const uniones = `
    LEFT JOIN plataforma_pruebas p ON p.tenant_id = t.tenant_id
    LEFT JOIN plataforma_conversiones c ON c.tenant_id = p.tenant_id
    LEFT JOIN plataforma_suscripciones alta ON alta.tenant_id = c.tenant_id AND alta.revision = c.revision_suscripcion`;
const columnas = `
    CASE WHEN p.tenant_id IS NOT NULL THEN json_build_object(
        'pruebaId', p.operacion_id, 'inicio', to_char(p.inicio, 'YYYY-MM-DD'),
        'fin', to_char(p.fin, 'YYYY-MM-DD'), 'duracionDias', p.duracion_dias,
        'concedidaEn', p.concedida_en,
        'conversion', CASE WHEN c.tenant_id IS NOT NULL THEN json_build_object(
            'operacionId', alta.operacion_id, 'revisionPlan', c.revision_plan,
            'efectivaDesde', to_char(alta.efectiva_desde, 'YYYY-MM-DD'),
            'venceEl', to_char(alta.vence_el, 'YYYY-MM-DD'), 'registradaEn', alta.registrada_en
        ) END
    ) END AS prueba`;

async function obtener(client, tenantId) {
    const { rows: [fila] } = await client.query(`
        SELECT ${columnas},
            (SELECT max(revision) FROM plataforma_asignaciones WHERE tenant_id = t.tenant_id) AS "revisionPlan",
            EXISTS (SELECT FROM plataforma_suscripciones WHERE tenant_id = t.tenant_id) AS suscrita
        FROM control_tenants t ${uniones} WHERE t.tenant_id = $1
    `, [tenantId]);
    return fila;
}

function respuestaConcesion(tenantId, prueba) {
    const { pruebaId, inicio, fin, duracionDias, concedidaEn } = prueba;
    return { tenantId, tipo: 'conceder_prueba', operacionId: pruebaId, inicio, fin, duracionDias, concedidaEn };
}

function respuestaConversion(tenantId, prueba) {
    return { tenantId, tipo: 'convertir_prueba', pruebaId: prueba.pruebaId, revision: 1, ...prueba.conversion };
}

// El llamador mantiene el bloqueo del negocio y la transacción de sesión y auditoría.
// Una respuesta nula indica conflicto. Ningún rechazo se devuelve tras escribir.
async function registrar(client, datos, estadoTecnico, hoy) {
    const { tenantId, operacionId, duracionDias, tipo, pruebaId, revisionPlan } = datos;
    const actual = await obtener(client, tenantId);
    const { prueba, suscrita } = actual;
    if (tipo === 'conceder_prueba' && prueba) {
        return prueba.pruebaId === operacionId && prueba.duracionDias === duracionDias
            ? respuestaConcesion(tenantId, prueba) : null;
    }
    if (tipo === 'convertir_prueba' && prueba?.conversion) {
        return prueba.pruebaId === pruebaId && prueba.conversion.operacionId === operacionId
            && prueba.conversion.revisionPlan === revisionPlan ? respuestaConversion(tenantId, prueba) : null;
    }
    if (estadoTecnico !== 'activo' || suscrita) return null;
    if (tipo === 'conceder_prueba') {
        const { rowCount } = await client.query(`
            INSERT INTO plataforma_pruebas (tenant_id, operacion_id, inicio, fin, duracion_dias)
            SELECT $1,$2,$3,$4,$5
            WHERE NOT EXISTS (SELECT FROM plataforma_suscripciones WHERE operacion_id = $2)
            ON CONFLICT DO NOTHING
        `, [tenantId, operacionId, hoy, finPrueba(hoy, duracionDias), duracionDias]);
        return rowCount ? respuestaConcesion(tenantId, (await obtener(client, tenantId)).prueba) : null;
    }
    if (prueba?.pruebaId !== pruebaId || actual.revisionPlan !== revisionPlan
        || situacionPrueba(prueba, hoy).estado !== 'prueba') return null;

    const alta = transicion(null, { tipo: 'alta', efectivaDesde: hoy }, hoy);
    const { rowCount } = await client.query(`
        INSERT INTO plataforma_suscripciones (tenant_id, revision, operacion_id, tipo, efectiva_desde, vence_el, dia_ancla)
        SELECT $1,1,$2,'alta',$3,$4,$5
        WHERE NOT EXISTS (SELECT FROM plataforma_pruebas WHERE operacion_id = $2)
        ON CONFLICT DO NOTHING
    `, [tenantId, operacionId, hoy, alta.venceEl, alta.diaAncla]);
    if (!rowCount) return null;
    const conversion = await client.query(`
        INSERT INTO plataforma_conversiones (tenant_id, revision_plan, revision_suscripcion) VALUES ($1,$2,1)
    `, [tenantId, revisionPlan]);
    if (conversion.rowCount !== 1) throw new Error('No se registró la conversión.');
    return respuestaConversion(tenantId, (await obtener(client, tenantId)).prueba);
}

module.exports = { instalada, disponible, uniones, columnas, registrar };
