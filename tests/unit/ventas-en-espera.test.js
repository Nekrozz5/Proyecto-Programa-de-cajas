const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const modulo = import('../../app/caja/_lib/ventas-en-espera.js');

const identidad = {
    tenantId: randomUUID(), deviceId: 1, cajaFisicaId: 2, usuarioId: 3, cajaId: 4,
    vecesReabierta: 0, turnoAbierto: true, verificado: true
};
const inicio = Date.UTC(2026, 11, 17, 12);
const id = randomUUID();
const a = randomUUID();
const b = randomUUID();
const linea = {
    productoId: 9, cantidad: 2, cantidadTexto: '2', precioBase: '25.00', precio: 26,
    modificadores: [{ id: 7, precio_adicional: 1.5 }, { id: 2, precio_adicional: -0.5 }]
};
const pedido = { carrito: [linea], descuentoVenta: '2,50' };
const alta = { tipo: 'guardar', id, revision: 0, pestanaId: a, ...pedido };

async function escenario() {
    const reglas = await modulo;
    const { resolverCambio } = reglas;
    const original = resolverCambio(undefined, identidad, alta, inicio, 0);
    function cambiar(fila, tipo, datos = {}, ahora = inicio) {
        return resolverCambio(fila, identidad, { tipo, id, revision: fila.revision, pestanaId: a, ...datos }, ahora);
    }
    const reclamado = cambiar(original, 'reclamar');
    const reanudado = cambiar(reclamado, 'reanudar');
    return { ...reglas, original, reclamado, reanudado, cambiar };
}

test('solo persiste las referencias del pedido y el descuento propuesto en Bs', async () => {
    const { resolverCambio, original } = await escenario();
    const extras = {
        pin: 'omitido', token: 'omitido', privateKey: {}, claveVenta: randomUUID(),
        nit: 'omitido', cliente: {}, pagos: [], motivo: 'omitido', metodoPago: 'QR'
    };
    const carrito = [{
        ...linea, ...extras, modificadores: linea.modificadores.map(opcion => ({ ...opcion, ...extras }))
    }];
    const fila = resolverCambio(undefined, { ...identidad, ...extras }, { ...alta, ...extras, carrito }, inicio, 0);
    assert.deepEqual(fila, original);
    assert.deepEqual(fila.contenido, {
        lineas: [{
            productoId: 9, cantidad: 2, precioBase: 25,
            modificadores: [{ id: 2, precio_adicional: -0.5 }, { id: 7, precio_adicional: 1.5 }]
        }],
        descuentoPropuesto: 2.5
    });
    assert.equal(fila.id, id);
    assert.equal(fila.version, 1);
    assert.equal(fila.revision, 1);
    assert.equal(fila.estado, 'en_espera');
});

test('cada componente de la identidad aísla lista, lectura y escrituras, incluso al reabrir el turno', async () => {
    const { original, reanudado, consultarBorrador, seleccionarBorradores, resolverCambio } = await escenario();
    for (const campo of Object.keys(original.ambito)) {
        const ajena = { ...identidad, [campo]: campo === 'tenantId' ? randomUUID() : 99 };
        assert.deepEqual(seleccionarBorradores([original], ajena), []);
        assert.equal(consultarBorrador(original, ajena, id), null);
        for (const [fila, tipo] of [[original, 'reclamar'], [original, 'descartar'], [reanudado, 'actualizar']]) {
            const cambio = { ...alta, tipo, revision: fila.revision, confirmado: true };
            assert.throws(() => resolverCambio(fila, ajena, cambio, inicio), /no disponible/);
        }
        assert.throws(() => resolverCambio(original, ajena, alta, inicio, 0), /no disponible/);
    }
    assert.equal(consultarBorrador(original, identidad, randomUUID()), null);
});

test('sin verificación, con turno cerrado o identidad incompleta se impide el acceso', async () => {
    const { original, seleccionarBorradores, consultarBorrador, resolverCambio } = await escenario();
    const incompletas = Object.keys(identidad).map(campo => ({ ...identidad, [campo]: undefined }));
    for (const origen of [...incompletas, null, { ...identidad, turnoAbierto: false },
        { ...identidad, verificado: false }, { ...identidad, deviceId: 0 }, { ...identidad, usuarioId: '3' }]) {
        assert.throws(() => seleccionarBorradores([original], origen));
        assert.throws(() => consultarBorrador(original, origen, id));
        assert.throws(() => resolverCambio(undefined, origen, alta, inicio, 0));
    }
});

