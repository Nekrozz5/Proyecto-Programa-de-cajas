const { bolivianosACentavos, centavosABolivianos } = require('../../lib/dinero');

function errorMesa(status, mensaje) {
    return Object.assign(new Error(mensaje), { status });
}

function entero(valor, campo, minimo = 1, maximo = 2147483647) {
    const n = typeof valor === 'string' && /^\d+$/.test(valor) ? Number(valor) : valor;
    if (!Number.isSafeInteger(n) || n < minimo || n > maximo) {
        throw errorMesa(400, `Valor inválido para ${campo}.`);
    }
    return n;
}

function id(valor, campo) {
    return entero(valor, campo, 1, Number.MAX_SAFE_INTEGER);
}

function uuid(valor, campo) {
    if (typeof valor !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(valor)) {
        throw errorMesa(400, `Identificador inválido para ${campo}.`);
    }
    return valor.toLowerCase();
}

function identificarMesa(datos) {
    const zona = typeof datos?.zona === 'string' ? datos.zona.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
    if (!zona || zona.length > 60 || /\p{Cc}/u.test(zona)) throw errorMesa(400, 'Zona inválida.');
    return { zona, numero: entero(datos.numero, 'número de mesa') };
}

function turnoMesa(datos) {
    return { cajaId: id(datos?.cajaId, 'turno'), apertura: entero(datos.apertura, 'apertura', 0) };
}

function referenciaCuenta(datos) {
    return {
        ...turnoMesa(datos),
        mesaId: uuid(datos.mesaId, 'mesa'),
        cuentaId: uuid(datos.cuentaId, 'cuenta'),
        version: entero(datos.version, 'versión', 0)
    };
}

function pedidoMesa(datos) {
    const ocupacion = entero(datos.ocupacion, 'ocupación');
    if (!Array.isArray(datos.lineas) || !datos.lineas.length) {
        throw errorMesa(400, 'La cuenta requiere al menos una línea.');
    }
    const lineas = Array.from(datos.lineas, linea => {
        const productoId = id(linea?.productoId, 'producto');
        const { cantidad, modificadoresIds = [] } = linea;
        if (!Number.isFinite(cantidad) || cantidad <= 0 || !/^\d+(\.\d{1,4})?$/.test(String(cantidad))) {
            throw errorMesa(400, 'La cantidad debe ser positiva y tener hasta cuatro decimales.');
        }
        if (!Array.isArray(modificadoresIds)) throw errorMesa(400, 'Opciones inválidas.');
        const opciones = Array.from(modificadoresIds, valor => id(valor, 'opción')).sort((a, b) => a - b);
        if (new Set(opciones).size !== opciones.length) throw errorMesa(400, 'Opción repetida.');
        return { productoId, cantidad, modificadoresIds: opciones };
    });
    return { ocupacion, lineas };
}

function validarOpciones(lineas, grupos) {
    for (const linea of lineas) {
        const pendientes = new Set(linea.modificadoresIds);
        for (const grupo of grupos) {
            if (Number(grupo.producto_id) !== linea.productoId) continue;
            const elegidas = grupo.opciones.filter(opcion => pendientes.delete(Number(opcion))).length;
            if (grupo.es_obligatorio && !elegidas) throw errorMesa(409, 'Falta una opción obligatoria.');
            if (grupo.tipo_seleccion === 'unica' && elegidas > 1) {
                throw errorMesa(409, 'Solo se admite una opción del grupo.');
            }
        }
        if (pendientes.size) throw errorMesa(409, 'Opción inactiva o ajena al producto.');
    }
}

// Solo información comercial. La planificación de consumo también contiene costos e insumos.
function lineasPublicas(items) {
    return items.map(item => {
        const opciones = item.modificadoresDetalle.map(op => ({
            id: Number(op.modificadorOpcionId), nombre: op.nombre, precio_adicional: op.precioAdicional
        })).sort((a, b) => a.id - b.id);
        return {
            productoId: Number(item.productoId), nombre: item.nombre, cantidad: item.cantidad,
            modificadoresIds: opciones.map(op => op.id), opciones,
            precio: item.precioUnitario, subtotal: item.subtotal
        };
    });
}

function pagoMesa(pago) {
    if (!['efectivo', 'qr', 'mixto'].includes(pago?.metodoPago)) throw errorMesa(400, 'Medio de pago inválido.');
    const resultado = { claveVenta: uuid(pago.claveVenta, 'venta'), metodoPago: pago.metodoPago };
    const importes = ['montoEfectivo', 'montoQr', 'montoRecibido', 'cambioEntregado', 'descuentoTotal'];
    const textos = ['referenciaQr', 'motivoDescuento'];
    if (Object.keys(pago).some(campo => !['claveVenta', 'metodoPago', ...importes, ...textos].includes(campo))) {
        throw errorMesa(400, 'Campo de cobro de mesa no admitido.');
    }
    for (const campo of importes) {
        if (pago[campo] == null) continue;
        try {
            resultado[campo] = centavosABolivianos(bolivianosACentavos(pago[campo]));
        } catch {
            throw errorMesa(400, `Importe inválido para ${campo}.`);
        }
    }
    for (const campo of textos) {
        if (pago[campo] == null) continue;
        if (typeof pago[campo] !== 'string') throw errorMesa(400, 'Texto de cobro inválido.');
        resultado[campo] = pago[campo].trim();
    }
    if (resultado.descuentoTotal && !resultado.motivoDescuento) throw errorMesa(400, 'Indica el motivo del descuento.');
    return resultado;
}

module.exports = {
    errorMesa, identificarMesa, turnoMesa, referenciaCuenta, pedidoMesa, validarOpciones, lineasPublicas, pagoMesa
};
