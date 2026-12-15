const assert = require('node:assert/strict');

// Solo importes finales. El stock y el CPP conservan su precisión original.
function centavos(valor, campo = 'importe') {
    assert.ok(typeof valor === 'string' || Number.isFinite(valor), `${campo}: falta un importe finito`);
    const decimal = String(valor).trim();
    const partes = /^([+-]?)(\d+)(?:\.(\d{1,2})0*)?$/.exec(decimal);
    assert.ok(partes, `${campo}: se requiere un importe decimal en centavos`);
    const entero = Number(partes[1] + partes[2] + (partes[3] || '').padEnd(2, '0'));
    assert.ok(Number.isSafeInteger(entero), `${campo}: importe fuera de rango`);
    return entero === 0 ? 0 : entero;
}

function comprobarImportes(datos, esperados) {
    for (const [campo, esperado] of Object.entries(esperados)) {
        assert.equal(centavos(datos[campo], campo), centavos(esperado, campo),
            `${campo}: se esperaba Bs ${esperado} y se obtuvo Bs ${datos[campo]}`);
    }
}

async function evaluar(accion, opciones) {
    const { validar, esperaError } = opciones ?? {};
    const fallo = (diagnostico) => ({ estado: 'FALLA_LOGICA', diagnostico });
    if (typeof accion !== 'function') return fallo('Falta la acción.');
    if (esperaError !== undefined) {
        if (!(esperaError instanceof RegExp) || validar !== undefined) return fallo('Rechazo esperado mal definido.');
        try {
            await assert.rejects(async () => accion(), esperaError);
            return { estado: 'OK', diagnostico: `Rechazo comprobado con ${esperaError}` };
        } catch {
            return fallo(`No se obtuvo el rechazo esperado ${esperaError}.`);
        }
    }
    if (typeof validar !== 'function') return fallo('Falta el validador.');
    let resultado;
    try {
        resultado = await accion();
    } catch (error) {
        const diagnostico = error?.code ? `Error de operación (${error.code}).` : String(error?.message || 'Acción fallida.');
        return { estado: 'CRASH_ERROR', diagnostico };
    }
    try {
        const validacion = await validar(resultado);
        if (!validacion || typeof validacion !== 'object' || Array.isArray(validacion)
            || !Object.hasOwn(validacion, 'ok') || typeof validacion.ok !== 'boolean'
            || (validacion.motivo !== undefined && typeof validacion.motivo !== 'string')) {
            return fallo('El validador debe devolver un objeto con ok booleano y motivo opcional de texto.');
        }
        if (!validacion.ok) return fallo('No se cumplió la condición del escenario.');
        return { estado: 'OK', diagnostico: validacion.motivo || 'Validación superada.' };
    } catch (error) {
        return fallo(`Error de validación: ${error?.message || 'sin detalle'}`);
    }
}

function crearRegistro(ids) {
    const obligatorios = new Set(ids);
    const iniciados = new Set();
    assert.ok(ids.length && ids.every((id) => typeof id === 'string' && id.trim()), 'Se requieren identificadores.');
    assert.equal(obligatorios.size, ids.length, 'Identificador duplicado en el registro.');
    const bitacora = [];

    async function ejecutar(id, accion, opciones) {
        assert.ok(obligatorios.has(id), `Escenario desconocido: ${id}`);
        assert.ok(!iniciados.has(id), `Escenario duplicado: ${id}`);
        iniciados.add(id);
        const inicio = Date.now();
        const resultado = await evaluar(accion, opciones);
        const evento = { paso: bitacora.length + 1, id, ...resultado, duracionMs: Date.now() - inicio };
        bitacora.push(evento);
        return evento;
    }

    function resumen() {
        const finalizados = new Set(bitacora.map((e) => e.id));
        const omitidos = [...obligatorios].filter((id) => !finalizados.has(id));
        const ejecutados = bitacora.length;
        const aprobados = bitacora.filter((e) => e.estado === 'OK').length;
        return { ejecutados, aprobados, fallidos: ejecutados - aprobados, omitidos };
    }

    return { ejecutar, resumen, bitacora };
}

