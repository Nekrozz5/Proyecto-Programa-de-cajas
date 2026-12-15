const assert = require('node:assert/strict');
const { casoFiscal, cuentaOk, documento } = require('../fixtures/fiscal/postgres');
const { cuenta, emitir, historial, consulta, exito, timeout, errorHttp } = require('../fixtures/fiscal/http');

const dia = 86_400_000;
const incierto = ['incierto', null];
const sinCoincidencias = [historial, exito({ facturas: [] })];

casoFiscal('29 días desde el primer intento, sin renovar el plazo al reintentar', {}, async (t, negocio) => {
    const { procesar, llamadas } = negocio.simular([
        cuentaOk, [emitir, timeout],
        cuentaOk, sinCoincidencias, [emitir, timeout],
        cuentaOk, sinCoincidencias,
        cuentaOk, sinCoincidencias
    ]);
    assert.equal((await procesar()).estado, 'incierta');
    const primera = await negocio.verificar('incierta', [incierto]);
    // La solicitud pudo permanecer pendiente antes del primer envío.
    const inicio = primera.ultimo_intento.getTime() - 28 * dia;
    await negocio.pool.query(`UPDATE solicitudes_fiscales SET creado_en = $1, ultimo_intento = $2 WHERE id = $3`,
        [new Date(inicio - 7 * dia), new Date(inicio), primera.id]);
    await negocio.pool.query('UPDATE intentos_fiscales SET creado_en = $1 WHERE solicitud_id = $2',
        [new Date(inicio), primera.id]);
    let ahora = inicio + 29 * dia;
    t.mock.method(Date, 'now', () => ahora);
    assert.deepEqual(await procesar(), { estado: 'incierta' });
    const segunda = await negocio.verificar('incierta', [incierto, incierto]);
    assert.ok(segunda.ultimo_intento.getTime() > inicio);

    for (const exceso of [1, dia]) {
        ahora = inicio + 29 * dia + exceso;
        const resultado = await procesar();
        assert.equal(resultado.estado, 'incierta');
        assert.equal(llamadas.filter(({ method }) => method === 'POST').length, 2, 'Reemisión fuera de plazo');
        assert.match(resultado.motivo, /Conciliación requerida/);
    }
    await negocio.verificar('incierta', [incierto, incierto, incierto, incierto]);
});

casoFiscal('una coincidencia por clave después de 29 días permite conciliar sin volver a emitir', {},
    async (t, negocio) => {
        const { procesar } = negocio.simular([
            cuentaOk, [emitir, timeout],
            cuentaOk, [historial, exito([
                { idempotency_key: 'otra-clave', cuf: 'CUF-AJENO' },
                { idempotency_key: negocio.clave, cuf: documento.cuf }
            ])],
            [consulta, exito(documento)]
        ]);
        assert.equal((await procesar()).estado, 'incierta');
        const primera = await negocio.verificar('incierta', [incierto]);
        t.mock.method(Date, 'now', () => primera.ultimo_intento.getTime() + 30 * dia);
        assert.equal((await procesar()).estado, 'emitida');
        assert.equal((await procesar()).estado, 'emitida');
        await negocio.verificar('emitida', [incierto, ['confirmado', 200]]);
    });

casoFiscal('tras rechazo, historial sin coincidencias permite repetir con la misma clave dentro del plazo', {},
    async (t, negocio) => {
        const { procesar } = negocio.simular([
            cuentaOk, [emitir, errorHttp(422)],
            cuentaOk, [historial, exito({ facturas: [{ idempotencia: 'otra-clave', cuf: 'CUF-AJENO' }] })],
            [emitir, exito({ cuf: documento.cuf }, 201)], [consulta, exito(documento)]
        ]);
        assert.equal((await procesar()).estado, 'rechazada');
        await negocio.verificar('rechazada', [['rechazado', 422]]);
        assert.equal((await procesar()).estado, 'emitida');
        await negocio.verificar('emitida', [['rechazado', 422], ['confirmado', 201]]);
    });

casoFiscal('una emisión incompleta se recupera por CUF sin consultar historial ni reenviar', {}, async (t, negocio) => {
    const { procesar } = negocio.simular([
        cuentaOk, [emitir, exito({ cuf: documento.cuf }, 201)], [consulta, timeout],
        cuentaOk, [consulta, exito(documento)]
    ]);
    assert.equal((await procesar()).estado, 'incierta');
    const primera = await negocio.verificar('incierta', [['incierto', 201]]);
    assert.equal(primera.cuf, documento.cuf);
    assert.equal((await procesar()).estado, 'emitida');
    await negocio.verificar('emitida', [['incierto', 201], ['confirmado', 200]]);
});

