const {
    bolivianosACentavos, centavosABolivianos, sumarCentavos,
    proporcionRedondeadaCentavos, cocienteYRestoCentavos
} = require('../../lib/dinero');
const { prorratearDescuentoTicket, validarCantidadBase, sumarCantidades } = require('./costos');
const { errorMesa, pagoMesa, referenciaCuenta } = require('./mesas');

const MAX_PARTES = 50;
const MAX_LINEAS = 200;

function campos(datos, admitidos) {
    if (!datos || typeof datos !== 'object' || Array.isArray(datos) ||
        Object.keys(datos).some(campo => !admitidos.includes(campo))) {
        throw errorMesa(400, 'Campos de división inválidos.');
    }
}

function enteroPositivo(valor, maximo, mensaje) {
    if (!Number.isInteger(valor) || valor < 1 || valor > maximo) throw errorMesa(400, mensaje);
    return valor;
}

function diezMilesimas(valor, minimo = 0.0001) {
    const [entero, fraccion = ''] = String(validarCantidadBase(valor, 'La cantidad', minimo)).split('.');
    return Number(entero + fraccion.padEnd(4, '0'));
}

function normalizarPlan(plan) {
    campos(plan, ['modo', 'personas', 'partes', 'descuentoTotal', 'motivoDescuento']);
    let descuentoCentavos;
    try {
        descuentoCentavos = bolivianosACentavos(plan.descuentoTotal ?? 0);
    } catch {
        throw errorMesa(400, 'El descuento de la cuenta debe expresarse en centavos exactos.');
    }
    const motivo = plan.motivoDescuento ?? '';
    if (typeof motivo !== 'string' || motivo.length > 500 || motivo.includes('\0') ||
        (descuentoCentavos > 0 && !motivo.trim())) {
        throw errorMesa(400, 'Indica un motivo de descuento de hasta 500 caracteres.');
    }
    const descuento = { descuentoCentavos, motivoDescuento: descuentoCentavos ? motivo.trim() : null };

    if (plan.modo === 'iguales') {
        if (plan.partes != null) throw errorMesa(400, 'El reparto igual usa el número de personas.');
        const personas = enteroPositivo(plan.personas, MAX_PARTES, 'Indica entre 2 y 50 personas.');
        if (personas < 2) throw errorMesa(400, 'Indica entre 2 y 50 personas.');
        return { modo: plan.modo, personas, ...descuento };
    }
    if (plan.modo !== 'por_lineas' || plan.personas != null || !Array.isArray(plan.partes) ||
        plan.partes.length < 2 || plan.partes.length > MAX_PARTES) {
        throw errorMesa(400, 'Indica entre 2 y 50 partes con sus líneas.');
    }
    const partes = Array.from(plan.partes, parte => {
        if (!Array.isArray(parte) || !parte.length || parte.length > MAX_LINEAS) {
            throw errorMesa(400, 'Cada parte requiere de 1 a 200 líneas.');
        }
        const asignaciones = new Map();
        for (const asignacion of parte) {
            campos(asignacion, ['linea', 'cantidad']);
            const linea = enteroPositivo(asignacion.linea, MAX_LINEAS, 'Línea de cuenta inválida.');
            if (asignaciones.has(linea)) throw errorMesa(400, 'La línea está repetida dentro de la parte.');
            try {
                asignaciones.set(linea, diezMilesimas(asignacion.cantidad));
            } catch {
                throw errorMesa(400, 'La cantidad debe ser positiva y tener hasta cuatro decimales.');
            }
        }
        return [...asignaciones.entries()].sort(([a], [b]) => a - b);
    });
    return { modo: plan.modo, partes, ...descuento };
}

function solicitudDivision(datos, cobro = false) {
    const comunes = ['tenantIdEsperado', 'mesaId', 'cuentaId', 'cajaId', 'apertura', 'version', 'plan'];
    campos(datos, cobro ? [...comunes, 'parte', 'pago'] : comunes);
    const ref = referenciaCuenta(datos);
    if (ref.version < 1 || typeof datos.tenantIdEsperado !== 'string' || !datos.tenantIdEsperado) {
        throw errorMesa(400, 'Indica el negocio y la versión de la cuenta guardada.');
    }
    const solicitud = { ...ref, tenantIdEsperado: datos.tenantIdEsperado, plan: datos.plan == null ? null : normalizarPlan(datos.plan) };
    if (!cobro) return solicitud;
    campos(datos.pago, ['claveVenta', 'metodoPago', 'montoEfectivo', 'montoQr', 'montoRecibido', 'cambioEntregado', 'referenciaQr']);
    const pago = pagoMesa(datos.pago);
    if (pago.referenciaQr?.length > 500 || pago.referenciaQr?.includes('\0') ||
        (pago.metodoPago === 'qr' && (pago.montoRecibido || pago.cambioEntregado)) ||
        (pago.metodoPago === 'efectivo' && pago.referenciaQr)) {
        throw errorMesa(400, 'Datos incompatibles con el medio de pago.');
    }
    return { ...solicitud, parte: enteroPositivo(datos.parte, MAX_PARTES, 'Parte inválida.'), pago };
}

