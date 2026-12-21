// Las correcciones generan otra fila de tipo compra, vinculada a la anterior.
const TIPOS_KARDEX = {
    compra: 'Compras originales',
    reemplazo_compra: 'Reemplazos de compra',
    reverso_compra: 'Cierres de corrección',
    consumo_venta: 'Consumos por venta',
    merma: 'Mermas',
    produccion: 'Producción',
    consumo_produccion: 'Consumos de producción',
    reingreso_anulacion: 'Reingresos por anulación',
    reingreso_devolucion: 'Reingresos por devolución',
    ajuste: 'Ajustes',
    ajuste_offline: 'Ajustes sin conexión',
    inventario_inicial: 'Inventario inicial'
};

module.exports = { TIPOS_KARDEX };
