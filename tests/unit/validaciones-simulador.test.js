const test = require('node:test');
const assert = require('node:assert/strict');
const { centavos, comprobarImportes, crearRegistro } = require('../helpers/validaciones-simulador');

test('el arqueo falla si una expectativa se desvía un centavo, incluso en diferencias de cierre', () => {
    const arqueo = { efectivo_esperado: '192.00', qr_esperado: 32, diferencia_qr: 0 };
    comprobarImportes(arqueo, { efectivo_esperado: 192, qr_esperado: 32, diferencia_qr: 0 });
    for (const [campo, importe] of [['efectivo_esperado', 192.01], ['qr_esperado', 31.99], ['diferencia_qr', -0.01]]) {
        assert.throws(() => comprobarImportes(arqueo, { [campo]: importe }), new RegExp(campo));
    }
});

test('un importe final ausente o inválido nunca equivale a cero', () => {
    for (const valor of [null, undefined, '', '  ', NaN, Infinity, -Infinity, 'NaN', 'Infinity', false, [], '0.001']) {
        assert.throws(() => comprobarImportes({ diferencia: valor }, { diferencia: 0 }), /diferencia/);
        assert.throws(() => comprobarImportes({ diferencia: 0 }, { diferencia: valor }), /diferencia/);
    }
    assert.equal(centavos('0.2900'), 29);
    assert.equal(centavos(-0.01), -1);
});

test('el registro rechaza duplicados, desconocidos y refleja escenarios omitidos', async () => {
    assert.throws(() => crearRegistro(['caja', 'caja']), /duplicado/);
    const registro = crearRegistro(['caja', 'cierre']);
    const validar = () => ({ ok: true, motivo: 'Apertura comprobada' });
    await registro.ejecutar('caja', () => 1, { validar });
    await assert.rejects(registro.ejecutar('caja', () => 1, { validar }), /duplicado/);
    await assert.rejects(registro.ejecutar('otro', () => 1, { validar }), /desconocido/);
    assert.deepEqual(registro.resumen(), { ejecutados: 1, aprobados: 1, fallidos: 0, omitidos: ['cierre'] });
});

test('un paso sin validación explícita, con resultado incompleto o con un centavo de error falla', async () => {
    const invalidas = [
        null, {}, { validar: true }, { validar: () => undefined }, { validar: () => null },
        { validar: () => ({ ok: true, motivo: 1 }) }, { validar: () => Object.create({ ok: true }) },
        { validar: () => ({}) }, { validar: () => ({ ok: 1 }) }, { validar: () => ({ ok: false }) },
        { validar: (datos) => {
            comprobarImportes(datos, { efectivo_esperado: 191.99 });
            return { ok: true };
        } }
    ];
    const ids = invalidas.map((_, i) => `arqueo-${i}`);
    const registro = crearRegistro(ids);
    for (const [i, opciones] of invalidas.entries()) {
        const evento = await registro.ejecutar(ids[i], () => ({ efectivo_esperado: 192 }), opciones);
        assert.equal(evento.estado, 'FALLA_LOGICA');
        if (i === ids.length - 1) assert.match(evento.diagnostico, /efectivo_esperado/);
    }
    assert.deepEqual(registro.resumen(), { ejecutados: ids.length, aprobados: 0, fallidos: ids.length, omitidos: [] });
});

test('un rechazo esperado solo aprueba cuando coincide el error de la acción', async () => {
    const registro = crearRegistro(['negativa', 'cero', 'inesperado']);
    const opciones = { esperaError: /cantidad/ };
    await registro.ejecutar('negativa', () => { throw new Error('cantidad'); }, opciones);
    await registro.ejecutar('cero', () => null, opciones);
    await registro.ejecutar('inesperado', () => { throw new Error('conexión'); }, opciones);
    assert.deepEqual(registro.resumen(), { ejecutados: 3, aprobados: 1, fallidos: 2, omitidos: [] });
});

test('un escenario iniciado sin resultado todavía cuenta como omitido al cerrar el informe', async () => {
    const registro = crearRegistro(['cierre']);
    const enCurso = registro.ejecutar('cierre', async () => 0, { validar: () => ({ ok: true }) });
    assert.deepEqual(registro.resumen().omitidos, ['cierre']);
    await enCurso;
    assert.deepEqual(registro.resumen(), { ejecutados: 1, aprobados: 1, fallidos: 0, omitidos: [] });
});
