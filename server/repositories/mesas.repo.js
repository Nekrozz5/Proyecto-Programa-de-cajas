const { createHash } = require('node:crypto');
const { sedeOperacion, exigirTurno } = require('./sucursales.repo');
const { isDeepStrictEqual } = require('node:util');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { allQuery, getQuery, enTransaccion } = require('./db');
const { buscarVentaRepetida, cotizarLineasVenta, registrarVentaCompleta } = require('./ventas.repo');
const { centavosABolivianos } = require('../../lib/dinero');
const {
    errorMesa, identificarMesa, turnoMesa, referenciaCuenta, pedidoMesa, validarOpciones, lineasPublicas, pagoMesa
} = require('../domain/mesas');

function huella(datos) {
    return createHash('sha256').update(JSON.stringify(datos)).digest('hex');
}

async function autorizar(usuarioId, soloAdmin = false) {
    await sedeOperacion(usuarioId ?? null, soloAdmin);
    const { tenantId } = exigirContextoTenant();
    const actor = await getQuery(
        'SELECT id, rol FROM usuarios WHERE id = $1 AND tenant_id = $2 AND activo = 1 FOR SHARE',
        [usuarioId, tenantId]
    );
    const admin = ['admin', 'propietario'].includes(actor?.rol);
    if (!admin && (soloAdmin || actor?.rol !== 'user')) throw errorMesa(403, 'Sin permiso para operar mesas.');
    return { id: Number(actor.id), admin };
}

async function turnoAutorizado(actor, ref, admitirCerrada = false) {
    await exigirTurno(ref.cajaId, actor.id);
    const caja = await getQuery(
        'SELECT usuario_id, estado, veces_reabierta FROM cajas WHERE id = $1 FOR NO KEY UPDATE', [ref.cajaId]
    );
    if (!caja || (!actor.admin && Number(caja.usuario_id) !== actor.id)) {
        throw errorMesa(403, 'Sin permiso para ese turno.');
    }
    if (!admitirCerrada && (caja.estado !== 'abierta' || caja.veces_reabierta !== ref.apertura)) {
        throw errorMesa(409, 'La apertura del turno ya no está vigente.');
    }
    return caja;
}

async function crearMesa(usuarioId, datos) {
    return enTransaccion(async () => {
        await autorizar(usuarioId, true);
        const { zona, numero } = identificarMesa(datos);
        const mesa = await getQuery(
            'INSERT INTO mesas (zona, numero) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id AS "mesaId", zona, numero',
            [zona, numero]
        );
        if (!mesa) throw errorMesa(409, 'Ya existe esa mesa en la zona.');
        return mesa;
    });
}

function cuentaPublica(cuenta, titularId) {
    return {
        mesaId: cuenta.mesa_id, cuentaId: cuenta.id, version: cuenta.version,
        cajaId: Number(cuenta.caja_id), apertura: cuenta.apertura, titularId: Number(titularId),
        abiertaPor: Number(cuenta.abierta_por), abiertaEn: cuenta.abierta_en.toISOString(),
        ocupacion: cuenta.ocupacion, lineas: cuenta.lineas, totalEstimado: cuenta.total_estimado
    };
}

async function listarMesas(usuarioId, datos) {
    return enTransaccion(async () => {
        const actor = await autorizar(usuarioId);
        const ref = turnoMesa(datos);
        await turnoAutorizado(actor, ref);
        const filas = await allQuery(`
            SELECT m.id AS "mesaId", m.zona, m.numero, c.*, t.usuario_id AS titular
            FROM mesas m LEFT JOIN cuentas_mesa c ON c.mesa_id = m.id AND c.venta_id IS NULL
            LEFT JOIN cajas t ON t.id = c.caja_id
            ORDER BY lower(m.zona), m.numero
        `);
        return filas.map(fila => ({
            mesaId: fila.mesaId, zona: fila.zona, numero: fila.numero,
            estado: fila.id ? 'ocupada' : 'libre', ocupacion: fila.ocupacion ?? 0,
            cuenta: fila.id && (actor.admin || Number(fila.titular) === actor.id) ? cuentaPublica(fila, fila.titular) : null
        }));
    });
}

async function comprobarOpciones(lineas) {
    const productos = [...new Set(lineas.map(l => l.productoId))];
    // El catálogo bloquea el producto al reasignar grupos. Incluir también los que aún no tienen grupo.
    await allQuery('SELECT id FROM productos WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE', [productos]);
    const grupos = await allQuery(`
        SELECT p.producto_id, g.tipo_seleccion, g.es_obligatorio,
               ARRAY(SELECT o.id FROM modificadores_opciones o WHERE o.grupo_id = g.id AND o.activo = 1) AS opciones
        FROM producto_grupos_modificadores p JOIN grupos_modificadores g ON g.id = p.grupo_id
        WHERE p.producto_id = ANY($1::bigint[]) AND g.activo = 1
        ORDER BY p.producto_id, g.id FOR SHARE OF p, g
    `, [productos]);
    validarOpciones(lineas, grupos);
}

