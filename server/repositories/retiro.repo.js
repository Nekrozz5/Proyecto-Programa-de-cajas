const { createHash } = require('node:crypto');
const { sedeOperacion } = require('./sucursales.repo');
const { isDeepStrictEqual } = require('node:util');
const { allQuery, getQuery, runQuery, enTransaccion } = require('./db');
const { planificarVenta, validarDisponibilidadVenta, registrarVentaCompleta } = require('./ventas.repo');
const {
    errorRetiro, diaLocal, referenciaRetiro, operacionRetiro, siguienteEstado, resumenCotizacion, itemsGuardados
} = require('../domain/retiro');

const rolesRetiro = ['user', 'admin', 'propietario'];
const huella = valor => createHash('sha256').update(JSON.stringify(valor)).digest('hex');
const resumen = `
    p.referencia, p.version, p.estado,
    to_char(p.inicio AT TIME ZONE 'America/La_Paz', 'YYYY-MM-DD') AS dia,
    to_char(p.inicio AT TIME ZONE 'America/La_Paz', 'HH24:MI') AS desde,
    to_char(p.fin AT TIME ZONE 'America/La_Paz', 'HH24:MI') AS hasta,
    p.total_estimado AS "totalEstimado", p.venta_id AS "movimientoId",
    CASE WHEN m.estado = 'anulado' THEN 'anulado' WHEN m.id IS NOT NULL THEN 'pagado'
        WHEN p.estado = 'cancelado' THEN 'sin_cobro' ELSE 'pendiente' END AS "estadoPago"`;
const origen = 'FROM pedidos_retiro p LEFT JOIN movimientos m ON m.id = p.venta_id';

async function autorizar({ id, tenantId }) {
    await sedeOperacion(id ?? null);
    const actor = await getQuery(`SELECT rol FROM usuarios
        WHERE id = $1 AND tenant_id = $2 AND activo = 1`, [id, tenantId]);
    if (!rolesRetiro.includes(actor?.rol)) throw errorRetiro(403, 'Sin permiso para operar pedidos de retiro.');
}

async function agendaRetiro(usuario, datos) {
    await autorizar(usuario);
    const dia = diaLocal(datos?.dia);
    const referencia = datos.referencia ? referenciaRetiro(datos.referencia) : null;
    return allQuery(`SELECT ${resumen} ${origen}
        WHERE p.inicio >= ($1::date::timestamp AT TIME ZONE 'America/La_Paz')
          AND p.inicio < (($1::date + 1)::timestamp AT TIME ZONE 'America/La_Paz')
          AND ($2::text IS NULL OR p.referencia = $2)
        ORDER BY p.inicio, p.referencia`, [dia, referencia]);
}

async function leerPedido(referencia, bloquear = false) {
    const pedido = await getQuery(`SELECT ${resumen}, p.lineas ${origen}
        WHERE p.referencia = $1 ${bloquear ? 'FOR UPDATE OF p' : ''}`, [referencia]);
    if (!pedido) throw errorRetiro(404, 'Pedido de retiro inexistente.');
    return pedido;
}

// La venta comprueba que las opciones estén activas. Aquí también se exige
// que sigan asignadas al producto y se respeten los grupos obligatorios.
async function validarCatalogo(items) {
    const ids = items.map(item => item.productoId);
    const grupos = await allQuery(`SELECT pg.producto_id, g.tipo_seleccion, g.es_obligatorio,
        ARRAY(SELECT o.id FROM modificadores_opciones o WHERE o.grupo_id = g.id AND o.activo = 1) AS opciones
        FROM producto_grupos_modificadores pg JOIN grupos_modificadores g ON g.id = pg.grupo_id
        WHERE pg.producto_id = ANY($1::bigint[]) AND g.activo = 1`, [ids]);
    for (const item of items) {
        const pendientes = new Set(item.modificadores);
        for (const grupo of grupos) {
            if (Number(grupo.producto_id) !== item.productoId) continue;
            const cantidad = grupo.opciones.filter(id => pendientes.delete(Number(id))).length;
            if ((grupo.es_obligatorio && !cantidad) || (grupo.tipo_seleccion === 'unica' && cantidad > 1)) {
                throw errorRetiro(422, 'Revisa los grupos obligatorios y de selección única.');
            }
        }
        if (pendientes.size) throw errorRetiro(422, 'Hay opciones no disponibles para el producto.');
    }
    const baja = await getQuery(`SELECT 1 FROM combo_componentes c JOIN productos p ON p.id = c.componente_producto_id
        WHERE c.combo_producto_id = ANY($1::bigint[]) AND p.activo IS DISTINCT FROM 1 LIMIT 1`, [ids]);
    if (baja) throw errorRetiro(422, 'Un componente del combo ya no está disponible.');
}

async function comparar(pedido, plan) {
    const ids = Object.values(plan.consumoAcumuladoInsumos).map(item => item.insumoId);
    if (ids.length && await getQuery(`SELECT 1 FROM insumos
        WHERE id = ANY($1::bigint[]) AND activo IS DISTINCT FROM 1 LIMIT 1`, [ids])) {
        throw errorRetiro(422, 'Un insumo del pedido ya no está disponible.');
    }
    const actual = resumenCotizacion(plan);
    const diferencias = actual.lineas.flatMap((linea, i) =>
        isDeepStrictEqual(linea, pedido.lineas[i]) ? [] : [i]);
    return {
        ...actual, diferencias,
        cotizacion: huella([pedido.referencia, pedido.version, actual])
    };
}