// En un reparto igual, se empieza por la última persona y se continúa desde
// la siguiente posición al pasar de línea. El total conserva ese mismo orden.
function repartirIgual(total, cantidad, inicio = 0) {
    const resto = total % cantidad;
    const base = (total - resto) / cantidad;
    return Array.from({ length: cantidad }, (_, i) =>
        base + Number((cantidad - 1 - i - inicio + cantidad) % cantidad < resto)
    );
}

function repartirPorCantidad(centavos, cantidades, total) {
    const cuotas = cantidades.map((cantidad, indice) => ({ indice, ...cocienteYRestoCentavos(centavos, cantidad, total) }));
    const pendientes = centavos - cuotas.reduce((suma, cuota) => suma + cuota.cociente, 0);
    const restantes = [...cuotas].sort((a, b) => b.resto - a.resto || a.indice - b.indice);
    for (let i = 0; i < pendientes; i++) restantes[i].cociente++;
    return cuotas.map(cuota => cuota.cociente);
}

function distribuirCuenta(lineas, bruto, plan, admin) {
    if (!lineas.length || lineas.length > MAX_LINEAS || plan.descuentoCentavos >= bruto) {
        throw errorMesa(422, 'La división requiere de 1 a 200 líneas y un neto positivo.');
    }
    if (!admin && plan.descuentoCentavos > proporcionRedondeadaCentavos(bruto, 15, 100)) {
        throw errorMesa(422, 'El descuento supera el 15 % permitido para el cajero.');
    }
    const manual = plan.modo === 'por_lineas';
    const cantidadPartes = manual ? plan.partes.length : plan.personas;
    const asignaciones = manual ? plan.partes.map(parte => new Map(parte)) : [];
    if (asignaciones.some(parte => [...parte.keys()].some(linea => linea > lineas.length))) {
        throw errorMesa(400, 'La línea no pertenece a la cuenta.');
    }
    const cargos = prorratearDescuentoTicket({
        subtotalBruto: centavosABolivianos(bruto),
        descuentoTotal: centavosABolivianos(plan.descuentoCentavos),
        montoNeto: centavosABolivianos(bruto - plan.descuentoCentavos), lineas
    });
    if (cargos.length !== lineas.length) throw errorMesa(409, 'Los importes guardados de la cuenta requieren conciliación.');

    const partes = Array.from({ length: cantidadPartes }, (_, i) => ({
        parte: i + 1, brutoCentavos: 0, descuentoCentavos: 0, netoCentavos: 0, lineas: []
    }));
    let inicioNeto = 0;
    let inicioDescuento = 0;
    for (const [i, cargo] of cargos.entries()) {
        const linea = i + 1;
        const totalCantidad = diezMilesimas(cargo.cantidad);
        const neto = bolivianosACentavos(cargo.ingreso_neto);
        const descuento = bolivianosACentavos(cargo.descuento_prorrateado);
        const cantidades = manual ? asignaciones.map(parte => parte.get(linea) ?? 0) : repartirIgual(totalCantidad, cantidadPartes);
        let restante = totalCantidad;
        for (const cantidad of cantidades) {
            if (cantidad > restante) throw errorMesa(422, 'La cantidad asignada supera la guardada.');
            restante -= cantidad;
        }
        if (restante !== 0) throw errorMesa(422, 'Quedan cantidades sin asignar.');
        const netos = manual ? repartirPorCantidad(neto, cantidades, totalCantidad) : repartirIgual(neto, cantidadPartes, inicioNeto);
        const descuentos = manual ? repartirPorCantidad(descuento, cantidades, totalCantidad) : repartirIgual(descuento, cantidadPartes, inicioDescuento);
        inicioNeto = (inicioNeto + neto % cantidadPartes) % cantidadPartes;
        inicioDescuento = (inicioDescuento + descuento % cantidadPartes) % cantidadPartes;
        for (const [j, parte] of partes.entries()) {
            const cantidad = cantidades[j];
            const brutoLinea = sumarCentavos(netos[j], descuentos[j]);
            if (!cantidad && brutoLinea) throw errorMesa(422, 'La cantidad de una línea no alcanza la precisión del reparto igual.');
            if (!cantidad) continue;
            parte.lineas.push({ linea, cantidad: cantidad / 10000, brutoCentavos: brutoLinea, descuentoCentavos: descuentos[j], netoCentavos: netos[j] });
            parte.brutoCentavos = sumarCentavos(parte.brutoCentavos, brutoLinea);
            parte.descuentoCentavos = sumarCentavos(parte.descuentoCentavos, descuentos[j]);
            parte.netoCentavos = sumarCentavos(parte.netoCentavos, netos[j]);
        }
    }
    if (partes.some(parte => parte.netoCentavos < 1)) throw errorMesa(422, 'Cada parte debe cobrar al menos un centavo.');
    return partes;
}

