const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizarSolicitud, validarVenta, calcularDevolucion } = require('../../server/domain/devoluciones');

const venta = {
    tipo: 'ingreso', categoria_contable: 'venta', estado: 'completado', tipo_comprobante: 'recibo',
    canal_venta: 'local', iva_monto: 0, it_monto: 0, iva_porcentaje: 0, it_porcentaje: 0,
    subtotal_bruto: '12', descuento_total: '2', monto: '10', monto_efectivo: '4', monto_qr: '6', metodo_pago: 'mixto'
};
const detalle = {
    detalle_id: 7, producto_id: 1, cantidad: 3, subtotal: '12', costo_total: '0.01',
    devuelta: 0, neto_devuelto: 0, descuento_devuelto: 0, costo_devuelto: 0
};
const pagos = [{ id: 20, metodo_pago: 'efectivo', monto: 4, devuelto: 0 }, { id: 21, metodo_pago: 'qr', monto: 6, devuelto: 0 }];
const datos = { venta, detalles: [detalle], pagos, consumos: [] };
const linea = { detalleId: 7, cantidad: 1, reponer: false };

test('Bs 10 entre tres unidades conserva el centavo del medio en neto y CMV y concilia el mixto', () => {
    for (const [devuelta, neto_devuelto, descuento_devuelto, costo_devuelto, ef, qr, esperado] of [
        [0, 0, 0, 0, 0, 0, [3.33, 0.67, 0, 1.33, 2]],
        [1, 3.33, 0.67, 0, 1.33, 2, [3.34, 0.66, 0.01, 1.34, 2]],
        [2, 6.67, 1.33, 0.01, 2.67, 4, [3.33, 0.67, 0, 1.33, 2]]
    ]) {
        const plan = calcularDevolucion({
            ...datos, detalles: [{ ...detalle, devuelta, neto_devuelto, descuento_devuelto, costo_devuelto }],
            pagos: [{ ...pagos[0], devuelto: ef }, { ...pagos[1], devuelto: qr }]
        }, [linea]);
        assert.deepEqual([plan.monto, plan.descuento, plan.lineas[0].costo, ...plan.destinos.map(p => p.monto)], esperado);
        assert.deepEqual(plan.reingresos, []);
    }
    assert.equal(calcularDevolucion(datos, [{ ...linea, cantidad: 2 }]).monto, 6.67);
    assert.throws(() => calcularDevolucion(datos, [{ ...linea, cantidad: 3.0001 }]), /saldo/);
});

test('reparto por detalle, empates por ID y cantidad fraccionaria, sin reconstruir el catálogo', () => {
    const plan = calcularDevolucion({
        ...datos, venta: { ...venta, subtotal_bruto: 10.01, descuento_total: 0.01 },
        detalles: [9, 7, 8].map((detalle_id, i) => ({ ...detalle, detalle_id, subtotal: i === 2 ? 0.01 : 5, cantidad: 1 }))
    }, [{ ...linea, cantidad: 0.5 }]);
    assert.deepEqual(plan.articulos.map(a => a.neto), [5, 4.99, 0.01]);
    assert.equal(plan.monto, 2.5);
    assert.equal(plan.articulos[1].admiteReposicion, false);
    assert.throws(() => calcularDevolucion(datos, [{ ...linea, reponer: true }]), /histórico/);
});

test('rechaza importes y cantidades incoherentes, destinos ajenos y datos fiscales', () => {
    for (const cantidad of [0, -1, true, '0.00001', '1.00000000000000001', NaN]) {
        assert.throws(() => normalizarSolicitud({ ventaId: 1, lineas: [{ ...linea, cantidad }] }), /Cantidad/);
    }
    assert.throws(() => normalizarSolicitud({ ventaId: 1, lineas: [linea, linea] }), /repetido/);
    assert.throws(() => normalizarSolicitud({ ventaId: 1, lineas: [{ ...linea, reponer: 'false' }] }), /repone/);
    assert.throws(() => calcularDevolucion(datos, [{ ...linea, detalleId: 8 }]), /pertenece/);
    assert.throws(() => calcularDevolucion({ ...datos, pagos: [pagos[0]] }, [linea]), /pagos/);
    assert.throws(() => calcularDevolucion({ ...datos, venta: { ...venta, monto: 10.01 } }, []), /cabecera/);
    validarVenta(venta);
    for (const fiscal of [{ tipo_comprobante: 'factura' }, { solicitud_fiscal: true }, { cuf_autorizacion: 'CUF' }, { it_monto: 0.3 }, { it_porcentaje: 3 }]) {
        assert.throws(() => validarVenta({ ...venta, ...fiscal }), /fiscal/);
    }
});