test('un registro incompleto, corrupto o de otra versión queda intacto y aislado del resto', async () => {
    const { original, reclamado, seleccionarBorradores, consultarBorrador, resolverCambio } = await escenario();
    const defectuosas = [
        null, {}, { ...original, version: 2 }, { ...original, estado: 'en_cobro' },
        { ...original, ambito: { ...original.ambito, deviceId: undefined } },
        { ...original, revision: 0 }, { ...original, creadoEn: inicio + 1 },
        { ...original, contenido: null }, { ...original, contenido: { lineas: [null] } },
        { ...original, contenido: { ...original.contenido, descuentoPropuesto: NaN } },
        { ...original, pin: 'dato inesperado' }, { ...reclamado, control: null },
        { ...reclamado, control: { ...reclamado.control, venceEn: inicio } }
    ];
    const copia = structuredClone(defectuosas);
    const valida = { ...original, id: randomUUID() };
    assert.deepEqual(seleccionarBorradores([...defectuosas, valida], identidad), [valida]);
    for (const fila of defectuosas) {
        assert.equal(consultarBorrador(fila, identidad, id), null);
        assert.throws(() => resolverCambio(fila, identidad, alta, inicio, 0), /no disponible/);
    }
    assert.deepEqual(defectuosas, copia);
});

test('rechaza carritos incompletos, edición pendiente, opciones repetidas e importes fuera de escala', async () => {
    const { resolverCambio } = await escenario();
    const guardar = cambios => resolverCambio(undefined, identidad, { ...alta, ...cambios }, inicio, 0);
    for (const cambio of [
        { productoId: 0 }, { cantidadTexto: '' }, { cantidadTexto: '3' }, { cantidad: 0 },
        { cantidad: 0.00001, cantidadTexto: '0.00001' }, { precioBase: '25.001' }, { precio: 27 },
        { modificadores: null }, { modificadores: [null] }, { modificadores: [{ id: 1 }] },
        { modificadores: [{ id: 1, precio_adicional: 0.5 }, { id: 1, precio_adicional: 0.5 }] }
    ]) assert.throws(() => guardar({ carrito: [{ ...linea, ...cambio }] }));
    for (const carrito of [[], Array(1), [linea, { ...linea, modificadores: [...linea.modificadores].reverse() }]]) {
        assert.throws(() => guardar({ carrito }));
    }
    for (const descuentoVenta of [undefined, -1, '0.001', 52, Infinity]) {
        assert.throws(() => guardar({ descuentoVenta }));
    }
    const fraccion = { ...linea, cantidad: 0.0002, cantidadTexto: '0.0002' };
    assert.equal(guardar({ carrito: [fraccion], descuentoVenta: '' }).contenido.lineas[0].cantidad, 0.0002);
});

test('alta sin respuesta conserva ID, fecha y revisión aun con cupo lleno y rechaza otra composición', async () => {
    const { resolverCambio, original, reclamado, MAX_BORRADORES } = await escenario();
    assert.equal(resolverCambio(original, identidad, alta, inicio + 1, MAX_BORRADORES), original);
    assert.throws(() => resolverCambio(original, identidad, { ...alta, descuentoVenta: 0 }, inicio, 0));
    assert.throws(() => resolverCambio(reclamado, identidad, alta, inicio, 0));
    assert.throws(() => resolverCambio(undefined, identidad, alta, inicio, MAX_BORRADORES), /límite/);
});

test('doble reclamación, liberación, renovación y rechazo de escrituras de otra pestaña', async () => {
    const { reclamado, reanudado, cambiar, CONTROL_MS } = await escenario();
    assert.throws(() => cambiar(reclamado, 'reclamar', { pestanaId: b, revision: 1 }), /revisión/);
    assert.throws(() => cambiar(reclamado, 'reclamar', { pestanaId: b }), /en uso/);
    assert.throws(() => cambiar(reclamado, 'reanudar', { pestanaId: b }), /control/);
    for (const tipo of ['actualizar', 'devolver', 'renovar', 'descartar']) {
        assert.throws(() => cambiar(reanudado, tipo, { ...pedido, pestanaId: b, confirmado: true }), /control/);
    }
    const renovado = cambiar(reclamado, 'renovar', {}, inicio + 20000);
    assert.equal(renovado.control.venceEn, inicio + 20000 + CONTROL_MS);
    const liberado = cambiar(renovado, 'liberar', {}, inicio + 20001);
    assert.equal(liberado.control, null);
    assert.equal(liberado.estado, 'en_espera');
    assert.equal(liberado.revision, 4);
});

