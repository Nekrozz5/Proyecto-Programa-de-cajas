const {
    validarCantidadBase, validarCostoInsumo, validarEnvases, valorarCantidad,
    calcularCantidadBase, sumarCantidades
} = require('./costos');
const { validarFormatoFechaYYYYMMDD } = require('./fechas');
const { bolivianosACentavos, centavosABolivianos } = require('../../lib/dinero');

const ROLES_COMPRAS = ['admin', 'propietario', 'developer'];

function exigir(condicion, mensaje, status = 400) {
    if (!condicion) throw Object.assign(new Error(mensaje), { status });
}

function texto(valor, maximo, campo) {
    exigir(typeof valor === 'string' && valor.trim() && valor.trim().length <= maximo && !valor.includes('\0'),
        `Indica ${campo} de hasta ${maximo} caracteres.`);
    return valor.trim();
}

function uuid(valor) {
    exigir(typeof valor === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(valor),
        'La referencia o clave debe ser un UUID.');
    return valor.toLowerCase();
}

function entero(valor) {
    exigir((typeof valor === 'number' || typeof valor === 'string') && /^[1-9]\d*$/.test(valor)
        && Number.isSafeInteger(Number(valor)), 'Identificador o número inválido.');
    return Number(valor);
}

function normalizarOrden(datos) {
    exigir(Array.isArray(datos?.lineas) && datos.lineas.length > 0 && datos.lineas.length <= 100,
        'Indica entre 1 y 100 líneas de compra.');
    return {
        referencia: uuid(datos.referencia),
        proveedorNombre: texto(datos.proveedorNombre, 200, 'el nombre del proveedor'),
        proveedorNit: datos.proveedorNit == null || datos.proveedorNit === '' ? null
            : texto(datos.proveedorNit, 50, 'el NIT'),
        lineas: Array.from(datos.lineas, (fila) => {
            const insumoId = entero(fila?.insumoId);
            const presentacionId = fila.presentacionId == null ? null : entero(fila.presentacionId);
            const pedido = validarCantidadBase(fila.cantidad);
            if (presentacionId) validarEnvases(pedido);
            const precioAcordado = validarCostoInsumo(fila.precioAcordado);
            valorarCantidad(pedido, precioAcordado);
            return { insumoId, presentacionId, pedido, precioAcordado };
        })
    };
}

function fecha(valor) {
    if (valor == null || valor === '') return null;
    exigir(typeof valor === 'string', 'Fecha inválida.');
    try {
        return validarFormatoFechaYYYYMMDD(valor);
    } catch {
        throw Object.assign(new Error('Fecha inválida. Usa AAAA-MM-DD.'), { status: 400 });
    }
}

function normalizarRecepcion(datos) {
    const referencia = uuid(datos?.referencia);
    const factura = datos.factura;
    exigir(factura == null || (typeof factura === 'object' && !Array.isArray(factura)), 'Factura inválida.');
    return {
        referencia,
        clave: uuid(datos.clave),
        linea: entero(datos.linea),
        cantidad: validarCantidadBase(datos.cantidad),
        presentacionId: datos.presentacionId == null ? null : entero(datos.presentacionId),
        cantidadBaseReal: datos.cantidadBaseReal == null ? null : validarCantidadBase(datos.cantidadBaseReal),
        costoTotal: centavosABolivianos(bolivianosACentavos(datos.costoTotal)),
        fechaVencimiento: fecha(datos.fechaVencimiento),
        factura: factura == null ? null : {
            conFactura: true,
            nroFacturaCompra: factura.nroFacturaCompra ? texto(factura.nroFacturaCompra, 100, 'el número de factura') : null,
            nroAutorizacionCuf: factura.nroAutorizacionCuf ? texto(factura.nroAutorizacionCuf, 250, 'la autorización') : null,
            codigoControl: factura.codigoControl ? texto(factura.codigoControl, 100, 'el código de control') : null,
            fechaFactura: fecha(factura.fechaFactura)
        }
    };
}

function saldos(linea, cancelada) {
    const saldo = sumarCantidades(linea.pedido, -linea.recibido);
    return {
        ...linea,
        pedidoBase: linea.presentacionId ? calcularCantidadBase(linea.pedido, linea.factorBase) : linea.pedido,
        pendiente: cancelada ? 0 : saldo,
        cancelado: cancelada ? saldo : 0
    };
}

function prepararEntrega(orden, lineas, entrega) {
    exigir(['emitida', 'parcial'].includes(orden.estado), 'La orden no admite recepciones.', 409);
    const fila = lineas.find(l => l.linea === entrega.linea);
    exigir(fila, 'La línea no pertenece a la orden.', 404);
    exigir(entrega.presentacionId === fila.presentacionId, 'La presentación no coincide con la pedida.');
    exigir(fila.presentacionId || entrega.cantidadBaseReal == null, 'Indica la cantidad directamente en unidad base.');
    if (fila.presentacionId) validarEnvases(entrega.cantidad);
    exigir(entrega.cantidad <= fila.pendiente, 'La entrega supera el saldo pendiente.', 409);
    const completa = entrega.cantidad === fila.pendiente &&
        lineas.every(l => l === fila || l.pendiente === 0);
    return {
        fila,
        estado: completa ? 'recibida' : 'parcial',
        presentacion: fila.presentacionId ? {
            presentacionId: fila.presentacionId,
            cantidadPresentaciones: entrega.cantidad,
            // Sin peso declarado, inventario resuelve el nominal vigente bajo bloqueo.
            cantidadBaseReal: entrega.cantidadBaseReal
        } : null
    };
}

module.exports = {
    ROLES_COMPRAS, exigir, texto, uuid, entero, normalizarOrden, normalizarRecepcion, saldos, prepararEntrega
};
