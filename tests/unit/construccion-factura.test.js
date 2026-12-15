const test = require('node:test');
const assert = require('node:assert/strict');
const { construirFactura } = require('../../server/fiscal/emision');
const { bloquearRed } = require('../fixtures/fiscal/http');

test.beforeEach(bloquearRed);

const config = { sucursal_fiscal: 0, punto_venta_fiscal: 2, actividad_economica_sin: 'ACT-PRUEBA' };
const venta = { cliente_tipo_documento: 'CI', cliente_nit_ci: ' CI-PRUEBA ', metodo_pago: 'efectivo', monto: 10 };
const linea = {
    codigo_producto_fiscal: 'PR-1', codigo_sin: 101, unidad_medida_sin: 41, nombre: 'Servicio sintético',
    cantidad: 2, precio_unitario: 5, subtotal: 10
};

test('un centavo de diferencia entre la venta y el detalle impide construir la factura', () => {
    assert.throws(() => construirFactura({ ...venta, monto: 10.01 }, [linea], config), /no concilia/);
});

test('un subtotal alterado en un centavo no se compensa cambiando el total', () => {
    assert.throws(() => construirFactura({ ...venta, monto: 9.99 }, [{ ...linea, subtotal: 9.99 }], config), /producto/);
});

test('CI, efectivo, dos líneas, cantidades fraccionarias, precio sin recortar y descuento adicional', () => {
    const factura = construirFactura({
        ...venta, cliente_razon_social: 'Cliente sintético', cliente_complemento: 'X',
        cliente_correo: 'prueba@example.invalid', descuento_total: '0.25', monto: '12.850'
    }, [linea, {
        ...linea, codigo_producto_fiscal: 'PR-2', codigo_sin: 102, unidad_medida_sin: 9,
        cantidad: '1.25', precio_unitario: '2.481', subtotal: '3.10'
    }], config);
    assert.deepEqual(factura, {
        emisor: { sucursal: 0, punto_venta: 2, actividad_economica: 'ACT-PRUEBA' },
        cliente: { tipo_documento: 1, numero_documento: 'CI-PRUEBA', razon_social: 'Cliente sintético',
            complemento: 'X', correo: 'prueba@example.invalid' },
        metodo_pago: 1, descuento_adicional: 0.25,
        items: [
            { codigo_producto: 'PR-1', codigo_sin: 101, descripcion: 'Servicio sintético',
                cantidad: 2, unidad_medida: 41, precio_unitario: 5 },
            { codigo_producto: 'PR-2', codigo_sin: 102, descripcion: 'Servicio sintético',
                cantidad: 1.25, unidad_medida: 9, precio_unitario: 2.481 }
        ]
    });
});

test('NIT y QR sin campos opcionales usan el documento como razón social', () => {
    const factura = construirFactura({
        ...venta, cliente_tipo_documento: 'NIT', cliente_nit_ci: 'NIT-PRUEBA', metodo_pago: 'qr'
    }, [linea], config);
    assert.deepEqual(factura.cliente, { tipo_documento: 5, numero_documento: 'NIT-PRUEBA', razon_social: 'NIT-PRUEBA' });
    assert.equal(factura.metodo_pago, 7);
    assert.equal(factura.descuento_adicional, 0);
});

test('identificación excepcional, sustitutos y pagos sin homologar se bloquean antes del envío', () => {
    for (const documento of ['0', ' s/n ', '99001', ' ', null]) {
        assert.throws(() => construirFactura({ ...venta, cliente_nit_ci: documento }, [linea], config), /NIT o CI/);
    }
    for (const tipo of ['EXCEPCION', null]) {
        assert.throws(() => construirFactura({ ...venta, cliente_tipo_documento: tipo }, [linea], config), /excepcional/);
    }
    assert.throws(() => construirFactura({ ...venta, metodo_pago: 'mixto' }, [linea], config), /homologación/);
});

test('exige productos identificados, cantidad positiva de hasta dos decimales e importes válidos', () => {
    assert.throws(() => construirFactura(venta, [], config), /producto/);
    for (const cambio of [
        { codigo_producto_fiscal: '' }, { codigo_sin: null }, { unidad_medida_sin: null },
        { cantidad: 0 }, { cantidad: 2.001 }, { precio_unitario: 'inválido' }, { subtotal: '10.001' }
    ]) {
        assert.throws(() => construirFactura(venta, [{ ...linea, ...cambio }], config), /producto/);
    }
    for (const monto of [9.99, 12, '10.001', undefined]) {
        assert.throws(() => construirFactura({ ...venta, monto }, [linea], config), /no concilia/);
    }
});