test('tras un corte vence el control, el pedido conserva su antigüedad y exige reclamar otra vez', async () => {
    const { reclamado, reanudado, cambiar, CONTROL_MS, seleccionarBorradores } = await escenario();
    const vence = inicio + CONTROL_MS;
    for (const fila of [reclamado, reanudado]) {
        assert.throws(() => cambiar(fila, 'renovar', {}, vence), /control/);
        assert.throws(() => cambiar(fila, 'descartar', { confirmado: true }, vence), /control/);
        assert.throws(() => cambiar(fila, 'reclamar', { pestanaId: b }, vence - 1), /en uso/);
        const recuperado = cambiar(fila, 'reclamar', { pestanaId: b }, vence);
        assert.equal(recuperado.control.pestanaId, b);
        assert.equal(recuperado.revision, fila.revision + 1);
        assert.equal(recuperado.creadoEn, inicio);
        assert.deepEqual(recuperado.contenido, fila.contenido);
        assert.throws(() => cambiar(recuperado, 'reanudar', { revision: fila.revision }, vence), /revisión/);
        assert.deepEqual(seleccionarBorradores([recuperado], identidad), [recuperado]);
    }
});

test('la última edición confirmada sobrevive al abandono y cuenta para el cupo incluso vencido el control', async () => {
    const { reanudado, cambiar, seleccionarBorradores } = await escenario();
    const carrito = [{ ...linea, cantidad: 3, cantidadTexto: '3' }];
    const editado = cambiar(reanudado, 'actualizar', { carrito, descuentoVenta: 2 }, inicio + 500);
    const despues = inicio + 31 * 60000;
    assert.deepEqual(seleccionarBorradores([editado], identidad), [editado]);
    const recuperado = cambiar(editado, 'reclamar', { pestanaId: b }, despues);
    assert.equal(recuperado.contenido.lineas[0].cantidad, 3);
    assert.equal(recuperado.contenido.descuentoPropuesto, 2);
    assert.equal(recuperado.editadoEn, inicio + 500);
    assert.equal(recuperado.creadoEn, inicio);
    assert.throws(() => cambiar(recuperado, 'actualizar', { ...pedido, revision: editado.revision }, despues), /revisión/);
});

test('una escritura fallida deja recuperable la última revisión y devolver conserva el mismo ID', async () => {
    const { cambiar, reanudado, consultarBorrador } = await escenario();
    const antes = structuredClone(reanudado);
    const edicion = { ...pedido, descuentoVenta: 1 };
    let persistido = reanudado;
    function guardar(escribir) {
        const candidato = cambiar(persistido, 'actualizar', edicion, inicio + 100);
        escribir(candidato);
    }
    assert.throws(() => guardar(() => { throw new Error('Sin cuota'); }), /cuota/);
    assert.deepEqual(consultarBorrador(persistido, identidad, id), antes);
    guardar(fila => { persistido = fila; });
    const devuelto = cambiar(persistido, 'devolver', edicion, inicio + 200);
    assert.equal(devuelto.id, id);
    assert.equal(devuelto.revision, 5);
    assert.equal(devuelto.contenido.descuentoPropuesto, 1);
    assert.equal(devuelto.creadoEn, inicio);
    assert.equal(devuelto.estado, 'en_espera');
    assert.equal(devuelto.control, null);
});

test('doble descarte confirmado retira el contenido una vez e impide recrear el borrador', async () => {
    const { original, reclamado, reanudado, cambiar, seleccionarBorradores, consultarBorrador, resolverCambio } = await escenario();
    for (const fila of [original, reclamado, reanudado]) {
        assert.throws(() => cambiar(fila, 'descartar'), /Confirma/);
        const datos = { confirmado: true, revision: fila.revision };
        const baja = cambiar(fila, 'descartar', datos);
        assert.equal(baja.contenido, null);
        assert.equal(baja.control, null);
        assert.equal(cambiar(baja, 'descartar', datos), baja);
        assert.equal(consultarBorrador(baja, identidad, id), baja);
        assert.deepEqual(seleccionarBorradores([baja], identidad), []);
        assert.throws(() => cambiar(baja, 'reclamar'));
        assert.throws(() => resolverCambio(baja, identidad, alta, inicio, 0));
    }
});

