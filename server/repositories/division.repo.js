const { createHash } = require('node:crypto');
const { sedeOperacion, exigirTurno, exigirSedeUnica } = require('./sucursales.repo');
const { isDeepStrictEqual } = require('node:util');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { allQuery, getQuery, runQuery, enTransaccion } = require('./db');
const { buscarVentaRepetida, planificarVenta, registrarVentaDivision } = require('./ventas.repo');
const { errorMesa, validarOpciones, lineasPublicas } = require('../domain/mesas');
const { sumarCantidades } = require('../domain/costos');
const { solicitudDivision, distribuirCuenta, planificarParte, validarConsumosDivision } = require('../domain/division');
const { bolivianosACentavos, sumarCentavos } = require('../../lib/dinero');

async function autorizar(usuarioId, solicitud) {
    await sedeOperacion(usuarioId ?? null);
    await exigirTurno(solicitud.cajaId, usuarioId);
    const { tenantId } = exigirContextoTenant();
    if (solicitud.tenantIdEsperado !== tenantId) throw errorMesa(403, 'Negocio no autorizado.');
    const actor = await getQuery(`
        SELECT id, rol FROM usuarios WHERE tenant_id = $1 AND id = $2 AND activo = 1
          AND rol IN ('user', 'admin', 'propietario') FOR SHARE
    `, [tenantId, usuarioId]);
    if (!actor) throw errorMesa(403, 'Sin permiso para dividir cuentas.');
    return actor;
}

async function bloquearTurno(actor, solicitud) {
    const caja = await getQuery(`
        SELECT usuario_id, estado, veces_reabierta FROM cajas WHERE id = $1 FOR NO KEY UPDATE
    `, [solicitud.cajaId]);
    if (!caja || (actor.rol === 'user' && caja.usuario_id !== actor.id)) {
        throw errorMesa(403, 'Sin permiso para ese turno.');
    }
    return caja;
}

async function cargarCuenta(solicitud) {
    const cuenta = await getQuery(`
        SELECT id, mesa_id, caja_id, apertura, version, lineas, total_estimado::text, venta_id
        FROM cuentas_mesa WHERE id = $1 AND mesa_id = $2 AND caja_id = $3 AND apertura = $4 FOR UPDATE
    `, [solicitud.cuentaId, solicitud.mesaId, solicitud.cajaId, solicitud.apertura]);
    if (cuenta?.version !== solicitud.version) throw errorMesa(409, 'La cuenta cambió. Recarga las mesas.');
    return cuenta;
}

async function validarReciboInterno() {
    const configuracion = await getQuery(`
        SELECT emite_factura, proveedor_fiscal_habilitado FROM configuracion_negocio WHERE id = 1 FOR SHARE
    `);
    if (configuracion?.emite_factura === 1 || configuracion?.proveedor_fiscal_habilitado) {
        throw errorMesa(422, 'La división de cuentas solo admite recibos internos en este negocio.');
    }
}

async function congelarVenta(lineas) {
    const productos = [...new Set(lineas.map(l => l.productoId))];
    await allQuery('SELECT id FROM productos WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE', [productos]);
    const grupos = await allQuery(`
        SELECT p.producto_id, g.tipo_seleccion, g.es_obligatorio,
               ARRAY(SELECT o.id FROM modificadores_opciones o WHERE o.grupo_id = g.id AND o.activo = 1) AS opciones
        FROM producto_grupos_modificadores p JOIN grupos_modificadores g ON g.id = p.grupo_id
        WHERE p.producto_id = ANY($1::bigint[]) AND g.activo = 1
        ORDER BY p.producto_id, g.id FOR SHARE OF p, g
    `, [productos]);
    validarOpciones(lineas, grupos);
    const planVenta = await planificarVenta(lineas.map(({ productoId, cantidad, modificadoresIds }) => ({
        productoId, cantidad, modificadores: modificadoresIds.map(id => ({ id }))
    })));
    if (!isDeepStrictEqual(lineasPublicas(planVenta.itemsProcesados), lineas)) {
        throw errorMesa(409, 'El catálogo cambió. Revisa y guarda la cuenta antes de dividirla.');
    }
    return planVenta;
}

async function prepararDivision(cuenta, solicitud, actor) {
    const { modo, descuentoCentavos, motivoDescuento } = solicitud.plan;
    const bruto = bolivianosACentavos(cuenta.total_estimado);
    const partes = distribuirCuenta(cuenta.lineas, bruto, solicitud.plan, actor.rol !== 'user');
    if (solicitud.parte > partes.length) throw errorMesa(400, 'La parte no pertenece al reparto.');
    const planVenta = await congelarVenta(cuenta.lineas);
    validarConsumosDivision(planVenta, partes);
    return { modo, descuentoCentavos, motivoDescuento, partes, planVenta };
}

