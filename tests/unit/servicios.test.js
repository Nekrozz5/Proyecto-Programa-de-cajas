const test = require('node:test');
const assert = require('node:assert/strict');
const { mesConsulta, prepararServicio, resumirServicios } = require('../../server/domain/servicios');
const { analizarProducto, validarMargen } = require('../../lib/rentabilidad-servicios');

test('servicios por unidad, margen comparado, precio mínimo y equilibrio sin descontar dos veces', () => {
    const mes = { previsto: 2000, unidades: 1000 };
    const r = analizarProducto({ ingreso: 10, cmv: 3.5 }, mes, 45);
    assert.deepEqual(r, {
        serviciosUnidad: 2, costoTotal: 5.5, ganancia: 4.5, margenBruto: 65,
        margen: 45, precioSugerido: 10, equilibrio: 308
    });
    const datos = { ingreso: 25, cmv: 8.75, cantidad: 2.5 };
    assert.deepEqual(analizarProducto(datos, mes, '45,00'), r);
    assert.equal(analizarProducto(datos, mes, 30).precioSugerido, 7.86);
    assert.equal(analizarProducto(datos, { previsto: 1, unidades: 3 }, 0).precioSugerido, 3.84);
    assert.equal(analizarProducto(datos, { previsto: 0.01, unidades: '0.0025' }, 0).precioSugerido, 7.5);
});

test('sin ganancia bruta no hay equilibrio positivo y se rechazan márgenes o volúmenes inválidos', () => {
    const mes = { previsto: 25, unidades: 5 };
    const r = analizarProducto({ ingreso: 0, cmv: 3 }, mes, 0);
    assert.equal(r.margen, null);
    assert.equal(r.equilibrio, null);
    assert.equal(r.ganancia, -8);
    assert.equal(analizarProducto({ ingreso: 4, cmv: 4 }, mes).equilibrio, null);
    assert.equal(analizarProducto({ ingreso: 4, cmv: 3 }, { ...mes, previsto: 0 }).equilibrio, 0);
    assert.equal(analizarProducto({ ingreso: 4, cmv: 2.5 }, { previsto: 0, unidades: 0 }).precioSugerido, 3.58);
    for (const valor of ['100', -1, '20.001', '', null, '3e1']) assert.throws(() => validarMargen(valor), { status: 400 });
    for (const unidades of ['0', -1, '1.00001', '']) {
        assert.throws(() => analizarProducto({ ingreso: 4, cmv: 3 }, { ...mes, unidades }), /unidades/);
    }
});

const fijo = { mes: '2026-01', nombre: ' Alquiler  local ', tipo: 'fijo', importe: '800,25', version: 0 };

test('el mes predeterminado cambia a medianoche de Bolivia, incluso al cambiar de año', () => {
    assert.equal(mesConsulta({}, new Date('2026-01-01T03:59:59Z')), '2025-12');
    assert.equal(mesConsulta({}, new Date('2026-01-01T04:00:00Z')), '2026-01');
    for (const mes of [null, '', '0000-02', '2026-1', '2026-00', '2026-13', '2026-01-01']) {
        assert.throws(() => mesConsulta({ mes }), { status: 400 });
    }
});

test('se validan nombre, tipo, centavos exactos, versión y gasto de caja', () => {
    const crear = campos => prepararServicio({ ...fijo, ...campos });
    assert.equal(crear({}).centavos, 80025);
    assert.equal(crear({}).nombre, 'Alquiler local');
    for (const importe of [null, '', '0', -1, '1.001', '1e3', true, '90071992547410']) {
        assert.throws(() => crear({ importe }), { status: 400 });
    }
    for (const campos of [{ nombre: '  ' }, { nombre: 'a'.repeat(81) }, { tipo: 'otro' },
        { tipo: 'pausado', importe: null }, { tipo: 'pausado', version: 1 },
        { tipo: 'variable', importe: null, enCaja: true }, { version: -1 }, { enCaja: 'false' },
        { tenantId: 'ajeno' }, { usuarioId: 1 }]) {
        assert.throws(() => crear(campos), { status: 400 });
    }
    assert.equal(crear({ tipo: 'variable', importe: null }).centavos, null);
    assert.equal(crear({ tipo: 'variable', importe: '0' }).centavos, 0);
});

test('solo se arrastran costos fijos y se distinguen cero, pendiente y pausa', () => {
    const filas = [
        { nombre: 'Alquiler', tipo: 'fijo', centavos: '10', en_caja: true },
        { nombre: 'Luz', tipo: 'variable', centavos: '20' },
        { nombre: 'Agua', tipo: 'variable', centavos: '0' },
        { nombre: 'Gas', tipo: 'variable', centavos: null },
        { nombre: 'Internet', tipo: 'pausado', centavos: null }
    ].map((f, id) => ({ en_caja: false, desde: '2025-12', id: id + 1, ...f }));
    const diciembre = resumirServicios('2025-12', filas);
    assert.equal(diciembre.total, 0.3);
    assert.equal(diciembre.adicionales, 0.2);
    assert.equal(diciembre.pendientes, 1);
    assert.equal(diciembre.servicios[2].importe, 0);
    const enero = resumirServicios('2026-01', filas);
    assert.equal(enero.pendientes, 3);
    assert.equal(enero.servicios[1].importe, null);
    assert.equal(enero.enCaja, 0);
    assert.equal(enero.adicionales, 0.1);
});
