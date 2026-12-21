// Proceso puntual de laboratorio. La web solo reserva y consulta el alta.
const { obtenerPool, cerrarPoolsPostgres } = require('../database/postgres');
const { limitesDePlan } = require('../server/domain/cupos');
const { ESPACIOS_SLUG } = require('../server/tenancy/tenant-registry');
const { entradaEnsayo, urlEnsayo, referencias, recursosDeEnsayo } = require('./lib/recursos-alta');

const etapas = ['registrada', 'base', 'secreto', 'migrada', 'configurada'];

async function tomarTrabajo(client, { control, operacionId, fisica }) {
    const { rows: [destino] } = await client.query(`
        SELECT current_database() AS base, to_regclass('schema_migrations') IS NULL AS control,
            pg_try_advisory_lock(hashtextextended('alta:' || $1::uuid::text, 0)) AS libre
    `, [operacionId]);
    if (destino.base !== control || !destino.control) throw new Error();
    if (!destino.libre) return 'en_proceso';

    await client.query('BEGIN');
    try {
        const { rows: [previa] } = await client.query(`
            SELECT a.etapa, a.error, a.base_fisica, a.intentos, a.codigo, a.usuarios, a.terminales
            FROM plataforma_altas a WHERE a.operacion_id = $1
              AND (SELECT array_agg(version ORDER BY version) FROM plataforma_migraciones) = ARRAY[1,2,3]
              AND EXISTS (SELECT FROM plataforma_eventos e WHERE e.operacion = 'altas.confirmar'
                  AND e.correlacion = a.operacion_id AND e.destino = a.tenant_id
                  AND e.actor = a.actor AND e.resultado = 'aceptado')
            FOR UPDATE OF a
        `, [operacionId]);
        if (!previa || previa.error || (!fisica && !previa.base_fisica)
            || (fisica && previa.base_fisica && previa.base_fisica !== fisica)) throw new Error();
        if (['incorporacion', 'activada'].includes(previa.etapa)) {
            await client.query('COMMIT');
            return previa.etapa;
        }
        const cupos = limitesDePlan(previa.codigo);
        if (previa.usuarios !== cupos.usuarios || previa.terminales !== cupos.terminales) throw new Error();

        // Solo la primera toma puede fijar la base del fixture. Al recuperar
        // basta la referencia de operación, nunca se sustituye el destino.
        const { rows: [alta] } = await client.query(`
            UPDATE plataforma_altas a SET intentos = intentos + 1, actualizada_en = clock_timestamp(),
                base_fisica = COALESCE(a.base_fisica, $2), secreto_id = COALESCE(a.secreto_id, gen_random_uuid())
            FROM control_tenants t, plataforma_planes p
            WHERE a.operacion_id = $1 AND a.tenant_id = t.tenant_id
              AND t.estado = 'suspendido' AND t.schema_version = 0 AND t.slug = a.slug
              AND t.database_secret_ref IS NULL AND t.database_name = 'negocio_' || replace(a.slug, '-', '_')
              AND (p.codigo,p.version) = (a.codigo,a.version) AND p.efectiva_desde <= statement_timestamp()
              AND (a.intentos = 0 OR a.base_fisica IS NOT NULL)
              AND NOT EXISTS (SELECT FROM control_tenants
                  WHERE left(lower(btrim(database_name, $3)), 63) = COALESCE(a.base_fisica, $2))
            RETURNING a.operacion_id, a.tenant_id, a.slug, a.etapa, a.intentos, a.base_fisica,
                a.secreto_id, a.codigo, a.version
        `, [operacionId, fisica, ESPACIOS_SLUG]);
        if (!alta) throw new Error();
        referencias(control, alta);

        // Cada intento anterior pendiente de incorporación terminó con un
        // rechazo registrado o quedó sin acuse al perder la sesión.
        if (previa.intentos) await client.query(`
            INSERT INTO plataforma_eventos (id, destino, operacion, resultado, motivo, correlacion)
            SELECT gen_random_uuid(), $1, 'altas.incidencia', 'rechazado', $2, $3
            WHERE (SELECT count(*) FROM plataforma_eventos WHERE destino = $1 AND correlacion = $3
                AND operacion IN ('altas.procesar','altas.incidencia') AND resultado = 'rechazado') < $4
        `, [alta.tenant_id, 'sin_acuse_' + previa.intentos, operacionId, previa.intentos]);
        await client.query('COMMIT');
        return alta;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    }
}

