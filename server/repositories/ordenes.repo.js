const { createHash } = require('node:crypto');
const { sedeOperacion } = require('./sucursales.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { enTransaccion, runQuery, getQuery, allQuery } = require('./db');
const { registrarCompraInsumo } = require('./inventario.repo');
const { validarCantidadBase, valorarCantidad, calcularCantidadBase } = require('../domain/costos');
const {
    ROLES_COMPRAS, exigir, texto, uuid, entero, normalizarOrden, normalizarRecepcion, saldos, prepararEntrega
} = require('../domain/ordenes');

// El actor procede del wrapper. Volver a verificar su permiso vigente dentro de la transacción.
function conAcceso(actor, operar) {
    return enTransaccion(async () => {
        const { tenantId } = exigirContextoTenant();
        await sedeOperacion(actor?.id ?? null, true);
        exigir(actor?.tenantId === tenantId && actor?.id, 'Acceso denegado.', 403);
        const usuario = await getQuery(
            'SELECT id, rol FROM usuarios WHERE tenant_id = $1 AND id = $2 AND activo = 1 FOR SHARE',
            [tenantId, entero(actor.id)]
        );
        exigir(usuario && ROLES_COMPRAS.includes(usuario.rol), 'Acceso denegado.', 403);
        return operar(usuario.id);
    });
}

// Los campos y su orden se fijan al normalizar. No se firma el objeto libre del cliente.
function huella(actorId, entrada) {
    return createHash('sha256').update(JSON.stringify([actorId, entrada])).digest('hex');
}

const cabecera = `referencia, numero, estado, proveedor_nombre AS "proveedorNombre",
    proveedor_nit AS "proveedorNit", creada_por AS "creadaPor", creada_en AS "creadaEn",
    emitida_por AS "emitidaPor", emitida_en AS "emitidaEn", cancelada_por AS "canceladaPor",
    cancelada_en AS "canceladaEn", motivo_cancelacion AS "motivoCancelacion"`;

async function buscarOrden(referencia, escritura = false) {
    const orden = await getQuery(
        `SELECT ${cabecera} FROM ordenes_compra WHERE referencia = $1 ${escritura ? 'FOR UPDATE' : 'FOR SHARE'}`,
        [referencia]
    );
    exigir(orden, 'Orden no encontrada.', 404);
    return orden;
}

// Leer los acumulados después de bloquear la cabecera, en una consulta separada.
async function leerLineas(orden) {
    const filas = await allQuery(`
        SELECT l.linea, l.insumo_id AS "insumoId", l.insumo_nombre AS "insumoNombre",
               l.unidad_base AS "unidadBase", l.presentacion_id AS "presentacionId",
               l.unidad, l.factor_base AS "factorBase", l.pedido, l.precio_acordado AS "precioAcordado",
               COALESCE(sum(r.cantidad), 0) AS recibido
        FROM ordenes_compra_lineas l LEFT JOIN ordenes_compra_recepciones r USING (orden, linea)
        WHERE l.orden = $1 GROUP BY l.orden, l.linea, l.insumo_id, l.insumo_nombre, l.unidad_base,
            l.presentacion_id, l.unidad, l.factor_base, l.pedido, l.precio_acordado ORDER BY l.linea`, [orden.referencia]);
    return filas.map(fila => saldos({
        ...fila, insumoId: entero(fila.insumoId),
        presentacionId: fila.presentacionId == null ? null : entero(fila.presentacionId)
    }, orden.estado === 'cancelada'));
}

async function detalle(referencia) {
    const orden = await buscarOrden(referencia);
    const lineas = await leerLineas(orden);
    const compras = await allQuery(`
        SELECT r.clave, r.linea, r.cantidad, r.compra_id AS "compraId",
               m.fecha_hora AS fecha, m.usuario_id AS "usuarioId", m.cantidad AS "cantidadBase",
               m.presentacion_id AS "presentacionId", m.nombre_presentacion_snapshot AS "nombrePresentacion",
               m.factor_base_snapshot AS "factorBase", m.monto_total_compra AS "costoTotal",
               m.costo_unitario AS "costoUnitarioBase", m.costo_promedio_resultante AS cpp
        FROM ordenes_compra_recepciones r JOIN movimientos_insumos m ON m.id = r.compra_id
        WHERE r.orden = $1 ORDER BY r.compra_id`, [referencia]);
    const recepciones = compras.map(compra => {
        const fila = lineas[compra.linea - 1];
        const totalAcordado = valorarCantidad(compra.cantidad, fila.precioAcordado);
        const basePedida = fila.presentacionId ? calcularCantidadBase(compra.cantidad, fila.factorBase) : compra.cantidad;
        return {
            ...compra, presentacionId: compra.presentacionId == null ? null : entero(compra.presentacionId),
            totalAcordado, cambioContenido: basePedida !== compra.cantidadBase,
            cambioCosto: totalAcordado !== compra.costoTotal
        };
    });
    return { ...orden, lineas, recepciones };
}

function listarOrdenes(actor, antesDe = null) {
    return conAcceso(actor, () => allQuery(
        `SELECT ${cabecera} FROM ordenes_compra WHERE ($1::bigint IS NULL OR numero < $1)
         ORDER BY numero DESC LIMIT 50`, [antesDe == null ? null : entero(antesDe)]
    ));
}

function obtenerOrden(actor, referencia) {
    return conAcceso(actor, () => detalle(uuid(referencia)));
}

async function agregarLinea(referencia, linea, datos) {
    const { insumoId, presentacionId, pedido, precioAcordado } = datos;
    const insumo = await getQuery('SELECT nombre, unidad_medida FROM insumos WHERE id = $1 AND activo = 1 FOR SHARE',
        [insumoId]);
    exigir(insumo, 'Insumo inexistente o inactivo.', 404);
    const presentacion = presentacionId && await getQuery(
        `SELECT nombre, cantidad_base::text AS factor FROM presentaciones_stock
         WHERE id = $1 AND insumo_id = $2 AND activo = 1 FOR SHARE`, [presentacionId, insumoId]);
    exigir(!presentacionId || presentacion, 'Presentación ajena al insumo o inactiva.');
    const factor = presentacion ? validarCantidadBase(presentacion.factor) : 1;
    await runQuery(`
        INSERT INTO ordenes_compra_lineas (orden, linea, insumo_id, insumo_nombre, unidad_base,
            presentacion_id, unidad, factor_base, pedido, precio_acordado)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [referencia, linea, insumoId, insumo.nombre, insumo.unidad_medida, presentacionId,
        presentacion?.nombre ?? insumo.unidad_medida, factor, pedido, precioAcordado]);
}

function crearOrden(actor, datos) {
    return conAcceso(actor, async id => {
        const entrada = normalizarOrden(datos);
        const { referencia, proveedorNombre, proveedorNit, lineas } = entrada;
        const firma = huella(id, entrada);
        const alta = await runQuery(`
            INSERT INTO ordenes_compra (referencia, huella, proveedor_nombre, proveedor_nit, creada_por)
            VALUES ($1,$2,$3,$4,$5) ON CONFLICT (referencia) DO NOTHING`,
        [referencia, firma, proveedorNombre, proveedorNit, id]);
        if (!alta.changes) {
            const previa = await getQuery('SELECT huella FROM ordenes_compra WHERE referencia = $1', [referencia]);
            exigir(previa?.huella === firma, 'Referencia utilizada para otra orden.', 409);
        } else {
            for (const [indice, fila] of lineas.entries()) await agregarLinea(referencia, indice + 1, fila);
        }
        return detalle(referencia);
    });
}

function emitirOrden(actor, referencia) {
    return conAcceso(actor, async id => {
        const orden = await buscarOrden(uuid(referencia), true);
        if (!orden.emitidaEn) {
            exigir(orden.estado === 'borrador', 'Solo se emiten borradores.', 409);
            await runQuery(`UPDATE ordenes_compra SET estado = 'emitida', emitida_por = $2,
                emitida_en = clock_timestamp() WHERE referencia = $1`, [orden.referencia, id]);
        }
        return detalle(orden.referencia);
    });
}

function cancelarOrden(actor, datos) {
    return conAcceso(actor, async id => {
        const orden = await buscarOrden(uuid(datos?.referencia), true);
        const motivo = texto(datos.motivo, 250, 'el motivo de cancelación');
        if (orden.estado === 'cancelada') {
            exigir(orden.motivoCancelacion === motivo && orden.canceladaPor === id,
                'La orden ya fue cancelada.', 409);
        } else {
            exigir(orden.estado !== 'recibida', 'No hay saldo pendiente para cancelar.', 409);
            await runQuery(`UPDATE ordenes_compra SET estado = 'cancelada', cancelada_por = $2,
                cancelada_en = clock_timestamp(), motivo_cancelacion = $3 WHERE referencia = $1`,
            [orden.referencia, id, motivo]);
        }
        return detalle(orden.referencia);
    });
}

function recibirOrden(actor, datos) {
    return conAcceso(actor, async id => {
        const entrega = normalizarRecepcion(datos);
        const { referencia, clave, linea, cantidad, costoTotal, factura, fechaVencimiento } = entrega;
        const firma = huella(id, entrega);
        const orden = await buscarOrden(referencia, true);
        const previa = await getQuery('SELECT huella, compra_id FROM ordenes_compra_recepciones WHERE clave = $1', [clave]);
        if (previa) {
            exigir(previa.huella === firma, 'Clave utilizada para otra entrega.', 409);
            return { ...await detalle(referencia), compraId: previa.compra_id, repetida: true };
        }
        const { fila, estado, presentacion } = prepararEntrega(orden, await leerLineas(orden), entrega);
        const insumo = await getQuery(
            'SELECT unidad_medida FROM insumos WHERE id = $1 AND activo = 1 FOR NO KEY UPDATE', [fila.insumoId]);
        exigir(insumo?.unidad_medida === fila.unidadBase, 'Insumo inactivo o unidad base modificada.', 409);

        // registrarCompraInsumo reutiliza el cliente transaccional, incluido el recálculo de recetas.
        const compra = await registrarCompraInsumo(fila.insumoId, cantidad, costoTotal,
            `Orden de compra #${orden.numero}`, orden.proveedorNombre,
            { ...factura, proveedorNit: orden.proveedorNit, usuarioId: id }, fechaVencimiento, presentacion);
        const vinculo = await runQuery(`
            INSERT INTO ordenes_compra_recepciones (clave, huella, orden, linea, cantidad, compra_id)
            VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (clave) DO NOTHING`,
        [clave, firma, referencia, linea, cantidad, compra.compraId]);
        // Una misma clave simultánea en otra orden debe revertir también la compra.
        exigir(vinculo.changes, 'Clave utilizada para otra entrega.', 409);
        await runQuery('UPDATE ordenes_compra SET estado = $2 WHERE referencia = $1', [referencia, estado]);
        return { ...await detalle(referencia), compraId: compra.compraId, repetida: false };
    });
}

module.exports = { crearOrden, obtenerOrden, listarOrdenes, emitirOrden, cancelarOrden, recibirOrden };
