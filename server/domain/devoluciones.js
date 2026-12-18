const { prorratearDescuentoTicket, validarCantidadBase } = require('./costos');
const {
    bolivianosACentavos: cents, centavosABolivianos: bs, proporcionRedondeadaCentavos: cuota, sumarCentavos
} = require('../../lib/dinero');

function rechazar(mensaje, status = 409) {
    throw Object.assign(new Error(mensaje), { status });
}

function id(valor) {
    if (!(Number.isSafeInteger(valor) || (typeof valor === 'string' && /^[1-9]\d*$/.test(valor))) ||
        !Number.isSafeInteger(Number(valor)) || Number(valor) < 1) rechazar('Identificador inválido.', 400);
    return Number(valor);
}

function normalizarSolicitud(datos, registrar) {
    const ventaId = id(datos?.ventaId);
    const seleccion = datos.lineas === undefined && !registrar ? [] : datos.lineas;
    if (!Array.isArray(seleccion) || (registrar && !seleccion.length)) rechazar('Selecciona los artículos a devolver.', 400);
    const ids = new Set();
    const lineas = Array.from(seleccion, linea => {
        const detalleId = id(linea?.detalleId);
        if (ids.has(detalleId)) rechazar('Detalle repetido.', 400);
        ids.add(detalleId);
        if (typeof linea.reponer !== 'boolean') rechazar('Indica si se repone el artículo.', 400);
        let cantidad;
        try {
            cantidad = validarCantidadBase(linea.cantidad);
        } catch {
            rechazar('Cantidad inválida. Usa un valor positivo con hasta cuatro decimales.', 400);
        }
        return { detalleId, cantidad, reponer: linea.reponer };
    }).sort((a, b) => a.detalleId - b.detalleId);
    if (!registrar) return { ventaId, lineas };

    const motivo = typeof datos.motivo === 'string' ? datos.motivo.trim() : '';
    if (motivo.length < 3 || motivo.length > 500 || motivo.includes('\0')) rechazar('Indica un motivo de 3 a 500 caracteres.', 400);
    if (typeof datos.clave !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(datos.clave)) {
        rechazar('Se requiere una clave UUID de devolución.', 400);
    }
    if (typeof datos.revision !== 'string' || !/^[a-f\d]{64}$/.test(datos.revision)) {
        rechazar('Previsualiza antes de confirmar.', 400);
    }
    return { ventaId, lineas, motivo, clave: datos.clave.toLowerCase(), revision: datos.revision };
}

function validarVenta(venta) {
    if (!venta || venta.tipo !== 'ingreso' || venta.categoria_contable !== 'venta') rechazar('Venta no encontrada.', 404);
    if (venta.estado !== 'completado') rechazar('La venta ya no está completada.');
    const identidad = [venta.nro_factura, venta.cuf_autorizacion, venta.fiscal_ambito, venta.codigo_control];
    if (venta.tipo_comprobante !== 'recibo' || venta.solicitud_fiscal || venta.fecha_factura ||
        identidad.some(valor => !['', '0'].includes(String(valor ?? '').trim())) ||
        Number(venta.iva_porcentaje) !== 0 || Number(venta.it_porcentaje) !== 0 ||
        Number(venta.iva_monto) !== 0 || Number(venta.it_monto) !== 0) {
        rechazar('Devolución bloqueada por actividad fiscal.');
    }
    if (!['local', 'mototaxi'].includes(venta.canal_venta)) rechazar('Canal sin política de reembolso.');
}

// Cantidades físicas en diezmilésimas. El validador comprueba el rango y la vuelta exacta.
function unidades(valor, minimo = 0) {
    const [entero, parte = ''] = String(validarCantidadBase(valor, 'Cantidad histórica', minimo)).split('.');
    return Number(entero + parte.padEnd(4, '0'));
}

function proporcionarUnidades(total, parte, base) {
    const divisor = BigInt(base);
    return Number((BigInt(total) * BigInt(parte) + divisor / 2n) / divisor);
}

function conciliarPagos(venta, pagos, anterior, importe) {
    const total = cents(venta.monto);
    const efectivo = cents(venta.monto_efectivo);
    const qr = cents(venta.monto_qr);
    const metodo = efectivo && qr ? 'mixto' : efectivo ? 'efectivo' : 'qr';
    const error = 'Los pagos originales y sus devoluciones no concilian.';
    if (!total || sumarCentavos(efectivo, qr) !== total || venta.metodo_pago !== metodo ||
        pagos.length !== (metodo === 'mixto' ? 2 : 1) || anterior + importe > total) rechazar(error);

    // Una sola cuota redondeada sobre el acumulado del ticket. QR absorbe el complemento.
    const antes = cuota(efectivo, anterior, total);
    const ahora = cuota(efectivo, anterior + importe, total) - antes;
    const destinos = [];
    for (const [medio, original, devuelto, monto] of [
        ['efectivo', efectivo, antes, ahora],
        ['qr', qr, anterior - antes, importe - ahora]
    ]) {
        if (!original) continue;
        const pago = pagos.find(p => p.metodo_pago === medio);
        if (!pago || cents(pago.monto) !== original || cents(pago.devuelto) !== devuelto ||
            monto < 0 || monto + devuelto > original) rechazar(error);
        destinos.push({
            pagoId: id(pago.id), metodo: medio, original: bs(original), disponible: bs(original - devuelto),
            monto: bs(monto), confirmacionExterna: medio === 'qr' ? 'sin_confirmar' : 'no_aplica'
        });
    }
    return destinos;
}

