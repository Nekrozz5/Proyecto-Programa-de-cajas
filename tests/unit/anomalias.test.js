const test = require('node:test');
const assert = require('node:assert/strict');
const {
    validarPeriodoAnomalias, validarReglasAnomalias, evaluarIndicadores, validarMotivoRevision
} = require('../../server/domain/anomalias');

const inicio = '2025-06-01T23:00:00.000Z';
const fin = '2025-06-02T00:00:00.000Z';
const reglas = { anulacionesMinimas: 3, descuentoMinimoPuntosBase: 2000, ventasMinimasDescuento: 4 };

test('una hora UTC cerrada se valida sin normalizar fechas inválidas', () => {
    assert.deepEqual(validarPeriodoAnomalias(inicio, Date.parse(fin)), { desde: inicio, hasta: fin });
    for (const desde of ['2025-02-30T23:00:00.000Z', '2025-06-01T23:01:00.000Z',
        '2025-06-01T19:00:00.000-04:00', '0000-01-01T00:00:00.000Z', null]) {
        assert.throws(() => validarPeriodoAnomalias(desde, Date.parse(fin)), { status: 400 });
    }
    assert.throws(() => validarPeriodoAnomalias(inicio, Date.parse(fin) - 1), { status: 400 });
});

test('la regla de frecuencia alcanza el límite con tres y conserva el denominador', () => {
    const periodo = { desde: inicio, hasta: fin };
    const base = { ventasPeriodo: 5, anuladasFueraDeCohorte: 1, ventasEvaluables: 4, descuentosSobreUmbral: 0 };
    for (const [anuladas, cumple] of [[2, false], [3, true], [4, true]]) {
        const { anulacion } = evaluarIndicadores(periodo, reglas, { ...base, anuladas });
        assert.deepEqual(anulacion, {
            periodo, valorObservado: anuladas, umbral: { casosMinimos: 3 },
            base: { muestra: 6, ventasPeriodo: 5, anuladasFueraDeCohorte: 1 }, cumple
        });
    }
});

test('el descuento requiere un caso sobre el umbral y una muestra comparable suficiente', () => {
    const periodo = { desde: inicio, hasta: fin };
    const totales = { ventasPeriodo: 6, anuladas: 0, anuladasFueraDeCohorte: 0 };
    const medir = (ventasEvaluables, descuentosSobreUmbral) => evaluarIndicadores(
        periodo, reglas, { ...totales, ventasEvaluables, descuentosSobreUmbral }
    ).descuento;
    assert.deepEqual(medir(4, 1), {
        periodo, valorObservado: 1, umbral: { casosMinimos: 1, descuentoMinimoPuntosBase: 2000, muestraMinima: 4 },
        base: { muestra: 4, ventasPeriodo: 6, ventasNoEvaluables: 2 }, cumple: true
    });
    assert.equal(medir(3, 1).cumple, false);
    assert.equal(medir(4, 0).cumple, false);
    assert.equal(medir(0, 0).cumple, false);
});

test('los parámetros de reglas y los motivos inválidos se rechazan', () => {
    assert.deepEqual(validarReglasAnomalias(reglas), reglas);
    for (const configuracion of [undefined, {}, { ...reglas, anulacionesMinimas: 0 },
        { ...reglas, descuentoMinimoPuntosBase: 10_001 }, { ...reglas, ventasMinimasDescuento: '4' },
        { ...reglas, actorId: '1' }]) {
        assert.throws(() => validarReglasAnomalias(configuracion), { status: 400 });
    }
    assert.equal(validarMotivoRevision('  Cuadre revisado  '), 'Cuadre revisado');
    for (const motivo of [undefined, '  ab ', 'a\nb', 'a'.repeat(501)]) {
        assert.throws(() => validarMotivoRevision(motivo), { status: 400 });
    }
});
