const assert = require('node:assert/strict');
const { casoFiscal, nit, documento, cuentaOk, emisionOk } = require('../fixtures/fiscal/postgres');
const { cuenta, emitir, consulta, historial, exito, errorHttp, timeout } = require('../fixtures/fiscal/http');

const cuentaMock = [cuenta, exito({ nit_empresa: nit, entorno: 'mock', es_prueba: true })];

casoFiscal('emisión con detalle completo confirma una sola vez tras el commit de la venta', {}, async (t, negocio) => {
    const { procesar, llamadas } = negocio.simular(emisionOk);
    await negocio.verificar('pendiente');
    const resultado = await procesar();
    assert.deepEqual(resultado, {
        estado: 'emitida', cuf: 'CUF-PRUEBA', numeroFiscal: '701', urlComprobante: documento.url_publica
    });
    assert.equal(JSON.parse(llamadas[1].body).cliente.numero_documento, 'CI-PRUEBA');
    assert.equal((await procesar()).estado, 'emitida');
    const solicitud = await negocio.verificar('emitida', [['confirmado', 201]]);
    assert.equal(solicitud.cuf, 'CUF-PRUEBA');
    assert.equal(solicitud.numero_fiscal, '701');
    assert.equal(solicitud.fiscal_ambito, 'NIT-PRUEBA-A:0:2');
    assert.equal(solicitud.fecha_emision.toISOString(), '2026-01-04T12:00:00.000Z');
    assert.equal(solicitud.monto_proveedor, '10.00');
    assert.equal(solicitud.iva_diferencia, '0.00');
});

casoFiscal('sin facturación el recibo interno no crea solicitud ni consulta al proveedor', { recibo: true },
    async (t, negocio) => {
        const { procesar } = negocio.simular([]);
        assert.deepEqual(await procesar(), { estado: 'sin_facturacion' });
        await negocio.verificar('sin_facturacion');
    });

for (const [nombre, opciones, motivo, pasos = []] of [
    ['proveedor deshabilitado', { deshabilitado: true }, /sin habilitación/],
    ['credencial ausente', { sinClave: true }, /Falta clave/],
    ['configuración incompleta', { incompleta: true }, /Configuración fiscal incompleta/],
    ['excepción sin homologación', { comprador: {
        clienteTipoDocumento: 'EXCEPCION', clienteExcepcionIdentificacion: 'Caso sintético'
    } }, /excepcional/],
    ['documento sustituto', { comprador: { clienteNitCi: '99001' } }, /NIT o CI/],
    ['pago mixto', { mixto: true }, /homologación/],
    ['NIT ajeno en cuenta', {}, /NIT/, [[cuenta, exito({ nit: 'NIT-OTRO' })]]],
    ['mock fuera de la excepción local', {}, /SIAT/, [cuentaMock]]
]) {
    casoFiscal(nombre + ' deja la solicitud pendiente sin intentar emitir', opciones, async (t, negocio) => {
        const { procesar } = negocio.simular(pasos);
        const resultado = await procesar();
        assert.equal(resultado.estado, 'pendiente');
        assert.match(resultado.motivo, motivo);
        const solicitud = await negocio.verificar('pendiente');
        assert.equal(solicitud.ultimo_intento, null);
    });
}

for (const [nombre, respuesta, estado, intento, http] of [
    ['timeout', timeout, 'incierta', 'incierto', null],
    ['conflicto', errorHttp(409), 'incierta', 'incierto', 409],
    ['error del servidor', errorHttp(503), 'incierta', 'incierto', 503],
    ['rechazo confirmado', errorHttp(422), 'rechazada', 'rechazado', 422]
]) {
    casoFiscal(nombre + ' conserva la venta y registra el resultado del intento', {}, async (t, negocio) => {
        const { procesar } = negocio.simular([cuentaOk, [emitir, respuesta]]);
        const resultado = await procesar();
        assert.equal(resultado.estado, estado);
        const solicitud = await negocio.verificar(estado, [[intento, http]]);
        assert.ok(solicitud.ultimo_error);
        if (estado === 'rechazada') assert.equal(solicitud.ultimo_error, 'Rechazo de prueba');
    });
}

casoFiscal('mock autorizado guarda la simulación sin confirmar la identidad en el movimiento', { mock: true },
    async (t, negocio) => {
        const { procesar } = negocio.simular([cuentaMock, ...emisionOk.slice(1)]);
        assert.equal((await procesar()).estado, 'simulada');
        assert.equal((await procesar()).estado, 'simulada');
        const solicitud = await negocio.verificar('simulada', [['confirmado', 201]]);
        assert.equal(solicitud.estado_proveedor, 'EMITIDA_MOCK');
        assert.equal(solicitud.cuf, 'CUF-PRUEBA');
        assert.equal(solicitud.numero_fiscal, '701');
    });

for (const mock of [false, true]) {
    for (const monto_total of ['10.01', '9.99', '15.00', '10.001']) {
        casoFiscal((mock ? 'mock' : 'emisión') + ' con importe distinto ' + monto_total, { mock }, async (t, negocio) => {
            const { procesar } = negocio.simular([
                mock ? cuentaMock : cuentaOk, [emitir, exito({ cuf: documento.cuf })],
                [consulta, exito({ ...documento, monto_total })]
            ]);
            assert.equal((await procesar()).estado, 'incierta');
            await negocio.verificar('incierta', [['incierto', 200]]);
        });
    }
}