test('una transición fuera de orden o un reloj atrasado no modifican el pedido', async () => {
    const { original, reclamado, reanudado, cambiar } = await escenario();
    for (const tipo of ['reanudar', 'renovar', 'liberar', 'actualizar', 'devolver', 'cobrar']) {
        assert.throws(() => cambiar(original, tipo, pedido));
    }
    assert.throws(() => cambiar(reclamado, 'actualizar', pedido));
    assert.throws(() => cambiar(reanudado, 'liberar'));
    assert.throws(() => cambiar(reanudado, 'actualizar', pedido, inicio - 1), /reloj/);
});

async function intentar(via = 'linea') {
    const caso = await escenario();
    const claveVenta = randomUUID();
    const payload = {
        claveVenta, cajaId: 4, items: [{ productoId: 9, cantidad: 2, modificadores: [7, 2] }],
        descuento: 2.5, montoEfectivo: 49.5, motivoDescuento: 'Promoción sintética',
        ...(via === 'cola' ? { usuarioId: 3, origen_offline: true } : {})
    };
    const inicioCobro = { ...pedido, claveVenta, via, huella: await caso.huellaVenta(payload) };
    const fila = caso.cambiar(caso.reanudado, 'iniciar_cobro', inicioCobro);
    const ticket = {
        claveVenta, tenantId: identidad.tenantId, usuarioId: 3, cajaId: 4,
        payload, timestamp: new Date(inicio).toISOString(), estado: 'pendiente'
    };
    return { ...caso, inicioCobro, fila, claveVenta, ticket };
}

test('el intento es exclusivo antes del envío y no caduca ni admite una segunda clave', async () => {
    const { cambiar, original, reanudado, inicioCobro, fila, CONTROL_MS, seleccionarBorradores } = await intentar();
    assert.throws(() => cambiar(original, 'iniciar_cobro', inicioCobro));
    assert.throws(() => cambiar(reanudado, 'iniciar_cobro', { ...inicioCobro, pestanaId: b }));
    assert.throws(() => cambiar(reanudado, 'iniciar_cobro', inicioCobro, inicio + CONTROL_MS));
    for (const cambio of [{ claveVenta: id }, { claveVenta: null }, { via: 'otra' }, { huella: '' }]) {
        assert.throws(() => cambiar(reanudado, 'iniciar_cobro', { ...inicioCobro, ...cambio }));
    }
    assert.deepEqual(fila.intento, { claveVenta: inicioCobro.claveVenta, via: 'linea', huella: inicioCobro.huella });
    assert.equal(fila.control, null);
    assert.equal(fila.estado, 'en_revision');
    assert.deepEqual(fila.contenido, reanudado.contenido);
    assert.deepEqual(seleccionarBorradores([fila], identidad), []);
    for (const tipo of ['reclamar', 'renovar', 'descartar', 'devolver', 'actualizar', 'iniciar_cobro']) {
        assert.throws(() => cambiar(fila, tipo, {
            ...inicioCobro, claveVenta: randomUUID(), confirmado: true, pestanaId: b
        }, inicio + 2 * CONTROL_MS));
    }
    assert.throws(() => cambiar(fila, 'iniciar_cobro', { ...inicioCobro, revision: reanudado.revision }));
});

test('respuesta incompleta o contradictoria conserva la revisión, la confirmación se aplica una sola vez', async () => {
    const { evidenciaRespuesta, cambiar, fila, claveVenta, consultarBorrador, seleccionarBorradores } = await intentar();
    const venta = { claveVenta, movimientoId: '18' };
    for (const respuesta of [
        undefined, { ok: false, data: { venta } }, { ok: true },
        { ok: true, data: { venta: { ...venta, claveVenta: randomUUID() } } },
        { ok: true, data: { venta: { ...venta, movimientoId: 0 } } }
    ]) assert.equal(evidenciaRespuesta(claveVenta, respuesta), null);
    assert.throws(() => cambiar(fila, 'resolver', { ...venta, claveVenta: randomUUID() }));
    assert.throws(() => cambiar(fila, 'resolver', { claveVenta, movimientoId: null }));
    const evidencia = evidenciaRespuesta(claveVenta, { ok: true, data: { venta } });
    const fin = cambiar(fila, 'resolver', evidencia);
    assert.equal(fin.estado, 'confirmado');
    assert.equal(fin.movimientoId, '18');
    assert.equal(fin.contenido, null);
    assert.equal(consultarBorrador(fin, identidad, id), fin);
    assert.deepEqual(seleccionarBorradores([fin], identidad), []);
    assert.equal(cambiar(fin, 'resolver', { ...evidencia, revision: fila.revision }), fin);
    assert.throws(() => cambiar(fin, 'reclamar'));
});