async function registrar(client, alta, etapa, error = null) {
    const { rowCount } = await client.query(`
        WITH avance AS (
            UPDATE plataforma_altas SET etapa = $2, error = $3, actualizada_en = clock_timestamp()
            WHERE operacion_id = $1 AND etapa = $4 AND intentos = $5
              AND tenant_id = $7 AND slug = $8 AND base_fisica = $9 AND secreto_id = $10
              AND codigo = $11 AND version = $12 AND error IS NULL
            RETURNING tenant_id, operacion_id
        )
        INSERT INTO plataforma_eventos (id, destino, operacion, resultado, motivo, correlacion)
        SELECT gen_random_uuid(), tenant_id, 'altas.procesar', $6, coalesce($3, $2), operacion_id FROM avance
    `, [alta.operacion_id, etapa, error, alta.etapa, alta.intentos, error ? 'rechazado' : 'aceptado',
        alta.tenant_id, alta.slug, alta.base_fisica, alta.secreto_id, alta.codigo, alta.version]);
    if (rowCount !== 1) throw new Error();
    alta.etapa = etapa;
}

async function completarPreparacion(client, alta, version) {
    await client.query('BEGIN');
    try {
        const { rowCount } = await client.query(`
            UPDATE control_tenants SET schema_version = $2, actualizado_en = clock_timestamp()
            WHERE tenant_id = $1 AND estado = 'suspendido' AND slug = $3 AND schema_version = 0
              AND database_name = 'negocio_' || replace(slug, '-', '_') AND database_secret_ref IS NULL
        `, [alta.tenant_id, version, alta.slug]);
        if (!rowCount) throw new Error();
        await registrar(client, alta, 'incorporacion');
        await client.query(`
            INSERT INTO plataforma_asignaciones (tenant_id, revision, codigo, version, operacion_id)
            VALUES ($1,1,$2,$3,$4)
        `, [alta.tenant_id, alta.codigo, alta.version, alta.operacion_id]);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        alta.etapa = 'configurada';
        throw error;
    }
}

// Los métodos del adaptador concilian los efectos ya aplicados. Solo se
// escriben acuses nuevos. La incorporación es una transacción del control.
async function prepararRecursos(etapa, recursos, { guardar, incorporar }) {
    if (!etapas.includes(etapa)) throw new Error('Etapa de preparación incompatible.');
    const avanzar = async siguiente => {
        if (etapas.indexOf(etapa) >= etapas.indexOf(siguiente)) return;
        await guardar(siguiente);
        etapa = siguiente;
    };
    let fallo = 'base';
    try {
        await recursos.base(etapa);
        await avanzar('base');
        fallo = 'secreto';
        await recursos.credencial(etapa);
        await avanzar('secreto');
        fallo = 'migracion';
        const version = await recursos.migrar(etapa);
        if (!Number.isInteger(version) || version < 28) throw new Error();
        await avanzar('migrada');
        fallo = 'configuracion';
        await recursos.entregarPrivada(etapa);
        await avanzar('configurada');
        fallo = 'asignacion';
        await incorporar(version);
        return 'incorporacion';
    } catch {
        await guardar(etapa, fallo);
        throw new Error('Preparación interrumpida.');
    }
}

async function procesar(argumentos) {
    const entrada = entradaEnsayo(argumentos);
    const client = await obtenerPool(urlEnsayo(entrada.control), { max: 1 }).connect();
    try {
        const alta = await tomarTrabajo(client, entrada);
        if (typeof alta === 'string') return alta;
        const recursos = recursosDeEnsayo(entrada.control, alta);
        return await prepararRecursos(alta.etapa, recursos, {
            guardar: (etapa, error) => registrar(client, alta, etapa, error),
            incorporar: version => completarPreparacion(client, alta, version)
        });
    } finally {
        // Destruir la conexión libera el bloqueo de sesión incluso al fallar.
        client.release(true);
    }
}

module.exports = { prepararRecursos };

if (require.main === module) {
    procesar(process.argv.slice(2))
        .finally(cerrarPoolsPostgres)
        .then(etapa => console.log(etapa))
        .catch(() => {
            console.error('No se pudo completar el alta. Consulta su estado en el panel.');
            process.exitCode = 1;
        });
}