for (const [nombre, cambio] of [
    ['sin número', { numero_factura: undefined }],
    ['con número cero', { numero_factura: '0' }],
    ['sin fecha', { fecha_emision: undefined }],
    ['con fecha inválida', { fecha_emision: 'no-es-fecha' }],
    ['sin sucursal', { sucursal: undefined }],
    ['sin punto de venta', { punto_venta: undefined }],
    ['sin NIT del emisor', { nit_emisor: undefined }],
    ['con NIT diferente', { nit_emisor: 'NIT-AJENO' }],
    ['con sucursal diferente', { sucursal: 1 }],
    ['con punto de venta diferente', { punto_venta: 3 }],
    ['sin importe', { monto_total: undefined }],
    ['sin estado emitido', { estado: 'PENDIENTE' }]
]) {
    casoFiscal('respuesta ' + nombre + ' conserva el CUF para conciliar', {}, async (t, negocio) => {
        const { procesar } = negocio.simular([
            cuentaOk, [emitir, exito({ cuf: documento.cuf })], [consulta, exito({ ...documento, ...cambio })]
        ]);
        assert.equal((await procesar()).estado, 'incierta');
        const solicitud = await negocio.verificar('incierta', [['incierto', 200]]);
        assert.equal(solicitud.cuf, documento.cuf);
    });
}

for (const mock of [false, true]) {
    casoFiscal((mock ? 'mock' : 'emisión') + ' sin CUF no consulta un identificador ausente', { mock },
        async (t, negocio) => {
            const { procesar } = negocio.simular([
                mock ? cuentaMock : cuentaOk, [emitir, exito({ ...documento, cuf: undefined })]
            ]);
            assert.equal((await procesar()).estado, 'incierta');
            await negocio.verificar('incierta', [['incierto', 200]]);
        });
}

casoFiscal('si la consulta devuelve otro CUF, se conserva el CUF original sin confirmar', {}, async (t, negocio) => {
    const { procesar } = negocio.simular([
        cuentaOk, [emitir, exito({ cuf: documento.cuf })], [consulta, exito({ ...documento, cuf: 'CUF-OTRO' })]
    ]);
    assert.equal((await procesar()).estado, 'incierta');
    const solicitud = await negocio.verificar('incierta', [['incierto', 200]]);
    assert.equal(solicitud.cuf, documento.cuf);
});

casoFiscal('un mock incompleto permite recuperar el documento por CUF', { mock: true }, async (t, negocio) => {
    const { procesar } = negocio.simular([
        cuentaMock, [emitir, exito({ cuf: documento.cuf })], [consulta, exito({ ...documento, numero_factura: null })],
        cuentaMock, [consulta, exito(documento)]
    ]);
    assert.equal((await procesar()).estado, 'incierta');
    const solicitud = await negocio.verificar('incierta', [['incierto', 200]]);
    assert.equal(solicitud.cuf, documento.cuf);
    assert.equal((await procesar()).estado, 'simulada');
    await negocio.verificar('simulada', [['incierto', 200], ['confirmado', 200]]);
});

casoFiscal('sin confirmación de rechazo un cuerpo HTTP ilegible mantiene la solicitud incierta', {}, async (t, negocio) => {
    const { procesar } = negocio.simular([
        cuentaOk, [emitir, { status: 200, ok: true, json: async () => { throw new SyntaxError(); } }]
    ]);
    assert.equal((await procesar()).estado, 'incierta');
    await negocio.verificar('incierta', [['incierto', 200]]);
});

casoFiscal('mismo movimiento en dos negocios usa claves, ámbitos y bases independientes', { dosNegocios: true },
    async (t, a, b) => {
        assert.equal(a.movimientoId, b.movimientoId);
        assert.notEqual(a.clave, b.clave);
        const primera = a.simular(emisionOk);
        const segunda = b.simular([
            [cuenta, exito({ nit_empresa: 'NIT-PRUEBA-B' })], [emitir, timeout],
            [cuenta, exito({ nit_empresa: 'NIT-PRUEBA-B' })],
            [historial, exito([{ idempotencia: b.clave, cuf: documento.cuf }])],
            [consulta, exito({ ...documento, nit_emisor: undefined, sucursal: undefined, punto_venta: undefined,
                emisor: { nit: 'NIT-PRUEBA-B', sucursal: 0, punto_venta: 2 } })]
        ]);
        const resultados = await Promise.all([primera.procesar(), segunda.procesar()]);
        assert.deepEqual(resultados.map((r) => r.estado), ['emitida', 'incierta']);
        await a.verificar('emitida', [['confirmado', 201]]);
        await b.verificar('incierta', [['incierto', null]]);
        assert.equal((await segunda.procesar()).estado, 'emitida');
        await b.verificar('emitida', [['incierto', null], ['confirmado', 200]]);
        await a.verificar('emitida', [['confirmado', 201]]);
    });

for (const [campo, valor] of [
    ['nit_emisor', 'NIT-AJENO'], ['monto_total', '10.01'], ['sucursal', 1], ['punto_venta', 4]
]) {
    casoFiscal('el detalle no debe ocultar una contradicción en ' + campo + ' del POST', {}, async (t, negocio) => {
        const { procesar } = negocio.simular([
            cuentaOk, [emitir, exito({ cuf: documento.cuf, [campo]: valor }, 201)], [consulta, exito(documento)]
        ]);
        assert.equal((await procesar()).estado, 'incierta');
        const solicitud = await negocio.verificar('incierta', [['incierto', 201]]);
        assert.equal(solicitud.cuf, documento.cuf);
    });
}