async function leerHojas(buffer) {
    const ExcelJS = require('exceljs');
    const libro = new ExcelJS.Workbook();
    await libro.xlsx.load(buffer);
    return Object.fromEntries(libro.worksheets.map((hoja) => {
        const filas = [];
        hoja.eachRow((fila) => {
            if (fila.getCell(1).value !== 'Fecha de Generación (Hora Local Bolivia)') {
                filas.push(Array.from(fila.values.slice(1), (valor) => valor ?? null));
            }
        });
        return [hoja.name, filas];
    }));
}

// Contrato del Excel general, independiente del RCV Compras y del paquete mensual.
const cabeceras = {
    Movimientos: [
        'ID', 'N° Turno', 'Estación / Caja', 'Fecha y Hora', 'Operador', 'Tipo', 'Categoría Contable', 'Método Pago',
        'Comprobante', 'N° Factura', 'NIT / CI', 'Razón Social / Proveedor', 'Subtotal (Bs)', 'Descuento (Bs)',
        'Monto Total (Bs)', 'Efectivo (Bs)', 'QR (Bs)', 'Referencia QR', 'Recibido (Bs)', 'Cambio (Bs)', 'Costo CMV (Bs)',
        'Utilidad Bruta (Bs)', 'IVA (Bs)', 'IT (Bs)', 'Régimen Snapshot', 'Estado', 'Anulado Por', 'Fecha Anulación',
        'Motivo Anulación', 'Descripción'
    ],
    'Arqueos de Caja': [
        'N° Turno', 'Estación', 'Cajero', 'Apertura', 'Cierre', 'Estado', 'Monto Inicial (Bs)', 'Ef. Esperado (Bs)',
        'Ef. Real Contado (Bs)', 'Diferencia Ef. (Bs)', 'QR Esperado (Bs)', 'QR Real Banco (Bs)', 'Diferencia QR (Bs)',
        'Reaperturas', 'Observaciones de Cierre'
    ],
    'Detalle Ventas (CMV)': [
        'ID Detalle', 'ID Movimiento', 'N° Turno', 'Fecha y Hora', 'Operador', 'Producto', 'Categoría', 'Tipo Inventario',
        'Modificadores Aplicados', 'Cantidad', 'Precio Unit. (Bs)', 'Subtotal Bruto (Bs)', 'Descuento Prorr. (Bs)',
        'Ingreso Neto (Bs)', 'Costo Unit. (Bs)', 'Costo Total CMV (Bs)', 'Utilidad Bruta (Bs)', 'Método Pago', 'Estado Ticket'
    ],
    'Rentabilidad por Producto': [
        'ID', 'Producto', 'Categoría', 'Tipo Inventario', 'Unidades Vendidas', 'Subtotal Bruto (Bs)', 'Descuento Prorrateado (Bs)',
        'Ingreso Neto (Bs)', 'Costo CMV Total (Bs)', 'Ganancia Bruta (Bs)', 'Margen Bruto (%)'
    ],
    'Compras y Mermas': [
        'Código', 'Origen Almacén', 'Artículo / Insumo', 'Unidad', 'Operación', 'Fecha y Hora', 'Cantidad', 'Costo Unit. (Bs)',
        'Monto Total (Bs)', 'Crédito Fiscal IVA (Bs)', 'Proveedor / Distribuidora', 'NIT Proveedor', 'N° Factura Compra',
        'Con Factura', 'Motivo / Detalle'
    ],
    'Inventario Kardex': [
        'ID', 'Artículo / Insumo', 'Clasificación', 'Unidad Medida', 'Stock Actual', 'Costo CPP Unit. (Bs)',
        'Valorización Total (Bs)', 'Stock Seguridad / Mín.', 'Tiempo Entrega (Días)', 'Estado Alerta'
    ],
    'Kardex Insumos': [
        'ID Reg.', 'ID Insumo', 'Insumo', 'Unidad', 'Fecha y Hora', 'Operador', 'Tipo Movimiento', 'Cantidad',
        'Stock Resultante', 'Costo Operación (Bs)', 'CPP Resultante (Bs)', 'Monto Total (Bs)', 'Proveedor',
        'N° Factura', 'Motivo / Justificación'
    ],
    'Historial Anulaciones': [
        'ID Movimiento', 'N° Turno', 'Estación', 'Fecha de Venta', 'Cajero Original', 'Categoría', 'Método Pago',
        'Monto Revertido (Bs)', 'Efectivo Revertido (Bs)', 'QR Revertido (Bs)', 'Anulado Por', 'Fecha Anulación', 'Motivo de Anulación'
    ],
    'Resumen Contable': ['Concepto / Indicador Contable', 'Importe (Bs) / Detalle'],
    'Pendientes Fiscales': ['Origen', 'Campos por completar']
};