async function comprobarCupos({ itemsProcesados, consumosDetalle }) {
    const combos = itemsProcesados.filter(item => item.tipoInventario === 'combo');
    if (!combos.length) return;
    const actuales = await allQuery(`
        SELECT id, tipo_inventario, limite_maximo_activo, limite_unidades_total, fecha_inicio_vigencia, fecha_fin_vigencia
        FROM productos WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE
    `, [combos.map(item => item.productoId)]);
    const porId = new Map(actuales.map(producto => [String(producto.id), producto]));
    for (const [i, item] of itemsProcesados.entries()) {
        if (item.tipoInventario !== 'combo') continue;
        const actual = porId.get(String(item.productoId));
        const congelado = consumosDetalle[i];
        if (actual?.tipo_inventario !== 'combo' || Boolean(actual.limite_maximo_activo) !== congelado.cupo ||
            (congelado.cupo && (actual.limite_unidades_total !== congelado.limite ||
                (actual.fecha_inicio_vigencia?.toISOString() ?? null) !== congelado.inicio ||
                (actual.fecha_fin_vigencia?.toISOString() ?? null) !== congelado.fin))) {
            throw errorMesa(409, 'Cambió la configuración del cupo de un combo. Revisa el catálogo.');
        }
    }
}

function estadoDivision(cuenta, plan, cobros) {
    const pagos = new Map(cobros.map(cobro => [cobro.parte, cobro.resultado]));
    const partes = (plan?.partes ?? []).map(parte => ({
        ...parte, estado: pagos.has(parte.parte) ? 'pagada' : 'libre', cobro: pagos.get(parte.parte) ?? null
    }));
    const pagadas = partes.filter(parte => parte.cobro);
    const cantidadesPagadas = new Map();
    for (const parte of pagadas) {
        for (const { linea, cantidad } of parte.lineas) {
            cantidadesPagadas.set(linea, sumarCantidades(cantidadesPagadas.get(linea) ?? 0, cantidad));
        }
    }
    const brutoCentavos = bolivianosACentavos(cuenta.total_estimado);
    const descuentoCentavos = plan?.descuentoCentavos ?? 0;
    const pagadoCentavos = pagadas.reduce((total, parte) => sumarCentavos(total, parte.netoCentavos), 0);
    const netoCentavos = brutoCentavos - descuentoCentavos;
    return {
        cuentaId: cuenta.id, mesaId: cuenta.mesa_id, cajaId: Number(cuenta.caja_id), apertura: cuenta.apertura,
        version: cuenta.version, cerrada: Boolean(cuenta.venta_id),
        divisionPersistida: cobros.length > 0, modo: plan?.modo ?? null, brutoCentavos, descuentoCentavos,
        motivoDescuento: plan?.motivoDescuento ?? null, netoCentavos, pagadoCentavos,
        pendienteCentavos: netoCentavos - pagadoCentavos, partes,
        lineas: cuenta.lineas.map((linea, indice) => {
            const lineaId = indice + 1;
            const cantidadPagada = cantidadesPagadas.get(lineaId) ?? 0;
            return { ...linea, linea: lineaId, cantidadPagada, cantidadLibre: sumarCantidades(linea.cantidad, -cantidadPagada) };
        })
    };
}

async function consultarDivisionMesa(usuarioId, datos) {
    const solicitud = solicitudDivision(datos);
    return enTransaccion(async () => {
        const actor = await autorizar(usuarioId, solicitud);
        const caja = await bloquearTurno(actor, solicitud);
        const cuenta = await cargarCuenta(solicitud);
        const division = await getQuery('SELECT plan FROM divisiones_mesa WHERE cuenta_id = $1', [cuenta.id]);
        if (division) {
            if (solicitud.plan) throw errorMesa(409, 'La cuenta ya tiene un reparto confirmado. Consulta sus partes.');
            const cobros = await allQuery('SELECT parte, resultado FROM cobros_division_mesa WHERE cuenta_id = $1', [cuenta.id]);
            return estadoDivision(cuenta, division.plan, cobros);
        }
        if (cuenta.venta_id || caja.estado !== 'abierta' || caja.veces_reabierta !== solicitud.apertura) {
            throw errorMesa(409, 'La cuenta ya se cerró o cambió la apertura del turno.');
        }
        if (!solicitud.plan) return estadoDivision(cuenta, null, []);
        await validarReciboInterno();
        const plan = await prepararDivision(cuenta, solicitud, actor);
        return estadoDivision(cuenta, plan, []);
    });
}

