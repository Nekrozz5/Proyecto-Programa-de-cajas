const { createHash } = require('node:crypto');
const { sedeOperacion } = require('./sucursales.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { allQuery, getQuery, runQuery, enTransaccion } = require('./db');
const { cmvLineaSql } = require('./reportes.repo');
const { normalizarSolicitud, validarVenta, calcularDevolucion, rechazar } = require('../domain/devoluciones');
const { centavosABolivianos, bolivianosACentavos, sumarCentavos } = require('../../lib/dinero');

const huella = valor => createHash('sha256').update(JSON.stringify(valor)).digest('hex');

async function autorizar(usuario) {
    await sedeOperacion(usuario?.id ?? null, true);
    const { tenantId } = exigirContextoTenant();
    if (usuario?.tenantId !== tenantId) rechazar('Negocio no autorizado.', 403);
    const actor = await getQuery(`
        SELECT id, rol FROM usuarios WHERE id = $1 AND tenant_id = $2 AND activo = 1
          AND rol IN ('admin', 'propietario') FOR SHARE
    `, [usuario.id, tenantId]);
    if (!actor || actor.rol !== usuario.rol) rechazar('Sin permiso para devolver ventas.', 403);
    return actor;
}

async function cargarVenta(ventaId) {
    // Mismo orden que la anulación. Leer el saldo en consultas posteriores al bloqueo.
    const venta = await getQuery(`
        SELECT id, caja_id, tipo, categoria_contable, estado, canal_venta, metodo_pago,
               subtotal_bruto::text, descuento_total::text, monto::text, monto_efectivo::text, monto_qr::text,
               tipo_comprobante, nro_factura, cuf_autorizacion, fiscal_ambito, codigo_control, fecha_factura,
               iva_porcentaje, it_porcentaje, iva_monto, it_monto
        FROM movimientos WHERE id = $1 FOR UPDATE
    `, [ventaId]);
    if (!venta) rechazar('Venta no encontrada.', 404);
    venta.solicitud_fiscal = Boolean(await getQuery('SELECT 1 FROM solicitudes_fiscales WHERE movimiento_id = $1', [ventaId]));
    validarVenta(venta);
    const caja = await getQuery('SELECT estado, veces_reabierta FROM cajas WHERE id = $1 FOR NO KEY UPDATE', [venta.caja_id]);
    if (caja?.estado !== 'abierta') rechazar('El turno original está cerrado.');

    const detalles = await allQuery(`
        SELECT d.id AS detalle_id, d.producto_id, p.nombre, d.cantidad::text, d.subtotal::text,
               d.consumo_congelado, (${cmvLineaSql})::text AS costo_total,
               EXISTS (SELECT 1 FROM detalle_movimientos_combos WHERE detalle_movimiento_id = d.id) AS es_combo,
               (SELECT string_agg(nombre, ', ' ORDER BY id) FROM detalle_movimientos_modificadores
                 WHERE detalle_movimiento_id = d.id) AS modificadores, prev.*
        FROM detalle_movimientos d JOIN productos p ON p.id = d.producto_id
        CROSS JOIN LATERAL (
            SELECT COALESCE(SUM(cantidad), 0)::text AS devuelta,
                   COALESCE(SUM(neto), 0)::text AS neto_devuelto,
                   COALESCE(SUM(descuento), 0)::text AS descuento_devuelto,
                   COALESCE(SUM(costo), 0)::text AS costo_devuelto
            FROM devoluciones_detalle WHERE detalle_id = d.id
        ) prev
        WHERE d.movimiento_id = $1 ORDER BY d.id
    `, [ventaId]);
    const pagos = await allQuery(`
        SELECT p.id, p.metodo_pago, p.monto::text,
               COALESCE((SELECT SUM(r.monto) FROM movimientos_pagos r WHERE r.pago_origen_id = p.id), 0)::text AS devuelto
        FROM movimientos_pagos p WHERE p.movimiento_id = $1 ORDER BY p.id
    `, [ventaId]);
    const consumos = await allQuery(`
        SELECT id, insumo_id, cantidad::text, costo_unitario::text, monto_total_compra::text AS valor
        FROM movimientos_insumos WHERE movimiento_id = $1 AND tipo = 'consumo_venta' ORDER BY insumo_id FOR SHARE
    `, [ventaId]);
    return { venta, detalles, pagos, consumos, reapertura: caja.veces_reabierta };
}

async function reponerInventario(plan, movimientoId, actorId, motivo) {
    for (const cupo of plan.cupos.sort((a, b) => a.productoId - b.productoId)) {
        const { changes } = await runQuery(`
            UPDATE productos SET limite_unidades_restante = limite_unidades_restante::text::numeric + $2::numeric
            WHERE id = $1 AND tipo_inventario = 'combo' AND limite_maximo_activo = 1
              AND limite_unidades_total IS NOT DISTINCT FROM $3
              AND fecha_inicio_vigencia IS NOT DISTINCT FROM $4 AND fecha_fin_vigencia IS NOT DISTINCT FROM $5
              AND limite_unidades_restante::text::numeric + $2::numeric <= limite_unidades_total::text::numeric
        `, [cupo.productoId, cupo.cantidad, cupo.limite, cupo.inicio, cupo.fin]);
        if (!changes) rechazar('El cupo del combo cambió o no admite la reposición.');
    }
    for (const r of plan.reingresos.sort((a, b) => a.insumoId - b.insumoId)) {
        const cantidad = r.unidades / 10000;
        const { changes } = await runQuery(`
            WITH repuesto AS (
                UPDATE insumos SET stock_actual = ROUND(stock_actual::text::numeric + $2::numeric, 4)
                WHERE id = $1 RETURNING id, stock_actual, costo_por_unidad
            )
            INSERT INTO movimientos_insumos (insumo_id, movimiento_id, usuario_id, tipo, cantidad, stock_resultante,
                costo_unitario, costo_promedio_resultante, monto_total_compra, motivo, movimiento_origen_id)
            SELECT id, $3, $4, 'reingreso_devolucion', $2, stock_actual, $5, costo_por_unidad, $6, $7, $8 FROM repuesto
        `, [r.insumoId, cantidad, movimientoId, actorId, r.costo, centavosABolivianos(r.centavos), motivo, r.origenId]);
        if (!changes) rechazar('No se pudo reponer el insumo de la venta.');
    }
}

async function guardar(actor, solicitud, firma, cajaId, plan) {
    const { ventaId, motivo, clave } = solicitud;
    const { monto, descuento, destinos } = plan;
    const pagos = destinos.filter(p => p.monto > 0);
    const metodo = pagos.length === 2 ? 'mixto' : pagos[0].metodo;
    const porMedio = medio => pagos.find(p => p.metodo === medio)?.monto ?? 0;
    const bruto = centavosABolivianos(sumarCentavos(bolivianosACentavos(monto), bolivianosACentavos(descuento)));
    const { lastID } = await runQuery(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, subtotal_bruto, descuento_total,
            monto, metodo_pago, monto_efectivo, monto_qr, tipo_comprobante, descripcion)
        VALUES ($1, $2, 'egreso', 'devolucion', $3, $4, $5, $6, $7, $8, 'recibo', $9) RETURNING id
    `, [cajaId, actor.id, bruto, descuento, monto, metodo, porMedio('efectivo'), porMedio('qr'),
        'Devolución de venta #' + ventaId + ' · ' + motivo]);
    const resultado = {
        ventaId, movimientoId: Number(lastID), clave, monto, destinos: pagos,
        lineas: lineasPublicas(plan), estado: 'registrada_internamente'
    };
    await runQuery(`
        INSERT INTO devoluciones (movimiento_id, venta_id, clave, huella, rol_autorizante, motivo, resultado)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [lastID, ventaId, clave, firma, actor.rol, motivo, resultado]);
    for (const linea of plan.lineas) {
        await runQuery(`
            INSERT INTO devoluciones_detalle (movimiento_id, detalle_id, cantidad, reponer, neto, descuento, costo)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [lastID, linea.detalleId, linea.cantidad, linea.reponer, linea.monto, linea.descuento, linea.costo]);
    }
    for (const pago of pagos) {
        await runQuery(`
            INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto, pago_origen_id) VALUES ($1, $2, $3, $4)
        `, [lastID, pago.metodo, pago.monto, pago.pagoId]);
    }
    await reponerInventario(plan, lastID, actor.id, motivo);
    await runQuery(`
        INSERT INTO eventos_auditoria (entidad, entidad_id, evento, despues, actor_id, motivo)
        VALUES ('movimientos', $1, 'devolucion', $2, $3, $4)
    `, [lastID, resultado, actor.id, motivo]);
    return { ...resultado, repetida: false };
}

function lineasPublicas(plan) {
    return plan.lineas.map(({ detalleId, cantidad, reponer, monto }) => ({ detalleId, cantidad, reponer, monto }));
}

async function procesar(usuario, datos, registrar) {
    return enTransaccion(async () => {
        const actor = await autorizar(usuario);
        const solicitud = normalizarSolicitud(datos, registrar);
        const firma = huella([usuario.tenantId, actor.id, solicitud]);
        if (registrar) {
            await runQuery('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['devolucion:' + solicitud.clave]);
            const previa = await getQuery('SELECT huella, resultado FROM devoluciones WHERE clave = $1', [solicitud.clave]);
            if (previa) {
                if (firma !== previa.huella) rechazar('La clave ya identifica otra devolución.');
                return { ...previa.resultado, repetida: true };
            }
        }
        const historico = await cargarVenta(solicitud.ventaId);
        let plan;
        try {
            plan = calcularDevolucion(historico, solicitud.lineas);
        } catch (error) {
            if (error instanceof RangeError || error instanceof TypeError) rechazar('Datos históricos fuera de escala.');
            throw error;
        }
        const { ventaId } = solicitud;
        const { articulos, monto, destinos, saldo } = plan;
        const revision = huella([usuario.tenantId, actor.id, ventaId, historico.reapertura, plan]);
        if (!registrar) {
            return { ventaId, articulos, saldo, lineas: lineasPublicas(plan), monto, destinos, revision };
        }
        if (revision !== solicitud.revision) rechazar('Cambió la previsualización. Revisa el saldo y los destinos.');
        return guardar(actor, solicitud, firma, historico.venta.caja_id, plan);
    });
}

module.exports = {
    previsualizarDevolucion: (usuario, datos) => procesar(usuario, datos, false),
    registrarDevolucion: (usuario, datos) => procesar(usuario, datos, true)
};