function validarExcelGeneral(hojas, esperado) {
    assert.deepEqual(Object.keys(hojas), Object.keys(cabeceras), 'Hojas del Excel general');
    for (const [nombre, columnas] of Object.entries(cabeceras)) {
        assert.deepEqual(hojas[nombre][0], columnas, `Encabezado de ${nombre}`);
    }
    function fila(nombre, criterio) {
        const filas = hojas[nombre].slice(1).filter(criterio);
        assert.equal(filas.length, 1, `Se esperaba una fila coincidente en ${nombre}`);
        return filas[0];
    }

    const mixta = fila('Movimientos', (f) => f[7] === 'mixto' && f[25] === 'completado');
    assert.deepEqual(mixta.slice(12, 17), esperado.mixta, 'Cobro mixto');
    const total = fila('Movimientos', (f) => f[0] === 'TOTAL VENTAS');
    assert.deepEqual(total.slice(12, 17), esperado.ventas, 'Bruto, descuento, neto, efectivo y QR');
    assert.deepEqual(total.slice(20, 22), [esperado.cmv, esperado.utilidad], 'CMV y utilidad');
    assert.deepEqual(fila('Arqueos de Caja', (f) => f[5] === 'cerrada').slice(6, 13), esperado.arqueo, 'Arqueo');
    const detalle = fila('Detalle Ventas (CMV)', (f) => f[0] === 'TOTAL VENTAS');
    assert.deepEqual(detalle.slice(11, 14), esperado.ventas.slice(0, 3), 'Totales del detalle');
    const producto = fila('Rentabilidad por Producto', (f) => f[1] === esperado.producto);
    assert.deepEqual(producto.slice(4, 10), esperado.rentabilidad, 'Rentabilidad');
    const compra = fila('Compras y Mermas', (f) => f[2] === esperado.insumo && f[4] === 'compra');
    assert.deepEqual(compra.slice(6, 10), esperado.compra, 'Compra y crédito fiscal');
    const saldo = fila('Inventario Kardex', (f) => f[1] === esperado.insumo);
    assert.deepEqual(saldo.slice(4, 7), esperado.inventario, 'Stock, CPP y valorización');
    const entrada = fila('Kardex Insumos', (f) => f[2] === esperado.reingreso[0] && f[6] === 'reingreso_anulacion');
    assert.deepEqual([entrada[2], entrada[7], entrada[8]], esperado.reingreso, 'Reingreso y saldo');
    const anulada = fila('Historial Anulaciones', (f) => typeof f[0] === 'number');
    assert.deepEqual([...anulada.slice(7, 11), anulada[12]], esperado.anulacion, 'Anulación');
    const resumen = (concepto) => fila('Resumen Contable', (f) => f[0] === concepto)[1];
    assert.equal(resumen('(=) Ventas Netas Cobradas'), esperado.ventas[2]);
    assert.equal(resumen('(=) RESULTADO OPERATIVO ESTIMADO'), esperado.resultado);
    assert.deepEqual(hojas['Pendientes Fiscales'].slice(1), esperado.pendientes, 'Pendientes fiscales');
}

module.exports = { centavos, comprobarImportes, crearRegistro, leerHojas, validarExcelGeneral };