async function cobrarParteMesa(usuarioId, datos) {
    await exigirSedeUnica();
    const solicitud = solicitudDivision(datos, true);
    return enTransaccion(async () => {
        const actor = await autorizar(usuarioId, solicitud);
        const { claveVenta } = solicitud.pago;
        const firma = createHash('sha256').update(JSON.stringify([actor.id, solicitud])).digest('hex');
        // Clave de venta antes del turno, igual que el resto de ventas en línea.
        const previa = await buscarVentaRepetida(claveVenta, actor.id, solicitud.cajaId).catch(error => {
            if (error.code || error.name !== 'Error') throw error;
            throw errorMesa(409, 'La clave ya identifica otro cobro.');
        });
        const caja = await bloquearTurno(actor, solicitud);
        if (previa) {
            const cobro = await getQuery('SELECT huella, resultado FROM cobros_division_mesa WHERE movimiento_id = $1', [previa.movimientoId]);
            if (cobro?.huella !== firma) throw errorMesa(409, 'La clave ya identifica otro cobro.');
            return { ...cobro.resultado, repetida: true };
        }
        if (caja.estado !== 'abierta' || caja.veces_reabierta !== solicitud.apertura) {
            throw errorMesa(409, 'La apertura del turno ya no está vigente.');
        }
        const cuenta = await cargarCuenta(solicitud);
        if (cuenta.venta_id) throw errorMesa(409, 'La cuenta ya se cerró.');
        const division = await getQuery('SELECT plan FROM divisiones_mesa WHERE cuenta_id = $1', [cuenta.id]);
        if (division && solicitud.plan) throw errorMesa(409, 'La cuenta ya tiene un reparto confirmado.');
        if (!division && !solicitud.plan) throw errorMesa(400, 'El primer cobro requiere el reparto de la cuenta.');

        await validarReciboInterno();
        let plan = division?.plan;
        if (!plan) {
            plan = await prepararDivision(cuenta, solicitud, actor);
            // Pasar a través de JSON antes de usar las fechas normalizadas del snapshot.
            const fila = await getQuery(`
                INSERT INTO divisiones_mesa (cuenta_id, version_base, plan) VALUES ($1, $2, $3)
                RETURNING plan
            `, [cuenta.id, cuenta.version, plan]);
            plan = fila.plan;
        }
        const parte = plan.partes[solicitud.parte - 1];
        if (!parte) throw errorMesa(400, 'La parte no pertenece al reparto.');
        const cobros = await allQuery('SELECT parte FROM cobros_division_mesa WHERE cuenta_id = $1', [cuenta.id]);
        if (cobros.some(cobro => cobro.parte === parte.parte)) throw errorMesa(409, 'La parte ya está pagada.');
        const planificada = planificarParte(plan.planVenta, plan.partes, parte);
        await comprobarCupos(planificada);
        const venta = await registrarVentaDivision({
            cajaId: solicitud.cajaId, usuarioId: actor.id, pago: solicitud.pago,
            parte, planificada, motivoDescuento: plan.motivoDescuento
        });
        const { nro_recibo_interno } = await getQuery('SELECT nro_recibo_interno FROM movimientos WHERE id = $1', [venta.movimientoId]);
        const cerrada = cobros.length + 1 === plan.partes.length;
        const resultado = {
            cuentaId: cuenta.id, mesaId: cuenta.mesa_id, parte: parte.parte, version: cuenta.version + 1, cerrada,
            movimientoId: venta.movimientoId, claveVenta, montoTotal: venta.montoTotal, metodoPago: venta.metodoPago,
            montoEfectivo: venta.montoEfectivo, montoQr: venta.montoQr, recibido: venta.recibido, cambio: venta.cambio,
            tipoComprobante: venta.tipoComprobante, nroReciboInterno: nro_recibo_interno, repetida: false
        };
        await runQuery(`
            INSERT INTO cobros_division_mesa (cuenta_id, parte, movimiento_id, huella, resultado) VALUES ($1, $2, $3, $4, $5)
        `, [cuenta.id, parte.parte, venta.movimientoId, firma, resultado]);
        await runQuery(`
            UPDATE cuentas_mesa SET version = version + 1, venta_id = $2, huella_cobro = $3 WHERE id = $1
        `, [cuenta.id, cerrada ? venta.movimientoId : null, cerrada ? firma : null]);
        return resultado;
    });
}

module.exports = { consultarDivisionMesa, cobrarParteMesa };
