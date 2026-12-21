const { analizarProducto } = require('../../lib/rentabilidad-servicios');
const { sumarCantidades } = require('../domain/costos');
const { bolivianosACentavos, centavosABolivianos, sumarCentavos } = require('../../lib/dinero');

const centavos = valor => bolivianosACentavos(valor, { permitirNegativos: true });

function agruparProductos(lineas) {
    const meses = new Map();
    for (const linea of lineas) {
        if (linea.estado !== 'completado' || linea.ingreso_neto === null) continue;
        const mes = linea.fecha_hora.slice(0, 7);
        if (!meses.has(mes)) meses.set(mes, new Map());
        const productos = meses.get(mes);
        const producto = productos.get(linea.producto_id) ?? {
            nombre: linea.producto_nombre, cantidad: 0, ingreso: 0, cmv: 0
        };
        producto.cantidad = sumarCantidades(producto.cantidad, linea.cantidad);
        producto.ingreso = sumarCentavos(producto.ingreso, centavos(linea.ingreso_neto));
        producto.cmv = sumarCentavos(producto.cmv, centavos(linea.costo_total));
        productos.set(linea.producto_id, producto);
    }
    return meses;
}

function hoja(libro, nombre, columnas) {
    const ws = libro.addWorksheet(nombre);
    ws.columns = columnas.map(titulo => ({ width: Math.max(16, titulo.length + 3) }));
    const fila = ws.addRow(columnas);
    fila.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    fila.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    return ws;
}

function agregarHojasServicios(libro, meses, lineas, margen) {
    if (!meses.length) return;
    const porMes = agruparProductos(lineas);
    const servicios = hoja(libro, 'Servicios', [
        'Servicio', 'Tipo', 'Mes', 'Importe (Bs)', 'Tratamiento', 'Estimación (Bs)', 'Meses con dato',
        'Alcance del mes', 'Unidades del negocio', 'Total previsto del mes (Bs)', 'Cobertura'
    ]);
    const costos = hoja(libro, 'Costos por producto', [
        'Mes', 'Producto', 'Unidades netas', 'Precio medio (Bs)', 'CMV por unidad (Bs)', 'Margen bruto (%)',
        'Servicios por unidad (Bs)', 'Costo total unitario (Bs)', 'Ganancia por unidad (Bs)', 'Margen con servicios (%)',
        'Margen objetivo (%)', 'Precio sugerido (Bs)', 'Unidades para cubrir servicios vendiendo solo este producto',
        'Base del cálculo', 'ID de producto'
    ]);
    for (const col of [4, 6, 10]) servicios.getColumn(col).numFmt = '#,##0.00';
    for (const col of [4, 5, 7, 8, 9]) costos.getColumn(col).numFmt = '#,##0.0000';
    for (const col of [6, 10, 11, 12]) costos.getColumn(col).numFmt = '#,##0.00';
    for (const mes of meses) {
        const cobertura = mes.sinHistorial ? 'Parcial, faltan importes' : mes.pendientes ? 'Con estimaciones' : 'Registrado';
        let primera = true;
        for (const s of mes.servicios) {
            const estado = s.importe === null ? 'Pendiente' : s.enCaja ? 'Incluido en caja' : 'Gasto adicional';
            servicios.addRow([s.nombre, s.tipo, mes.mes, s.importe, estado, s.estimacion ?? null, s.muestras ?? null,
                mes.completo ? 'Mes del negocio' : 'Solo referencia', primera ? mes.unidades : null,
                primera ? mes.previsto : null, cobertura]);
            primera = false;
        }
        const productos = porMes.get(mes.mes);
        if (!productos?.size) {
            costos.addRow([mes.mes, 'Sin ventas desglosadas']);
            continue;
        }
        for (const [id, p] of productos) {
            if (p.cantidad <= 0 || !mes.unidades) {
                costos.addRow([mes.mes, p.nombre, p.cantidad, 'Sin unidades netas positivas']);
                continue;
            }
            const ingreso = centavosABolivianos(p.ingreso);
            const cmv = centavosABolivianos(p.cmv);
            const r = analizarProducto({ ingreso, cmv, cantidad: p.cantidad }, mes, margen);
            costos.addRow([mes.mes, p.nombre, p.cantidad, ingreso / p.cantidad, cmv / p.cantidad, r.margenBruto,
                r.serviciosUnidad, r.costoTotal, r.ganancia, r.margen, margen, r.precioSugerido,
                r.equilibrio ?? 'Sin aporte positivo', cobertura, Number(id)]);
        }
    }
}

module.exports = { agregarHojasServicios };