for (const [nombre, pasos] of [
    ['historial inaccesible', () => [[historial, timeout]]],
    ['historial ilegible', () => [[historial, exito({ facturas: {} })]]],
    ['historial sin lista', () => [[historial, exito({})]]],
    ['historial con fila nula', () => [[historial, exito([null])]]],
    ['historial sin claves comparables', () => [[historial, exito([{ cuf: documento.cuf }])]]],
    ['historial con clave ambigua', (clave) => [[historial, exito([
        { idempotencia: clave, cuf: documento.cuf }, { idempotencia: clave, cuf: 'CUF-OTRO' }
    ])]]],
    ['coincidencia sin CUF', (clave) => [[historial, exito([{ idempotencia: clave }])]]],
    ['coincidencia sin detalle', (clave) => [
        [historial, exito([{ idempotencia: clave, cuf: documento.cuf }])], [consulta, timeout]
    ]],
    ['historial fallido con datos', (clave) => [
        [historial, exito([{ idempotencia: clave, cuf: documento.cuf }], 503)]
    ]]
]) {
    casoFiscal(nombre + ' exige conciliación, sin un segundo POST', {}, async (t, negocio) => {
        const { procesar, llamadas } = negocio.simular([
            cuentaOk, [emitir, timeout], cuentaOk, ...pasos(negocio.clave)
        ]);
        await procesar();
        const resultado = await procesar();
        assert.equal(llamadas.filter(({ method }) => method === 'POST').length, 1);
        assert.equal(resultado.estado, 'incierta');
        assert.match(resultado.motivo, /Conciliación requerida/);
        await negocio.verificar('incierta', [incierto, incierto]);
    });
}

casoFiscal('si ya hay CUF, un segundo timeout conserva la evidencia sin reemitir', {}, async (t, negocio) => {
    const { procesar } = negocio.simular([
        cuentaOk, [emitir, exito({ cuf: documento.cuf }, 201)], [consulta, timeout],
        cuentaOk, [consulta, timeout],
        cuentaOk, [consulta, exito(documento)]
    ]);
    assert.equal((await procesar()).estado, 'incierta');
    assert.equal((await procesar()).estado, 'incierta');
    const solicitud = await negocio.verificar('incierta', [['incierto', 201], incierto]);
    assert.equal(solicitud.cuf, documento.cuf);
    assert.equal((await procesar()).estado, 'emitida');
    await negocio.verificar('emitida', [['incierto', 201], incierto, ['confirmado', 200]]);
});

casoFiscal('el CUF del detalle debe corresponder al hallado por idempotencia', {}, async (t, negocio) => {
    const { procesar } = negocio.simular([
        cuentaOk, [emitir, timeout], cuentaOk,
        [historial, exito([{ idempotencia: negocio.clave, cuf: documento.cuf }])],
        [consulta, exito({ ...documento, cuf: 'CUF-DISTINTO' })]
    ]);
    await procesar();
    assert.equal((await procesar()).estado, 'incierta');
    await negocio.verificar('incierta', [incierto, ['incierto', 200]]);
});

casoFiscal('conserva el CUF del historial si falla el detalle y lo recupera al reintentar', {}, async (t, negocio) => {
    const { procesar } = negocio.simular([
        cuentaOk, [emitir, timeout], cuentaOk,
        [historial, exito([{ idempotencia: negocio.clave, cuf: documento.cuf }])],
        [consulta, timeout], cuentaOk, [consulta, exito(documento)]
    ]);
    await procesar();
    await procesar();
    const solicitud = await negocio.verificar('incierta', [incierto, incierto]);
    assert.equal(solicitud.cuf, documento.cuf);
    assert.equal((await procesar()).estado, 'emitida');
    await negocio.verificar('emitida', [incierto, incierto, ['confirmado', 200]]);
});

// El doble controla el orden de los dos procesos sin pausas ni carreras dependientes del equipo.
casoFiscal('dos llamadas concurrentes durante el POST generan una sola emisión', {}, async (t, negocio) => {
    let concurrente;
    const { procesar } = negocio.simular([
        cuentaOk, [emitir, async () => {
            concurrente = await procesar();
            return exito({ cuf: documento.cuf }, 201);
        }],
        cuentaOk, [consulta, exito(documento)]
    ]);
    assert.equal((await procesar()).estado, 'emitida');
    assert.equal(concurrente.estado, 'incierta');
    assert.match(concurrente.motivo, /en curso/);
    await negocio.verificar('emitida', [['confirmado', 201]]);
});

casoFiscal('si otro proceso sufrió timeout durante la consulta de cuenta, hay que conciliar', {}, async (t, negocio) => {
    let concurrente;
    const { procesar, llamadas } = negocio.simular([
        [cuenta, async () => {
            concurrente = await procesar();
            await negocio.verificar('incierta', [incierto]);
            return cuentaOk[1];
        }],
        cuentaOk, [emitir, timeout],
        [historial, exito([{ idempotencia: negocio.clave, cuf: documento.cuf }])],
        [consulta, exito(documento)]
    ]);
    const resultado = await procesar();
    assert.equal(concurrente.estado, 'incierta');
    assert.equal(llamadas.filter(({ method }) => method === 'POST').length, 1);
    assert.equal(resultado.estado, 'emitida');
    await negocio.verificar('emitida', [incierto, ['confirmado', 200]]);
});