// Repartir la diferencia entre dos acumulados del mismo insumo preserva el
// consumo congelado de la línea, incluso si un tramo redondea a cero.
function tramoCantidad(total, hastaAntes, hastaParte, cantidadLinea) {
    const divisor = BigInt(diezMilesimas(cantidadLinea));
    const multiplicando = BigInt(diezMilesimas(total, 0));
    const acumular = cantidad => (multiplicando * BigInt(diezMilesimas(cantidad, 0)) + divisor / 2n) / divisor;
    return Number(acumular(hastaParte) - acumular(hastaAntes)) / 10000;
}

function planificarParte(planVenta, partes, parte) {
    const itemsProcesados = [];
    const consumosDetalle = [];
    const consumoAcumuladoInsumos = {};
    const anteriores = new Map();
    for (const previa of partes.slice(0, parte.parte - 1)) {
        for (const { linea, cantidad } of previa.lineas) {
            anteriores.set(linea, sumarCantidades(anteriores.get(linea) ?? 0, cantidad));
        }
    }
    for (const { linea, cantidad, brutoCentavos } of parte.lineas) {
        const original = planVenta.itemsProcesados[linea - 1];
        const consumo = planVenta.consumosDetalle[linea - 1];
        const antes = anteriores.get(linea) ?? 0;
        const hasta = sumarCantidades(antes, cantidad);
        const tramo = total => tramoCantidad(total, antes, hasta, original.cantidad);
        const insumos = {};
        for (const [id, total] of Object.entries(consumo.insumos)) {
            const cantidadTotalRequerida = tramo(total);
            if (cantidadTotalRequerida > 0) {
                insumos[id] = cantidadTotalRequerida;
                const acumulado = consumoAcumuladoInsumos[id]?.cantidadTotalRequerida ?? 0;
                consumoAcumuladoInsumos[id] = {
                    ...planVenta.consumoAcumuladoInsumos[id],
                    cantidadTotalRequerida: sumarCantidades(acumulado, cantidadTotalRequerida)
                };
            }
        }
        consumosDetalle.push({ ...consumo, insumos });
        itemsProcesados.push({
            ...original, cantidad, subtotal: centavosABolivianos(brutoCentavos),
            componentesDetalleCombo: original.componentesDetalleCombo.map(componente => ({
                ...componente, cantidadTotal: tramo(componente.cantidadTotal)
            }))
        });
    }
    return { brutoCentavos: parte.brutoCentavos, itemsProcesados, consumosDetalle, consumoAcumuladoInsumos };
}

// Un recibo debe poder representar cada insumo que le corresponde a escala 4.
// Comprobar el reparto completo antes de aceptar dinero por la primera parte.
function validarConsumosDivision(planVenta, partes) {
    for (const parte of partes) {
        const { consumoAcumuladoInsumos } = planificarParte(planVenta, partes, parte);
        for (const { linea } of parte.lineas) {
            const insumos = planVenta.consumosDetalle[linea - 1].insumos;
            if (Object.keys(insumos).some(id => !consumoAcumuladoInsumos[id])) {
                throw errorMesa(422, 'El consumo de una parte queda en cero a cuatro decimales. Revisa el reparto.');
            }
        }
    }
}

module.exports = { solicitudDivision, distribuirCuenta, planificarParte, validarConsumosDivision };
