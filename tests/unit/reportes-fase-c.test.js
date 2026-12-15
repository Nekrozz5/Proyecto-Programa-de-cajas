const test = require('node:test');
const assert = require('node:assert/strict');
const { calcularCreditoFiscalDocumento } = require('../../server/domain/fiscal');
const { validarComprasRCV, leerReporteProveedorCSV, conciliarVentasProveedor } = require('../../server/repositories/reportes.repo');

const compraValida = {
    id: 'INS-1', origen: 'insumo', fecha_factura: '11/12/2026', nit_proveedor: '1234567',
    razon_social_proveedor: 'Proveedor Real', nro_factura: '42', nro_autorizacion_cuf: 'CUF-42',
    importe_total_compra: 100, importe_base_credito_fiscal: 100
};

test('RCV Compras no oculta fecha, proveedor ni documento faltantes', () => {
    assert.deepEqual(validarComprasRCV([compraValida]), []);
    const pendientes = validarComprasRCV([{ ...compraValida, fecha_factura: null, nit_proveedor: '0',
        razon_social_proveedor: 'SIN NOMBRE', nro_factura: '0', nro_autorizacion_cuf: '', documento_duplicado: true }]);
    assert.equal(pendientes.length, 1);
    assert.deepEqual(pendientes[0].campos, [
        'fecha de factura real', 'NIT del proveedor', 'nombre del proveedor',
        'número de factura', 'autorización/CUF', 'factura repetida en egresos; verificar importe total y pagos'
    ]);
});

test('el cero fiscal congelado se conserva y no se recalcula con la alícuota actual', () => {
    assert.equal(calcularCreditoFiscalDocumento({ base: 100, porcentaje: 13, snapshot: 0 }), 0);
    assert.equal(calcularCreditoFiscalDocumento({ base: 100, porcentaje: 13, snapshot: null }), 13);
});

test('el cotejo distingue CI de NIT y exige validación de la excepción', () => {
    const reporte = leerReporteProveedorCSV('CUF;Número Factura;Importe;Estado;Tipo Documento;NIT CI;Excepción Validada\n' +
        'CUF-1;1;10.00;emitida;NIT;1234567;\n' +
        'CUF-2;2;20.00;vigente;EXCEPCION;COD-2;no\n');
    const ventas = [
        { id: 1, tipo_comprobante: 'factura', fiscal_ambito: 'emisor', cuf_autorizacion: 'CUF-1',
            nro_factura: '1', monto: 10, estado: 'completado', cliente_tipo_documento: 'CI', cliente_nit_ci: '1234567' },
        { id: 2, tipo_comprobante: 'factura', fiscal_ambito: 'emisor', cuf_autorizacion: 'CUF-2',
            nro_factura: '2', monto: 20, estado: 'completado', cliente_tipo_documento: 'EXCEPCION',
            cliente_nit_ci: 'COD-2', cliente_excepcion_identificacion: 'Sin documento' }
    ];
    const diferencias = conciliarVentasProveedor(ventas, reporte);
    assert.match(diferencias[0].diferencias, /identificación del comprador diferente/);
    assert.match(diferencias[1].diferencias, /excepción sin validación del proveedor/);
    assert.equal(diferencias[0].tipo_documento, 'CI');
});

test('una factura con CI y una excepción aceptada concilian sin diferencias', () => {
    const proveedor = leerReporteProveedorCSV('CUF,Numero Factura,Importe,Estado,Tipo Documento,NIT CI,Excepcion Validada\n' +
        'CUF-CI,31,40.00,emitida,CI,7654321,\n' +
        'CUF-EX,32,25.00,vigente,EXCEPCION,CODIGO-32,si\n');
    const ventas = [
        { id: 31, tipo_comprobante: 'factura', fiscal_ambito: 'emisor/sucursal', cuf_autorizacion: 'CUF-CI',
            nro_factura: '31', monto: 40, estado: 'completado', cliente_tipo_documento: 'CI', cliente_nit_ci: '7654321' },
        { id: 32, tipo_comprobante: 'factura', fiscal_ambito: 'emisor/sucursal', cuf_autorizacion: 'CUF-EX',
            nro_factura: '32', monto: 25, estado: 'completado', cliente_tipo_documento: 'EXCEPCION',
            cliente_nit_ci: 'CODIGO-32', cliente_excepcion_identificacion: 'Comprador sin documento' }
    ];
    assert.deepEqual(conciliarVentasProveedor(ventas, proveedor).map((fila) => fila.diferencias),
        ['Coincide', 'Coincide']);
});
