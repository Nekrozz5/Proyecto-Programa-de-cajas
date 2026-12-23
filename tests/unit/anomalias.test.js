const test = require('node:test');
const assert = require('node:assert/strict');
const {
    REGLAS_PROPUESTAS, iniciosReglas, siguienteHoraAnomalias, ultimaHoraCerrada,
    validarPeriodoAnomalias, validarReglasAnomalias, evaluarIndicadores, validarMotivoRevision
} = require('../../server/domain/anomalias');
const { iniciarProcesadorAnomalias } = require('../../server/lib/procesador-anomalias');

const inicio = '2025-06-01T23:00:00.000Z';
const fin = '2025-06-02T00:00:00.000Z';
const reglas = { anulacionesMinimas: 3, descuentoMinimoPuntosBase: 2000, ventasMinimasDescuento: 4 };

test('el corte UTC excluye la hora abierta y recupera cada regla desde su propia activación', () => {
    const corte = Date.parse(fin);
    const siguiente = Date.parse('2025-06-02T01:00:00.000Z');
    assert.deepEqual(REGLAS_PROPUESTAS, reglas);
    assert.equal(ultimaHoraCerrada(corte - 1), '2025-06-01T22:00:00.000Z');
    assert.equal(ultimaHoraCerrada(corte), inicio);
    assert.throws(() => ultimaHoraCerrada(NaN), RangeError);
    const ambas = { anulacion: true, descuento: true };
    const primera = iniciosReglas({ ...ambas, descuento: false }, {}, corte);
    assert.deepEqual(primera, { anulacion: inicio, descuento: null });
    const activadas = iniciosReglas(ambas, primera, siguiente);
    assert.deepEqual(activadas, { anulacion: inicio, descuento: fin });
    assert.deepEqual(siguienteHoraAnomalias(activadas, {}, siguiente), {
        periodo: { desde: inicio, hasta: fin }, origenes: ['anulacion']
    });
    const completadas = { anulacion: inicio };
    assert.equal(siguienteHoraAnomalias(activadas, completadas, siguiente - 1), null);
    assert.deepEqual(siguienteHoraAnomalias(activadas, completadas, siguiente), {
        periodo: { desde: fin, hasta: '2025-06-02T01:00:00.000Z' }, origenes: ['anulacion', 'descuento']
    });
    const pausadas = iniciosReglas({ anulacion: false, descuento: false }, activadas, siguiente);
    assert.equal(siguienteHoraAnomalias(pausadas, completadas, siguiente), null);
    const reactivadas = iniciosReglas(ambas, pausadas, Date.parse('2025-06-02T08:15:00.000Z'));
    assert.deepEqual(reactivadas, { anulacion: '2025-06-02T07:00:00.000Z', descuento: '2025-06-02T07:00:00.000Z' });
    for (const valor of [null, {}, { ...ambas, descuento: 1 }, { ...ambas, tenantId: 'otro' }]) {
        assert.throws(() => iniciosReglas(valor, {}, corte), { status: 400 });
    }
});

test('un solo temporizador al arrancar, cada cinco minutos y sin ciclos reales en pruebas o build', async t => {
    const clave = Symbol.for('programa-cajas.procesadorAnomalias');
    const fase = process.env.NEXT_PHASE;
    const entorno = process.env.NODE_ENV;
    t.after(() => {
        delete globalThis[clave];
        if (fase === undefined) delete process.env.NEXT_PHASE;
        else process.env.NEXT_PHASE = fase;
        if (entorno === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = entorno;
    });
    const tareas = [];
    let ahora = Date.parse(fin);
    let ciclos = 0;
    const opciones = {
        reloj: () => ahora,
        listar: async () => {
            ciclos++;
            if (ciclos === 2) ahora += 20_000;
            return [];
        },
        programar: (ejecutar, espera) => {
            tareas.push({ ejecutar, espera });
            return { unref() {} };
        }
    };
    process.env.NODE_ENV = 'test';
    process.env.NEXT_PHASE = 'phase-production-build';
    iniciarProcesadorAnomalias(opciones);
    delete process.env.NEXT_PHASE;
    iniciarProcesadorAnomalias({ programar: opciones.programar });
    assert.equal(tareas.length, 0);
    iniciarProcesadorAnomalias(opciones);
    iniciarProcesadorAnomalias(opciones);
    assert.deepEqual(tareas.map(tarea => tarea.espera), [0]);
    await tareas[0].ejecutar();
    iniciarProcesadorAnomalias(opciones);
    assert.deepEqual(tareas.map(tarea => tarea.espera), [0, 300_000]);
    ahora += 300_000;
    await tareas[1].ejecutar();
    assert.deepEqual(tareas.map(tarea => tarea.espera), [0, 300_000, 280_000]);
    assert.equal(ciclos, 2);
});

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