function itemsVenta(lineas) {
    return lineas.map(({ productoId, cantidad, modificadoresIds }) => ({
        productoId, cantidad, modificadores: modificadoresIds.map(id => ({ id }))
    }));
}

async function bloquearCuenta(ref) {
    const cuenta = await getQuery(`
        SELECT * FROM cuentas_mesa WHERE id = $1 AND mesa_id = $2 AND caja_id = $3 AND apertura = $4 FOR UPDATE
    `, [ref.cuentaId, ref.mesaId, ref.cajaId, ref.apertura]);
    if (!cuenta || cuenta.version !== ref.version || cuenta.venta_id) {
        throw errorMesa(409, 'La cuenta cambió o ya se cerró. Recarga las mesas.');
    }
    return cuenta;
}

async function guardarCuentaMesa(usuarioId, datos) {
    return enTransaccion(async () => {
        const actor = await autorizar(usuarioId);
        const ref = referenciaCuenta(datos);
        const caja = await turnoAutorizado(actor, ref);
        const pedido = pedidoMesa(datos);
        const firma = huella([actor.id, ref, pedido]);
        if (ref.version === 0) {
            const mesa = await getQuery('SELECT id FROM mesas WHERE id = $1 FOR UPDATE', [ref.mesaId]);
            if (!mesa) throw errorMesa(404, 'Mesa inexistente.');
            const abierta = await getQuery('SELECT * FROM cuentas_mesa WHERE mesa_id = $1 AND venta_id IS NULL', [mesa.id]);
            if (abierta?.huella_apertura === firma) return cuentaPublica(abierta, caja.usuario_id);
            if (abierta) throw errorMesa(409, 'Mesa ocupada. Recarga las mesas.');
        } else {
            await bloquearCuenta(ref);
        }

        await comprobarOpciones(pedido.lineas);
        const { brutoCentavos, itemsProcesados } = await cotizarLineasVenta(itemsVenta(pedido.lineas));
        if (brutoCentavos <= 0) throw errorMesa(400, 'El total de la cuenta debe ser positivo.');
        const valores = [ref.cuentaId, pedido.ocupacion, JSON.stringify(lineasPublicas(itemsProcesados)),
            centavosABolivianos(brutoCentavos)];
        const cuenta = ref.version === 0
            ? await getQuery(`
                INSERT INTO cuentas_mesa (id, ocupacion, lineas, total_estimado, mesa_id, caja_id, apertura, abierta_por, huella_apertura)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *
            `, [...valores, ref.mesaId, ref.cajaId, ref.apertura, actor.id, firma])
            : await getQuery(`
                UPDATE cuentas_mesa SET ocupacion = $2, lineas = $3, total_estimado = $4, version = version + 1
                WHERE id = $1 RETURNING *
            `, valores);
        if (!cuenta) throw errorMesa(409, 'La cuenta o la mesa ya está registrada.');
        return cuentaPublica(cuenta, caja.usuario_id);
    });
}

async function cobrarMesa(usuarioId, datos) {
    return enTransaccion(async () => {
        const actor = await autorizar(usuarioId);
        const ref = referenciaCuenta(datos);
        const pago = pagoMesa(datos.pago);
        const firma = huella([actor.id, ref, pago]);
        // Igual que mostrador, tomar primero la clave de venta y después el turno.
        const previa = await buscarVentaRepetida(pago.claveVenta, actor.id, ref.cajaId);
        await turnoAutorizado(actor, ref, Boolean(previa));
        if (previa) {
            const original = await getQuery('SELECT huella_cobro FROM cuentas_mesa WHERE venta_id = $1', [previa.movimientoId]);
            if (original?.huella_cobro !== firma) throw errorMesa(409, 'La clave ya se usó para otro cobro.');
            return previa;
        }

        const cuenta = await bloquearCuenta(ref);
        await comprobarOpciones(cuenta.lineas);
        const venta = await registrarVentaCompleta({
            ...pago, cajaId: ref.cajaId, usuarioId: actor.id, items: itemsVenta(cuenta.lineas),
            descripcion: 'Venta en mesa', canalVenta: 'local'
        });
        // Todavía no hay commit. También detecta precios que se compensan entre líneas.
        if (!isDeepStrictEqual(lineasPublicas(venta.items), cuenta.lineas)) {
            throw errorMesa(409, 'El catálogo cambió. Revisa y guarda la cuenta antes de cobrar.');
        }
        const cerrada = await getQuery(`
            UPDATE cuentas_mesa SET venta_id = $2, huella_cobro = $3, version = version + 1
            WHERE id = $1 AND venta_id IS NULL RETURNING id
        `, [ref.cuentaId, venta.movimientoId, firma]);
        if (!cerrada) throw errorMesa(409, 'No se pudo cerrar la cuenta.');
        const { movimientoId, claveVenta, montoTotal, metodoPago, montoEfectivo, montoQr, cambio, tipoComprobante, nroFactura } = venta;
        return { movimientoId, claveVenta, montoTotal, metodoPago, montoEfectivo, montoQr, cambio, tipoComprobante, nroFactura, repetida: false };
    });
}

module.exports = { crearMesa, listarMesas, guardarCuentaMesa, cobrarMesa };