test('tras perder la respuesta solo el movimiento de venta del origen y clave exactos concilia el intento', async () => {
    const { buscarEvidencia, fila, claveVenta, ticket } = await intentar();
    const venta = {
        clave_venta: claveVenta, id: '22', usuario_id: '3', caja_id: '4',
        tipo: 'ingreso', categoria_contable: 'venta', estado: 'completado', origen_offline: false
    };
    assert.equal(await buscarEvidencia(fila, [], [ticket]), null);
    for (const cambios of [
        { clave_venta: randomUUID() }, { usuario_id: 8 }, { caja_id: 5 }, { id: '0' },
        { categoria_contable: 'otro' }, { tipo: 'egreso' }, { estado: 'incierto' }, { origen_offline: true }
    ]) assert.equal(await buscarEvidencia(fila, [{ ...venta, ...cambios }], []), null);
    for (const estado of ['completado', 'anulado']) {
        assert.deepEqual(await buscarEvidencia(fila, [{ ...venta, estado }], []), { claveVenta, movimientoId: '22' });
    }
});

test('un corte tras encolar conserva el ticket exacto incluso con error o ya sincronizado', async () => {
    const { buscarEvidencia, fila, ticket, cambiar, claveVenta, consultarBorrador } = await intentar('cola');
    for (const estado of ['pendiente', 'con_error', 'sincronizada']) {
        const local = { ...ticket, estado, ...(estado === 'sincronizada' ? { movimientoId: '87' } : {}) };
        const copia = structuredClone(local);
        const evidencia = await buscarEvidencia(fila, [], [local]);
        assert.deepEqual(evidencia, { claveVenta, movimientoId: local.movimientoId ?? null });
        const fin = cambiar(fila, 'resolver', evidencia);
        assert.equal(fin.estado, estado === 'sincronizada' ? 'confirmado' : 'transferido');
        assert.equal(consultarBorrador(fin, identidad, id), fin);
        assert.equal(fin.contenido, null);
        assert.deepEqual(local, copia);
        assert.throws(() => cambiar(fin, 'descartar', { confirmado: true }));
    }
    assert.equal(await buscarEvidencia(fila, [], []), null);
    for (const cambio of [
        { estado: 'sincronizada' }, { estado: 'desconocido' }, { tenantId: randomUUID() },
        { usuarioId: 2 }, { cajaId: 2 }, { timestamp: null }, { claveVenta: randomUUID() },
        { payload: { ...ticket.payload, montoEfectivo: 50 } }, { payload: { ...ticket.payload, usuarioId: 2 } },
        { payload: { ...ticket.payload, claveVenta: randomUUID() } }
    ]) assert.equal(await buscarEvidencia(fila, [], [{ ...ticket, ...cambio }]), null);
});

test('cierre separa pedidos de la apertura, cobros inciertos del turno y ámbitos ajenos', async () => {
    const { comprobarCierre, cambiar, original, reanudado, fila, claveVenta, consultarBorrador } = await intentar();
    const reapertura = { ...identidad, vecesReabierta: 1 };
    for (const pendiente of [original, reanudado]) {
        assert.throws(() => comprobarCierre([pendiente], identidad), /pedidos en espera/);
        comprobarCierre([pendiente], reapertura);
    }
    assert.throws(() => comprobarCierre([fila], identidad), /cobro en revisión/);
    assert.throws(() => comprobarCierre([fila], reapertura), /cobro en revisión/);
    assert.throws(() => comprobarCierre([{ ...fila, intento: null }], identidad), /sin verificar/);
    comprobarCierre([fila], { ...identidad, tenantId: randomUUID() });
    comprobarCierre([fila], { ...identidad, cajaId: 123 });
    comprobarCierre([cambiar(fila, 'resolver', { claveVenta, movimientoId: 42 })], identidad);
    comprobarCierre([cambiar(original, 'descartar', { confirmado: true })], identidad);
    for (const origen of [reapertura, { ...identidad, usuarioId: 99 }, { ...identidad, deviceId: 2 }]) {
        assert.equal(consultarBorrador(fila, origen, id), null);
    }
});
