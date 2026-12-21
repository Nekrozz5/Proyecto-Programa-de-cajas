const { allQuery, getQuery, enTransaccion } = require('./db');
const { exigirSedeUnica } = require('./sucursales.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { mesConsulta, prepararServicio, resumirServicios, proyectarServicios } = require('../domain/servicios');

async function obtenerServicios(datos = {}) {
    const mes = mesConsulta(datos);
    const { tenantId } = exigirContextoTenant();
    await exigirSedeUnica();
    const filas = await allQuery(`
        SELECT DISTINCT ON (lower(nombre)) id, nombre, tipo, centavos, en_caja, to_char(mes, 'YYYY-MM') AS desde
        FROM costos_servicios WHERE tenant_id = $1 AND mes <= $2
        ORDER BY lower(nombre), mes DESC, id DESC
    `, [tenantId, mes + '-01']);
    return resumirServicios(mes, filas);
}

async function guardarServicio(datos, usuario) {
    const { mes, nombre, tipo, centavos, version, enCaja } = prepararServicio(datos);
    const { tenantId } = exigirContextoTenant();
    return enTransaccion(async () => {
        await exigirSedeUnica();
        // Serializa también el primer registro, cuando todavía no hay una fila que bloquear.
        await getQuery("SELECT pg_advisory_xact_lock(hashtextextended('servicios:' || $1::text, 0))", [tenantId]);
        const actual = await getQuery(`
            SELECT id, nombre FROM costos_servicios
            WHERE tenant_id = $1 AND lower(nombre) = lower($2) AND mes <= $3
            ORDER BY mes DESC, id DESC LIMIT 1
        `, [tenantId, nombre, mes + '-01']);
        if ((actual?.id ?? 0) !== version) {
            const mensaje = version ? 'El servicio cambió. Actualiza los datos antes de editarlo.'
                : 'Ya existe ese servicio. Actualiza los datos y edítalo en la lista.';
            throw Object.assign(new Error(mensaje), { status: 409 });
        }
        return getQuery(`
            INSERT INTO costos_servicios (tenant_id, nombre, mes, tipo, centavos, en_caja, usuario_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
        `, [tenantId, actual?.nombre ?? nombre, mes + '-01', tipo, centavos, enCaja, usuario.id]);
    });
}

// Una sola lectura para todo el periodo. La última edición de cada mes
// determina tanto la vigencia como la muestra histórica del servicio.
async function proyeccionesMensuales(desde, hasta) {
    await exigirSedeUnica();
    const { tenantId } = exigirContextoTenant();
    const inicio = desde ? mesConsulta({ mes: desde }) + '-01' : null;
    const fin = mesConsulta({ mes: hasta }) + '-01';
    const filas = await allQuery(`
        WITH cambios AS (
            SELECT DISTINCT ON (lower(nombre), mes) lower(nombre) AS clave, id, nombre, mes,
                tipo, centavos, en_caja
            FROM costos_servicios WHERE tenant_id = $1 AND mes <= $3::date
            ORDER BY lower(nombre), mes DESC, id DESC
        ), vigencias AS (
            SELECT *, lead(mes) OVER (PARTITION BY clave ORDER BY mes) AS siguiente
            FROM cambios
        ), activos AS (
            SELECT v.*, periodo::date AS periodo
            FROM vigencias v CROSS JOIN LATERAL generate_series(
                greatest(v.mes, $2::date)::timestamp,
                least(v.siguiente - 1, $3::date)::timestamp, interval '1 month'
            ) periodo WHERE v.tipo <> 'pausado'
        )
        SELECT a.id, a.nombre, a.tipo, a.centavos, a.en_caja, to_char(a.mes, 'YYYY-MM') AS desde,
            to_char(a.periodo, 'YYYY-MM') AS periodo,
            round(avg(h.centavos))::bigint AS promedio, count(h.centavos)::int AS muestras
        FROM activos a LEFT JOIN cambios h ON a.tipo = 'variable' AND h.clave = a.clave
            AND h.tipo = 'variable' AND h.mes >= a.periodo - interval '3 months' AND h.mes < a.periodo
        GROUP BY a.periodo, a.clave, a.id, a.nombre, a.tipo, a.centavos, a.en_caja, a.mes
        ORDER BY a.periodo, a.clave
    `, [tenantId, inicio, fin]);
    const porMes = new Map();
    for (const fila of filas) {
        if (!porMes.has(fila.periodo)) porMes.set(fila.periodo, []);
        porMes.get(fila.periodo).push(fila);
    }
    if (!porMes.size) return [];

    // Cada producto aporta sus unidades netas positivas. Una devolución de
    // una venta antigua nunca genera un peso negativo en el reparto.
    const volumen = await allQuery(`
        WITH movimientos_mes AS (
            SELECT id, tipo, to_char(fecha_hora AT TIME ZONE 'America/La_Paz', 'YYYY-MM') AS mes
            FROM movimientos WHERE estado = 'completado'
                AND fecha_hora >= ($1::date::timestamp AT TIME ZONE 'America/La_Paz')
                AND fecha_hora < (($2::date + interval '1 month') AT TIME ZONE 'America/La_Paz')
                AND ((tipo = 'ingreso' AND coalesce(categoria_contable, 'venta') = 'venta')
                    OR (tipo = 'egreso' AND categoria_contable = 'devolucion'))
        ), lineas AS (
            SELECT m.mes, d.producto_id, round(d.cantidad::text::numeric, 4) AS cantidad
            FROM movimientos_mes m JOIN detalle_movimientos d ON d.movimiento_id = m.id
            WHERE m.tipo = 'ingreso'
            UNION ALL
            SELECT m.mes, d.producto_id, -r.cantidad
            FROM movimientos_mes m JOIN devoluciones_detalle r ON r.movimiento_id = m.id
            JOIN detalle_movimientos d ON d.id = r.detalle_id WHERE m.tipo = 'egreso'
        ), productos_mes AS (
            SELECT mes, producto_id, sum(cantidad) AS netas FROM lineas GROUP BY mes, producto_id
        )
        SELECT mes, sum(greatest(netas, 0)) AS unidades FROM productos_mes GROUP BY mes
    `, [filas[0].periodo + '-01', fin]);
    const unidades = new Map(volumen.map(v => [v.mes, v.unidades]));
    return Array.from(porMes, ([mes, servicios]) => proyectarServicios(mes, servicios, unidades.get(mes) ?? 0));
}

async function obtenerProyeccionServicios(datos) {
    const mes = mesConsulta(datos);
    const [resultado] = await proyeccionesMensuales(mes, mes);
    return resultado ?? proyectarServicios(mes, [], 0);
}

module.exports = { obtenerServicios, guardarServicio, proyeccionesMensuales, obtenerProyeccionServicios };
