const test = require('node:test');
const assert = require('node:assert/strict');
const { iniciarProcesadorReporteDiario } = require('../../server/lib/procesador-reporte-diario');
const {
    calendarioDiario, fechaCerrada, validarProgramacion, resumirDia, esBuzonIndividual,
    resultadoEntrega, textoResumen
} = require('../../server/domain/diario');

test('medianoche de Bolivia, año bisiesto y día cerrado estricto', () => {
    const antes = calendarioDiario(new Date('2024-03-01T03:59:59.999Z'));
    assert.equal(antes.hora, '23:59');
    assert.equal(antes.ayer, '2024-02-28');
    const corte = calendarioDiario(new Date('2024-03-01T04:00:00Z'));
    assert.deepEqual(corte, { hoy: '2024-03-01', ayer: '2024-02-29', hora: '00:00', zona: 'America/La_Paz' });
    assert.equal(fechaCerrada('2024-02-29', corte), '2024-02-29');
    for (const fecha of ['2024-03-01', '2025-01-01', '2023-02-29', '2024-02-01T00:00', null, ['2024-01-01']]) {
        assert.throws(() => fechaCerrada(fecha, corte), { status: 400 });
    }
});

test('solo se admite una hora civil y activación explícita', () => {
    for (const hora of ['00:00', '23:59']) {
        assert.deepEqual(validarProgramacion({ activo: false, hora }), { activo: false, hora });
    }
    for (const hora of ['24:00', '0:00', '15:60', null, ['00:00']]) {
        assert.throws(() => validarProgramacion({ activo: true, hora }), { status: 400 });
    }
    for (const extra of [{ activo: 1 }, { tenantId: 'otro' }, { email: 'otro@example.test' }]) {
        assert.throws(() => validarProgramacion({ activo: true, hora: '00:00', ...extra }), { status: 400 });
    }
});

test('solo el modo interno arranca una vez y vuelve al siguiente corte aun si falla el registro', async t => {
    const pendientes = [];
    const errores = t.mock.method(console, 'error', () => {});
    let ahora = new Date('2026-02-01T10:59:00Z');
    let consultas = 0;
    const opciones = {
        reloj: () => ahora,
        programar(ciclo, demora) {
            pendientes.push({ ciclo, demora });
            return { unref() {} };
        },
        async listar() {
            assert.equal(pendientes.length, 0);
            if (++consultas === 1) throw new Error('dato privado');
            return [];
        }
    };
    for (const modo of ['', 'externo', 'desactivado', 'desconocido']) {
        iniciarProcesadorReporteDiario({ ...opciones, modo });
    }
    const fase = process.env.NEXT_PHASE;
    try {
        process.env.NEXT_PHASE = 'phase-production-build';
        iniciarProcesadorReporteDiario({ ...opciones, modo: 'interno' });
    } finally {
        if (fase === undefined) delete process.env.NEXT_PHASE;
        else process.env.NEXT_PHASE = fase;
    }
    assert.deepEqual(pendientes, []);
    iniciarProcesadorReporteDiario({ ...opciones, modo: 'interno' });
    iniciarProcesadorReporteDiario({ ...opciones, modo: 'interno' });
    assert.deepEqual(pendientes.map(p => p.demora), [0]);
    await pendientes.shift().ciclo();
    assert.deepEqual(pendientes.map(p => p.demora), [60_000]);
    ahora = new Date('2026-02-01T11:00:00Z');
    await pendientes.shift().ciclo();
    assert.deepEqual(pendientes.map(p => p.demora), [300_000]);
    ahora = new Date('2026-03-01T03:55:00Z');
    await pendientes.shift().ciclo();
    assert.deepEqual(pendientes.map(p => p.demora), [240_000]);
    ahora = new Date('2026-03-01T03:59:00Z');
    await pendientes.shift().ciclo();
    assert.deepEqual(pendientes.map(p => p.demora), [60_000]);
    assert.equal(consultas, 4);
    assert.deepEqual(errores.mock.calls.map(c => c.arguments), [['[Diario] No se pudieron consultar los negocios activos.']]);
});

test('resumen comercial en centavos, egreso de otro día y cobertura del desglose', () => {
    const base = { cantidad: 1, turnos: 2, sin_conciliar: 0, efectivo: '0', qr: '0', pedidos_ya: '0', yango: '0' };
    const venta = { ...base, total: '0.30', efectivo: '0.10', qr: '0.20' };
    const egreso = { ...base, devolucion: true, total: '1.05', qr: '1.05' };
    const r = resumirDia([venta, egreso]);
    assert.deepEqual([r.tickets, r.turnos, r.cobradas, r.devoluciones, r.netas], [1, 2, 30, 105, -75]);
    assert.deepEqual(r.medios.qr, { cobradas: 20, devoluciones: 105, netas: -85 });
    assert.match(textoResumen(r), /Total: 0,30 \/ 1,05 \/ -0,75/);
    assert.equal(resumirDia([egreso]).netas, -105);
    assert.match(textoResumen(resumirDia([])), /Total: 0,00 \/ 0,00 \/ 0,00/);
    assert.match(textoResumen(resumirDia([{ ...base, total: '10', sin_conciliar: 1 }])), /sin conciliar.*1/);
    for (const fila of [{ ...venta, impreciso: true }, { ...venta, total: '0.001' }, { ...venta, qr: '1e50' }]) {
        assert.throws(() => resumirDia([fila]), { status: 409 });
    }
});

test('un solo buzón y evidencia explícita de aceptación o rechazo', () => {
    const email = 'a+uno@example.test';
    assert.ok(esBuzonIndividual(email));
    for (const valor of [email + ',b@example.test', 'Alias <' + email + '>', email + '\r\nBcc:b@example.test']) {
        assert.equal(esBuzonIndividual(valor), false);
    }
    assert.equal(resultadoEntrega(email, { accepted: [email] }), 'enviado');
    assert.equal(resultadoEntrega(email, { rejected: [email] }), 'fallido');
    assert.equal(resultadoEntrega(email, null, { responseCode: 451 }), 'fallido');
    assert.equal(resultadoEntrega(email, null, { code: 'EAUTH' }), 'fallido');
    assert.equal(resultadoEntrega(email, null, { code: 'ETIMEDOUT' }), 'incierto');
    assert.equal(resultadoEntrega(email, { messageId: 'id' }), 'incierto');
    assert.equal(resultadoEntrega(email, { accepted: [email], rejected: [email] }), 'incierto');
});