// Los tickets anteriores a v16 solo permiten atribuir el consumo completo a una
// línea única sin combo. Nunca se reconstruye una receta desde el catálogo actual.
function distribuirInsumos(detalles, consumos) {
    const porId = new Map(consumos.map(c => [String(c.insumo_id), {
        ...c, total: unidades(c.cantidad, 0.0001), asignado: 0
    }]));
    if (porId.size !== consumos.length) return null;
    const distribucion = new Map();
    for (const d of detalles) {
        let datos = d.consumo_congelado;
        if (!datos && detalles.length === 1 && !d.es_combo && consumos.length) {
            datos = { insumos: Object.fromEntries(consumos.map(c => [c.insumo_id, c.cantidad])) };
        }
        if (!datos?.insumos) return null;
        const partes = [];
        for (const [insumoId, cantidad] of Object.entries(datos.insumos)) {
            const consumo = porId.get(insumoId);
            const parte = unidades(cantidad);
            if (!consumo || !parte || consumo.asignado + parte > consumo.total) return null;
            partes.push({ consumo, inicio: consumo.asignado, parte });
            consumo.asignado += parte;
        }
        if (partes.length || datos.cupo) distribucion.set(id(d.detalle_id), partes);
    }
    if ([...porId.values()].some(c => c.asignado !== c.total)) return null;
    return distribucion;
}

function planificarReposicion(partes, antes, despues, total, reingresos) {
    for (const { consumo, inicio, parte } of partes) {
        const desde = inicio + proporcionarUnidades(parte, antes, total);
        const hasta = inicio + proporcionarUnidades(parte, despues, total);
        if (hasta === desde) rechazar('La reposición queda por debajo de la precisión del insumo.');
        const valor = cents(consumo.valor);
        const monto = cuota(valor, hasta, consumo.total) - cuota(valor, desde, consumo.total);
        const fila = reingresos.get(consumo.id) || {
            origenId: consumo.id, insumoId: consumo.insumo_id, costo: consumo.costo_unitario, unidades: 0, centavos: 0
        };
        fila.unidades += hasta - desde;
        fila.centavos = sumarCentavos(fila.centavos, monto);
        reingresos.set(consumo.id, fila);
    }
}

function calcularDevolucion({ venta, detalles, pagos, consumos }, seleccion) {
    const reparto = prorratearDescuentoTicket({
        subtotalBruto: venta.subtotal_bruto, descuentoTotal: venta.descuento_total,
        montoNeto: venta.monto, lineas: detalles
    });
    if (!reparto.length) rechazar('La cabecera y los detalles de la venta no concilian.');
    const solicitudes = new Map(seleccion.map(l => [l.detalleId, l]));
    const distribucion = distribuirInsumos(reparto, consumos);
    const articulos = [], lineas = [], cupos = [];
    const reingresos = new Map();
    let anterior = 0, importe = 0, descuento = 0;
    for (const d of reparto) {
        const detalleId = id(d.detalle_id);
        const total = unidades(d.cantidad, 0.0001);
        const antes = unidades(d.devuelta);
        const neto = cents(d.ingreso_neto);
        const rebaja = cents(d.descuento_prorrateado);
        const cmv = cents(d.costo_total);
        const devuelto = cuota(neto, antes, total);
        if (antes > total || devuelto !== cents(d.neto_devuelto) ||
            cuota(rebaja, antes, total) !== cents(d.descuento_devuelto) ||
            cuota(cmv, antes, total) !== cents(d.costo_devuelto)) rechazar('El saldo histórico del detalle no concilia.');
        anterior = sumarCentavos(anterior, devuelto);
        const partes = distribucion?.get(detalleId);
        articulos.push({
            detalleId, productoId: id(d.producto_id), nombre: d.nombre, modificadores: d.modificadores,
            cantidad: total / 10000, devuelta: antes / 10000, disponible: (total - antes) / 10000,
            neto: bs(neto), saldo: bs(neto - devuelto), admiteReposicion: Boolean(partes)
        });
        const pedido = solicitudes.get(detalleId);
        if (!pedido) continue;
        const despues = antes + unidades(pedido.cantidad, 0.0001);
        if (despues > total) rechazar('La cantidad supera el saldo devolvible.');
        if (pedido.reponer) {
            if (!partes) rechazar('No hay consumo o cupo histórico atribuible para reponer.');
            planificarReposicion(partes, antes, despues, total, reingresos);
            if (d.consumo_congelado?.cupo) {
                const { limite, inicio, fin } = d.consumo_congelado;
                cupos.push({ productoId: d.producto_id, cantidad: pedido.cantidad, limite, inicio, fin });
            }
        }
        const diferencia = valor => cuota(valor, despues, total) - cuota(valor, antes, total);
        const monto = diferencia(neto);
        const descuentoLinea = diferencia(rebaja);
        importe = sumarCentavos(importe, monto);
        descuento = sumarCentavos(descuento, descuentoLinea);
        lineas.push({ ...pedido, monto: bs(monto), descuento: bs(descuentoLinea), costo: bs(diferencia(cmv)) });
    }
    if (lineas.length !== seleccion.length) rechazar('El detalle no pertenece a la venta.', 400);
    if (seleccion.length && !importe) rechazar('El importe a devolver debe ser positivo.');
    const destinos = conciliarPagos(venta, pagos, anterior, importe);
    return {
        articulos, lineas, destinos, monto: bs(importe), descuento: bs(descuento),
        saldo: bs(cents(venta.monto) - anterior), cupos, reingresos: [...reingresos.values()]
    };
}

module.exports = { normalizarSolicitud, validarVenta, calcularDevolucion, rechazar };