async function recuperarRetiro(usuario, datos) {
    await autorizar(usuario);
    const pedido = await leerPedido(referenciaRetiro(datos?.referencia));
    if (['cancelado', 'retirado'].includes(pedido.estado)) return { pedido, actual: null, impedimento: null };
    const items = itemsGuardados(pedido.lineas);
    let actual = null;
    try {
        await validarCatalogo(items);
        const plan = await planificarVenta(items);
        actual = await comparar(pedido, plan);
        await validarDisponibilidadVenta(plan.consumoAcumuladoInsumos, plan.itemsProcesados);
        return { pedido, actual, impedimento: null };
    } catch (error) {
        if (error.code || !(error.constructor === Error || error instanceof RangeError)) throw error;
        return { pedido, actual, impedimento: error.message };
    }
}

async function cobrar(usuario, pedido, op) {
    const items = itemsGuardados(pedido.lineas);
    const venta = await registrarVentaCompleta({
        ...op.pago, cajaId: op.cajaId, usuarioId: usuario.id, items, claveVenta: op.clave,
        descripcion: 'Retiro ' + pedido.referencia, canalVenta: 'local', tipoComprobante: 'recibo',
        async verificarCotizacion(plan) {
            await validarCatalogo(items);
            const actual = await comparar(pedido, plan);
            if (op.cotizacion !== actual.cotizacion) throw errorRetiro(409, 'La cotización cambió. Recupera el pedido.');
            if (actual.diferencias.length && !op.aceptarCambios) {
                throw errorRetiro(409, 'Acepta los cambios del catálogo antes de confirmar el retiro.');
            }
        }
    });
    // Un reintento propio se resuelve por operaciones_retiro antes de llegar a ventas.
    if (venta.repetida) throw errorRetiro(409, 'La clave ya corresponde a otra venta.');
    return venta.movimientoId;
}

async function aplicar(usuario, op) {
    if (op.tipo === 'reservar') {
        await validarCatalogo(op.items);
        const { lineas, total } = resumenCotizacion(await planificarVenta(op.items));
        const fila = await getQuery(`INSERT INTO pedidos_retiro (inicio, fin, estado, lineas, total_estimado)
            VALUES ($1::timestamp AT TIME ZONE 'America/La_Paz', $2::timestamp AT TIME ZONE 'America/La_Paz',
                    'reservado', $3, $4) RETURNING referencia`,
        [op.dia + ' ' + op.desde, op.dia + ' ' + op.hasta, JSON.stringify(lineas), total]);
        return fila.referencia;
    }
    const pedido = await leerPedido(op.referencia, true);
    const estado = siguienteEstado(pedido, op);
    const ventaId = op.tipo === 'cobrar' ? await cobrar(usuario, pedido, op) : null;
    await runQuery(`UPDATE pedidos_retiro SET estado = $2, version = version + 1, venta_id = $3,
        inicio = COALESCE($4::timestamp AT TIME ZONE 'America/La_Paz', inicio),
        fin = COALESCE($5::timestamp AT TIME ZONE 'America/La_Paz', fin)
        WHERE referencia = $1`, [op.referencia, estado, ventaId,
        op.dia ? op.dia + ' ' + op.desde : null, op.dia ? op.dia + ' ' + op.hasta : null]);
    return pedido.referencia;
}

async function resultado(referencia, tipo, repetida) {
    const pedido = await leerPedido(referencia);
    const venta = tipo === 'cobrar' ? await getQuery(`SELECT id AS "movimientoId", clave_venta AS "claveVenta",
        monto AS "montoTotal", metodo_pago AS "metodoPago", monto_efectivo AS "montoEfectivo",
        monto_qr AS "montoQr", monto_recibido AS recibido, cambio, tipo_comprobante AS "tipoComprobante"
        FROM movimientos WHERE id = $1`, [pedido.movimientoId]) : null;
    return { pedido, repetida, venta };
}

async function modificarRetiro(usuario, tipo, datos) {
    const op = operacionRetiro(tipo, datos);
    const firma = huella(op);
    return enTransaccion(async () => {
        await autorizar(usuario);
        await runQuery("SELECT pg_advisory_xact_lock(hashtextextended('retiro:' || $1, 0))", [op.clave]);
        const previa = await getQuery('SELECT referencia, actor_id, huella FROM operaciones_retiro WHERE clave = $1', [op.clave]);
        if (previa) {
            if (String(previa.actor_id) !== String(usuario.id) || previa.huella !== firma) {
                throw errorRetiro(409, 'La clave ya se usó con otro operador o solicitud.');
            }
            return resultado(previa.referencia, op.tipo, true);
        }
        const referencia = await aplicar(usuario, op);
        await runQuery(`INSERT INTO operaciones_retiro (clave, referencia, version, actor_id, tipo, inicio, fin, motivo, huella)
            SELECT $1, referencia, version, $2, $3, inicio, fin, $4, $5 FROM pedidos_retiro WHERE referencia = $6`,
        [op.clave, usuario.id, op.tipo, op.motivo ?? null, firma, referencia]);
        return resultado(referencia, op.tipo, false);
    });
}

module.exports = { rolesRetiro, agendaRetiro, recuperarRetiro, modificarRetiro };
