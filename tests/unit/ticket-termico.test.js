const test = require('node:test');
const assert = require('node:assert/strict');
const { prepararTicketTermico } = require('../../app/caja/_lib/ticket-termico.js');

const ticketMixto = {
    ejemplar: 'copia',
    movimientoId: '912',
    nroReciboInterno: '184',
    cajaId: '27',
    cajaFisicaId: '2',
    operadorId: '4',
    fechaHora: '2026-12-16T18:35:00.000Z',
    origenOffline: false,
    sincronizadoEn: null,
    canalVenta: 'local',
    subtotalBruto: 35.90,
    descuentoTotal: 2.50,
    montoTotal: 33.40,
    metodoPago: 'mixto',
    montoEfectivo: 13.40,
    montoQr: 20.00,
    recibido: 20.00,
    cambio: 6.60,
    items: [
        {
            detalleId: '100',
            productoId: '21',
            cantidad: 0.5,
            precioUnitario: 35.90,
            subtotal: 17.94,
            modificadores: [{ nombre: 'Ají de maní con piñón', precioAdicional: 0 }]
        },
        {
            detalleId: '101',
            productoId: '21',
            cantidad: 0.5,
            precioUnitario: 35.90,
            subtotal: 17.96,
            modificadores: [{ nombre: 'Extra de queso', precioAdicional: 0.04 }]
        }
    ]
};

test('presenta una copia mixta con los importes persistidos y la hora de La Paz', () => {
    const vista = prepararTicketTermico(ticketMixto, '  Café Ñandú  ');

    assert.equal(vista.copia, true);
    assert.equal(vista.negocio, 'Café Ñandú');
    assert.equal(vista.recibo, 'Recibo #184');
    assert.equal(vista.movimiento, 'Movimiento #912');
    assert.equal(vista.turno, 'Turno #27');
    assert.equal(vista.estacion, 'Estación #2');
    assert.equal(vista.operador, 'Operador #4');
    assert.equal(vista.canal, 'Mostrador');
    assert.equal(vista.fechaHora, '2026-12-16T18:35:00.000Z');
    assert.equal(vista.fechaLocal, '16/12/2026, 14:35');
    assert.deepEqual(
        [vista.bruto, vista.descuento, vista.total, vista.efectivo, vista.qr, vista.recibido, vista.cambio],
        ['35,90', '-2,50', '33,40', '13,40', '20,00', '20,00', '6,60']
    );
    assert.deepEqual(vista.lineas, [
        {
            id: '100',
            concepto: 'Producto #21',
            cantidad: '0,5',
            precioUnitario: '35,90',
            subtotal: '17,94',
            modificadores: [{ nombre: 'Ají de maní con piñón', adicional: '0,00' }]
        },
        {
            id: '101',
            concepto: 'Producto #21',
            cantidad: '0,5',
            precioUnitario: '35,90',
            subtotal: '17,96',
            modificadores: [{ nombre: 'Extra de queso', adicional: '0,04' }]
        }
    ]);
});

function comprobarTicketHistorico(origen = {}) {
    const vista = prepararTicketTermico({
        ...ticketMixto,
        nroReciboInterno: null,
        cajaFisicaId: null,
        canalVenta: null,
        fechaHora: '2026-12-16T02:05:00.000Z',
        ...origen,
        descuentoTotal: 0,
        subtotalBruto: 20,
        montoTotal: 20,
        metodoPago: 'qr',
        montoEfectivo: 0,
        montoQr: 20,
        recibido: null,
        cambio: null,
        items: [{
            detalleId: '102',
            productoId: null,
            cantidad: 1,
            precioUnitario: 20,
            subtotal: 20,
            modificadores: []
        }]
    });

    assert.equal(vista.movimiento, 'Movimiento #912');
    assert.equal(vista.fechaLocal, '15/12/2026, 22:05');
    assert.equal(vista.lineas[0].concepto, 'Línea #102');
    assert.deepEqual(vista.lineas[0].modificadores, []);
    assert.deepEqual(
        [vista.negocio, vista.recibo, vista.estacion, vista.canal, vista.efectivo, vista.recibido, vista.cambio],
        [null, null, null, null, null, null, null]
    );
    assert.equal(vista.descuento, '0,00');
    assert.equal(vista.qr, '20,00');
}

test('omite los datos históricos ausentes', () => comprobarTicketHistorico());

test.skip('mantiene la fecha original de la venta offline tras sincronizar', () => {
    comprobarTicketHistorico({ origenOffline: true, sincronizadoEn: '2026-12-16T16:00:00.000Z' });
});

test('conserva el cambio cero del efectivo exacto y señala el original', () => {
    const vista = prepararTicketTermico({
        ...ticketMixto,
        ejemplar: 'original',
        metodoPago: 'efectivo',
        montoEfectivo: 33.40,
        montoQr: 0,
        recibido: 33.40,
        cambio: 0
    }, ' ');

    assert.equal(vista.copia, false);
    assert.equal(vista.negocio, null);
    assert.deepEqual([vista.efectivo, vista.qr, vista.recibido, vista.cambio], ['33,40', null, '33,40', '0,00']);
});

test('mantiene cuatro decimales, textos largos e importes grandes sin alterar centavos', () => {
    const nombre = 'Opción de ají y piñón ' + 'Ñandú'.repeat(40);
    const grande = 90071992547409.9;
    const vista = prepararTicketTermico({
        ...ticketMixto,
        subtotalBruto: grande,
        descuentoTotal: 0,
        montoTotal: grande,
        metodoPago: 'qr',
        montoEfectivo: 0,
        montoQr: grande,
        recibido: null,
        cambio: null,
        items: [{
            detalleId: '9007199254740991',
            productoId: '9007199254740990',
            cantidad: 0.1256,
            precioUnitario: grande,
            subtotal: grande,
            modificadores: [{ nombre, precioAdicional: 0.01 }]
        }]
    });

    assert.equal(vista.total, '90.071.992.547.409,90');
    assert.equal(vista.qr, vista.total);
    assert.deepEqual(vista.lineas[0], {
        id: '9007199254740991',
        concepto: 'Producto #9007199254740990',
        cantidad: '0,1256',
        precioUnitario: '90.071.992.547.409,90',
        subtotal: '90.071.992.547.409,90',
        modificadores: [{ nombre, adicional: '0,01' }]
    });
});
