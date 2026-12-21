const test = require('node:test');
const assert = require('node:assert/strict');
const { prepararComparacion, resumirComparacion } = require('../../server/domain/comparacion');
const { hoyBolivia, desplazarDia, construirSolicitud } = require('../../app/admin/_lib/comparacion');

test('la selección inclusiva de la interfaz conserva calendario y filtros del contrato', () => {
    assert.equal(hoyBolivia(new Date('2025-01-01T03:59:59Z')), '2024-12-31');
    assert.equal(hoyBolivia(new Date('2025-01-01T04:00:00Z')), '2025-01-01');
    assert.equal(desplazarDia('2024-02-29', 1), '2024-03-01');
    assert.equal(desplazarDia('2025-01-01', -1), '2024-12-31');
    assert.throws(() => desplazarDia('2024-02-30', 1));
    assert.throws(() => desplazarDia('9999-12-31', 1));
    const filtros = { desde: '2025-01-01', hasta: '2025-01-01', modo: 'elegido',
        baseDesde: '2024-02-28', baseHasta: '2024-02-29', cajaFisicaId: '2', canal: 'local' };
    const solicitud = construirSolicitud(filtros);
    assert.deepEqual(solicitud, {
        actual: { desde: '2025-01-01', hastaExclusivo: '2025-01-02' },
        base: { desde: '2024-02-28', hastaExclusivo: '2024-03-01' },
        cajaFisicaId: 2, canal: 'local'
    });
    const anterior = construirSolicitud({ ...filtros, modo: 'anterior', cajaFisicaId: '', canal: '' });
    assert.equal(anterior.base, null);
    assert.equal(anterior.cajaFisicaId, null);
    assert.equal(anterior.canal, null);
    assert.equal(prepararComparacion(anterior).base.desde, '2024-12-31');
});

test('calendario boliviano: cambio de mes, año, bisiesto y día incompleto', () => {
    const ahora = new Date('2025-01-02T03:59:59Z'); // 1 de enero en Bolivia
    const resultado = prepararComparacion({ actual: { desde: '2025-01-01', hastaExclusivo: '2025-01-02' } }, ahora);
    assert.deepEqual(resultado.actual, { desde: '2025-01-01', hastaExclusivo: '2025-01-02', dias: 1, incompleto: true });
    assert.deepEqual(resultado.base, { desde: '2024-12-31', hastaExclusivo: '2025-01-01', dias: 1, incompleto: false });
    assert.equal(resultado.modo, 'anterior');
    assert.equal(prepararComparacion({ actual: resultado.actual }, new Date('2025-01-02T04:00:00Z')).actual.incompleto, false);

    const marzo = prepararComparacion({ actual: { desde: '2024-03-01', hastaExclusivo: '2024-03-03' } }, ahora);
    assert.deepEqual(marzo.base, { desde: '2024-02-28', hastaExclusivo: '2024-03-01', dias: 2, incompleto: false });
    const elegido = prepararComparacion({
        actual: { desde: '2024-02-01', hastaExclusivo: '2024-03-01' },
        base: { desde: '2024-01-01', hastaExclusivo: '2024-02-01' }
    }, ahora);
    assert.equal(elegido.actual.dias, 29);
    assert.equal(elegido.base.dias, 31);
    assert.equal(elegido.modo, 'elegido');
});

test('rechaza intervalos y filtros inválidos con status 400', () => {
    const actual = { desde: '2024-02-28', hastaExclusivo: '2024-03-01' };
    for (const datos of [null, {}, { actual: { ...actual, desde: '2023-02-29' } },
        { actual: { ...actual, desde: '2024-02-30' } }, { actual: { ...actual, desde: '2024-02-28T00:00:00Z' } },
        { actual: { ...actual, hastaExclusivo: actual.desde } }, { actual, base: { desde: '2025-01-02', hastaExclusivo: '2025-01-01' } },
        { actual, cajaFisicaId: -1 }, { actual, cajaFisicaId: true }, { actual, canal: 'efectivo' },
        { actual: { desde: '0001-01-01', hastaExclusivo: '0001-01-02' } }]) {
        assert.throws(() => prepararComparacion(datos), { status: 400 });
    }
});

test('comparación exacta de importes, tickets y porcentajes con base cero o negativa', () => {
    const consulta = prepararComparacion({
        actual: { desde: '2025-01-01', hastaExclusivo: '2025-01-03' },
        base: { desde: '2024-12-31', hastaExclusivo: '2025-01-01' }
    });
    const actual = { ventas: '125.00', devoluciones: '0.00', tickets: '2' };
    const base = { ventas: '100.00', devoluciones: '0.00', tickets: '1' };
    const resultado = resumirComparacion(consulta, { actual, base });
    assert.equal(resultado.distintaDuracion, true);
    assert.equal(resultado.actual.ticketPromedio, 62.5);
    assert.deepEqual(resultado.variaciones, {
        ventasTotales: { absoluta: 25, porcentual: 25 },
        ventasNetas: { absoluta: 25, porcentual: 25 },
        cantidadTickets: { absoluta: 1, porcentual: 100 },
        ticketPromedio: { absoluta: -37.5, porcentual: -37.5 }
    });

    const vacio = { ventas: '0.00', devoluciones: '0.00', tickets: '0' };
    const sinBase = resumirComparacion(consulta, { actual, base: vacio });
    assert.equal(sinBase.base.ticketPromedio, 0);
    assert.deepEqual(sinBase.variaciones.ventasNetas, { absoluta: 125, porcentual: null });
    assert.deepEqual(sinBase.variaciones.cantidadTickets, { absoluta: 2, porcentual: null });
    const negativo = resumirComparacion(consulta, {
        actual: { ventas: '10.00', devoluciones: '12.00', tickets: '3' },
        base: { ventas: '0.00', devoluciones: '4.00', tickets: '0' }
    });
    assert.equal(negativo.actual.ticketPromedio, 3.33);
    assert.equal(negativo.actual.ventasNetas, -2);
    assert.deepEqual(negativo.variaciones.ventasNetas, { absoluta: 2, porcentual: 50 });
    const centavos = resumirComparacion(consulta, {
        actual: { ventas: '0.05', devoluciones: '0.00', tickets: '2' },
        base: { ventas: '0.03', devoluciones: '0.00', tickets: '1' }
    });
    assert.equal(centavos.actual.ticketPromedio, 0.03);
    assert.deepEqual(centavos.variaciones.ventasNetas, { absoluta: 0.02, porcentual: 66.67 });
});
