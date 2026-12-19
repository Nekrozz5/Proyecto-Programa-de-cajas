const { getQuery, allQuery, enTransaccion } = require('./db');
const { obtenerComparacionVentas } = require('./comparacion.repo');
const { EDITORES_METAS, prepararCambio, prepararConsulta, calcularAvance } = require('../domain/metas');
const { bolivianosACentavos, centavosABolivianos, restarCentavos } = require('../../lib/dinero');

const camposVersion = `tipo, desde::text, version, objetivo_centavos, usuario_id, registrada_en,
    GREATEST(registrada_en, desde::timestamp AT TIME ZONE 'America/La_Paz') AS vigente_desde`;

function publicarVersion(fila) {
    return {
        tipo: fila.tipo, desde: fila.desde, version: fila.version,
        objetivo: centavosABolivianos(Number(fila.objetivo_centavos)),
        usuarioId: String(fila.usuario_id),
        registradaEn: fila.registrada_en.toISOString(),
        vigenteDesde: fila.vigente_desde.toISOString()
    };
}

function conflicto(mensaje) {
    throw Object.assign(new Error(mensaje), { status: 409 });
}

async function guardarMeta(datos, usuario) {
    const { tipo, desde, hastaExclusivo, centavos, versionEsperada, clave } = prepararCambio(datos);
    const { tenantId, id } = usuario;
    return enTransaccion(async () => {
        // También serializa el alta sin fila previa y una clave repetida para otro periodo.
        await getQuery("SELECT pg_advisory_xact_lock(hashtextextended('metas:' || $1::text, 0))", [tenantId]);
        const previa = await getQuery(`SELECT ${camposVersion} FROM metas_venta
            WHERE tenant_id = $1 AND clave = $2`, [tenantId, clave]);
        if (previa) {
            if (previa.tipo !== tipo || previa.desde !== desde || previa.version !== versionEsperada + 1
                || Number(previa.objetivo_centavos) !== centavos || String(previa.usuario_id) !== String(id)) {
                conflicto('La clave ya identifica otro cambio de meta.');
            }
            return publicarVersion(previa);
        }
        const ultima = await getQuery(`SELECT version FROM metas_venta
            WHERE tenant_id = $1 AND tipo = $2 AND desde = $3 ORDER BY version DESC LIMIT 1`,
            [tenantId, tipo, desde]);
        if ((ultima?.version ?? 0) !== versionEsperada) conflicto('La meta cambió. Vuelve a consultarla.');
        const fila = await getQuery(`
            WITH reloj AS (SELECT clock_timestamp() AS instante)
            INSERT INTO metas_venta (tenant_id, tipo, desde, version, objetivo_centavos, usuario_id, clave, registrada_en)
            SELECT $1, $2, $3, $4, $5, $6, $7, instante FROM reloj
            WHERE instante < ($8::date::timestamp AT TIME ZONE 'America/La_Paz')
            RETURNING ${camposVersion}
        `, [tenantId, tipo, desde, versionEsperada + 1, centavos, id, clave, hastaExclusivo]);
        if (!fila) conflicto('El periodo de la meta ya cerró.');
        return publicarVersion(fila);
    });
}

// El reporte vigente refleja correcciones posteriores. Para una meta cerrada se
// reconstruyen los cobros conocidos al cierre. Los egresos de devolución son
// inmutables y ya están imputados por su propia fecha en la comparación.
async function netoAlCierre(periodo, totalDevoluciones) {
    const { ventas } = await getQuery(`
        WITH limites AS (
            SELECT $1::date::timestamp AT TIME ZONE 'America/La_Paz' AS inicio,
                   $2::date::timestamp AT TIME ZONE 'America/La_Paz' AS fin
        )
        SELECT ROUND(COALESCE(SUM(m.monto), 0), 2)::text AS ventas
        FROM movimientos m CROSS JOIN limites p
        WHERE m.fecha_hora >= p.inicio AND m.fecha_hora < p.fin
          AND (m.estado = 'completado' OR (m.estado = 'anulado' AND m.fecha_anulacion >= p.fin))
          AND (m.sincronizado_en IS NULL OR m.sincronizado_en < p.fin)
          AND m.tipo = 'ingreso' AND COALESCE(m.categoria_contable, 'venta') = 'venta'
          AND EXISTS (SELECT 1 FROM detalle_movimientos dm WHERE dm.movimiento_id = m.id)
    `, [periodo.desde, periodo.hastaExclusivo]);
    return centavosABolivianos(restarCentavos(bolivianosACentavos(ventas), bolivianosACentavos(totalDevoluciones)));
}

async function obtenerMetas(datos, usuario) {
    return enTransaccion(async () => {
        await getQuery('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        let consulta = prepararConsulta(datos, new Date());
        let ventas = await obtenerComparacionVentas({ actual: consulta.diaria, base: consulta.mensual });
        // Si cambió el día mientras arrancaba la consulta, usar el día del corte efectivo.
        const alCorte = prepararConsulta(datos, new Date(ventas.corte));
        if (alCorte.fecha !== consulta.fecha) {
            ventas = await obtenerComparacionVentas({ actual: alCorte.diaria, base: alCorte.mensual });
        }
        consulta = alCorte;
        const filas = await allQuery(`SELECT ${camposVersion} FROM metas_venta
            WHERE tenant_id = $1 AND ((tipo = 'diaria' AND desde = $2) OR (tipo = 'mensual' AND desde = $3))
            ORDER BY tipo, version DESC`, [usuario.tenantId, consulta.diaria.desde, consulta.mensual.desde]);

        async function resumen(periodo, reporte) {
            const versiones = filas.filter(fila => fila.tipo === periodo.tipo).map(publicarVersion);
            const objetivo = versiones[0]?.objetivo ?? null;
            const cerrado = periodo.estado === 'cerrado';
            const ventasNetas = cerrado && objetivo !== null
                ? await netoAlCierre(periodo, reporte.totalDevoluciones) : reporte.ventasNetas;
            return {
                ...periodo, objetivo, version: versiones[0]?.version ?? 0, versiones,
                editable: !cerrado && EDITORES_METAS.includes(usuario.rol),
                ventasNetas, ventasNetasActualizadas: reporte.ventasNetas,
                ...calcularAvance(ventasNetas, objetivo)
            };
        }
        return {
            fecha: consulta.fecha, zonaHoraria: ventas.zonaHoraria, corte: ventas.corte,
            diaria: await resumen(consulta.diaria, ventas.actual),
            mensual: await resumen(consulta.mensual, ventas.base)
        };
    });
}

module.exports = { obtenerMetas, guardarMeta };
