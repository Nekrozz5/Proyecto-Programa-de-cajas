const assert = require('node:assert/strict');
const { casoFiscal, documento, emisionOk } = require('../fixtures/fiscal/postgres');
const { anular, consulta, exito, timeout } = require('../fixtures/fiscal/http');

const confirmada = [['confirmado', 201]];
const anulada = [consulta, exito({ cuf: documento.cuf, estado: 'ANULADA' })];

async function verificarAjuste(negocio, estado, peticion) {
    const { rows } = await negocio.pool.query(`SELECT a.tipo, a.estado, a.idempotencia, a.motivo,
        s.movimiento_id FROM ajustes_fiscales a JOIN solicitudes_fiscales s ON s.id = a.solicitud_id`);
    if (!estado) return assert.deepEqual(rows, []);
    const clave = peticion.headers['X-Idempotency-Key'];
    assert.ok(clave);
    assert.notEqual(clave, negocio.clave);
    assert.deepEqual(JSON.parse(peticion.body), { motivo: 2 });
    assert.deepEqual(rows, [{
        tipo: 'anulacion', estado, idempotencia: clave, motivo: '2', movimiento_id: negocio.movimientoId
    }]);
}

casoFiscal('la anulación fiscal deja la venta completada hasta la anulación interna', {}, async (t, negocio) => {
    const fiscal = negocio.simular([...emisionOk, [anular, exito({})], anulada]);
    await assert.rejects(fiscal.anular(2), /Solo una factura fiscal emitida/);
    await fiscal.procesar();
    await assert.rejects(fiscal.anular(9), /Motivo/);
    await verificarAjuste(negocio, null);
    assert.deepEqual(await fiscal.anular(2), { estado: 'anulada' });
    const solicitud = await negocio.verificar('anulada', confirmada);
    assert.equal(solicitud.estado_proveedor, 'ANULADA');
    await verificarAjuste(negocio, 'emitida', fiscal.llamadas[3]);
    await assert.rejects(fiscal.anular(2), /Solo una factura fiscal emitida/);
    await negocio.anularVenta();
    await negocio.verificar('anulada', confirmada, 'anulado');
    await verificarAjuste(negocio, 'emitida', fiscal.llamadas[3]);
});

casoFiscal('anular la venta conserva la factura y no afecta al segundo negocio', { dosNegocios: true },
    async (t, a, b) => {
        const primera = a.simular([...emisionOk, [anular, exito({})], anulada]);
        const segunda = b.simular([]);
        await primera.procesar();
        await a.anularVenta();
        await a.verificar('emitida', confirmada, 'anulado');
        await verificarAjuste(a, null);
        assert.equal((await primera.anular(2)).estado, 'anulada');
        await a.verificar('anulada', confirmada, 'anulado');
        await verificarAjuste(a, 'emitida', primera.llamadas[3]);
        await b.verificar('pendiente');
        await verificarAjuste(b, null);
        await assert.rejects(segunda.anular(2), /Solo una factura fiscal emitida/);
    });

casoFiscal('tras timeout de anulación se consulta el CUF hasta confirmar sin repetir el POST', {}, async (t, negocio) => {
    const fiscal = negocio.simular([...emisionOk, [anular, timeout], [consulta, exito(documento)], anulada]);
    await fiscal.procesar();
    for (let i = 0; i < 2; i++) {
        assert.equal((await fiscal.anular(2)).estado, 'incierta');
        await negocio.verificar('emitida', confirmada);
        await verificarAjuste(negocio, 'incierta', fiscal.llamadas[3]);
    }
    assert.equal((await fiscal.anular(2)).estado, 'anulada');
    await negocio.verificar('anulada', confirmada);
    await verificarAjuste(negocio, 'emitida', fiscal.llamadas[3]);
});

casoFiscal('una anulación interna previa a emitir impide el envío fiscal', {}, async (t, negocio) => {
    const fiscal = negocio.simular([]);
    await negocio.anularVenta();
    const resultado = await fiscal.procesar();
    assert.match(resultado.motivo, /Venta interna anulada/);
    await negocio.verificar('pendiente', [], 'anulado');
    await verificarAjuste(negocio, null);
});

casoFiscal('un estado ANULADA de otro CUF no cierra el ajuste ni en el reintento', {}, async (t, negocio) => {
    const ajena = [consulta, exito({ cuf: 'CUF-AJENO', estado: 'ANULADA' })];
    const fiscal = negocio.simular([...emisionOk, [anular, exito({})], ajena, ajena, anulada]);
    await fiscal.procesar();
    for (let i = 0; i < 2; i++) {
        assert.equal((await fiscal.anular(2)).estado, 'incierta');
        await negocio.verificar('emitida', confirmada);
        await verificarAjuste(negocio, 'incierta', fiscal.llamadas[3]);
    }
    assert.equal((await fiscal.anular(2)).estado, 'anulada');
    await negocio.verificar('anulada', confirmada);
    await verificarAjuste(negocio, 'emitida', fiscal.llamadas[3]);
});

casoFiscal('dos anulaciones simultáneas crean un único ajuste y envían un solo POST', {}, async (t, negocio) => {
    const fiscal = negocio.simular([...emisionOk, [anular, timeout], anulada]);
    await fiscal.procesar();

    // Retener la primera inserción hasta que ambas llamadas disputen la creación del ajuste.
    const barrera = await negocio.pool.connect();
    let llamadas;
    let resultados;
    let terminadas = 0;
    try {
        await barrera.query('BEGIN');
        await barrera.query('LOCK TABLE ajustes_fiscales IN SHARE MODE');
        const solicitar = () => fiscal.anular(2).finally(() => { terminadas++; });
        llamadas = Promise.allSettled([solicitar(), solicitar()]);
        const limite = Date.now() + 5000;
        for (;;) {
            const { rowCount } = await barrera.query(`SELECT pid FROM pg_locks
                WHERE relation = 'ajustes_fiscales'::regclass AND NOT granted
                  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
            if (rowCount + terminadas === 2) break;
            assert.ok(Date.now() < limite, 'Las dos anulaciones no alcanzaron la barrera');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    } finally {
        try {
            await barrera.query('ROLLBACK');
        } finally {
            barrera.release();
            resultados = await llamadas;
        }
    }
    for (const resultado of resultados) {
        if (resultado.status === 'rejected') throw resultado.reason;
        assert.equal(resultado.value.estado, 'incierta');
    }
    assert.equal(fiscal.llamadas.length - emisionOk.length, 1, 'Se duplicó la petición de anulación');
    await verificarAjuste(negocio, 'incierta', fiscal.llamadas[3]);
    await negocio.verificar('emitida', confirmada);
    assert.equal((await fiscal.anular(2)).estado, 'anulada');
    await verificarAjuste(negocio, 'emitida', fiscal.llamadas[3]);
    await negocio.verificar('anulada', confirmada);
});
