const test = require('node:test');
const assert = require('node:assert/strict');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, enTransaccion, runQuery } = require('../../server/repositories/db');
const { recalcularAnomalias } = require('../../server/repositories/anomalias.repo');
const { contarAvisos, detalleAviso, listarAvisos, resolverAvisoAnomalia } = require('../../server/repositories/avisos.repo');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB' };
const desde = '2025-06-02T10:00:00.000Z';
const antes = '2025-06-02T09:59:59.999Z';
const durante = '2025-06-02T10:05:00.000Z';
const hasta = '2025-06-02T11:00:00.000Z';
const reglas = { anulacionesMinimas: 3, descuentoMinimoPuntosBase: 2000, ventasMinimasDescuento: 4 };

async function preparar(pool, slug) {
    const contexto = contextoOperativo(pool, slug);
    await ejecutarMigracionesEnPool(pool);
    await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol, activo)
        VALUES ($1, 'Cajero', 'cajero', 'sintetico', 'user', 1),
               ($1, 'Admin', 'admin', 'sintetico', 'admin', 1),
               ($1, 'Propietario', 'propietario', 'sintetico', 'propietario', 1),
               ($1, 'Técnico', 'tecnico', 'sintetico', 'developer', 1),
               ($1, 'Inactivo', 'inactivo', 'sintetico', 'admin', 0)`, [contexto.tenantId]);
    await pool.query('INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, NULL, 0)');
    const identidad = (id, rol) => ({ id, rol, tenantId: contexto.tenantId });
    const admin = identidad('2', 'admin');
    const propietario = identidad('3', 'propietario');
    const visor = usuario => `${usuario.tenantId}:${usuario.id}`;
    return {
        admin, propietario, tecnico: identidad('4', 'developer'), cajero: identidad('1', 'user'),
        inactivo: identidad('5', 'admin'), visor,
        ejecutar: fn => ejecutarConContextoTenant(contexto, fn),
        recalcular: (usuario = admin, datos = { vista: visor(usuario), desde }) =>
            ejecutarConContextoTenant(contexto, () => recalcularAnomalias(usuario, datos, reglas))
    };
}

async function venta(pool, { fecha = durante, bruto = '10.00', descuento = '0.00', vendedor = 1,
    anuladaHistorica = null, categoria = 'venta' } = {}) {
    const { rows: [fila] } = await pool.query(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, subtotal_bruto,
            descuento_total, monto, metodo_pago, fecha_hora, estado, fecha_anulacion, anulado_por, motivo_anulacion)
        VALUES (1, $1, 'ingreso', $6, $2, $3, $2::numeric - $3::numeric, 'efectivo', $4,
            CASE WHEN $5::timestamptz IS NULL THEN 'completado' ELSE 'anulado' END, $5,
            CASE WHEN $5::timestamptz IS NOT NULL THEN 3 END, CASE WHEN $5::timestamptz IS NOT NULL THEN 'Histórica' END)
        RETURNING id`, [vendedor, bruto, descuento, fecha, anuladaHistorica, categoria]);
    return fila.id;
}

async function anular(pool, id, fecha = durante) {
    await pool.query(`
        UPDATE movimientos SET estado = 'anulado', fecha_anulacion = $2,
            anulado_por = 3, motivo_anulacion = 'Anulación sintética'
        WHERE id = $1`, [id, fecha]);
}

async function aprobacionConsumida(pool, tenantId, movimientoId) {
    await pool.query(`
        INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
        VALUES ($1, 'Terminal de prueba', 'sintetica', 'activo', 2)`, [tenantId]);
    await pool.query(`
        INSERT INTO autorizaciones_descuento (
            id, tenant_id, operador_id, aprobador_id, version_pin, caja_id, reapertura, dispositivo_id,
            clave_venta, huella_solicitud, huella_catalogo, bruto_centavos, descuento_centavos, motivo,
            emitida_en, expira_en, consumida_en, movimiento_id
        )
        VALUES ('17200f95-8cf6-470a-83f8-ccf9077fabaa', $1, 1, 3, '21ebd590-aeb1-433a-9154-7479eb278043', 1, 0, 1,
            '0132d790-b91b-4f07-a600-ed64d57f3e96', 'sintetica1', 'sintetica2', 1000, 200, 'Aprobación sintética',
            $2::timestamptz - interval '10 seconds', $2::timestamptz + interval '10 seconds', $2, $3)`,
    [tenantId, durante, movimientoId]);
}

async function estadoAvisos(pool) {
    const { rows: [estado] } = await pool.query(`
        SELECT (SELECT count(*)::int FROM avisos) AS avisos,
               (SELECT count(*)::int FROM avisos WHERE resuelto_en IS NOT NULL) AS resueltos,
               (SELECT count(*)::int FROM avisos_lecturas) AS lecturas,
               (SELECT count(*)::int FROM eventos_auditoria WHERE evento = 'anomalia_detectada') AS evidencias,
               (SELECT count(*)::int FROM eventos_auditoria WHERE evento = 'anomalia_resuelta') AS revisiones`);
    return estado;
}

test('dos, tres y cuatro anulaciones, descuento exacto, reintentos y negocios aislados', opciones, () =>
    conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        const A = await preparar(a, 'anomalias-a');
        const B = await preparar(b, 'anomalias-b');
        const debajo = await venta(a, { fecha: desde, descuento: '1.99' });
        await anular(a, debajo, desde);
        const historica = await venta(a, { fecha: antes, anuladaHistorica: durante });
        const igual = await venta(a, { descuento: '2.00' });
        await aprobacionConsumida(a, A.admin.tenantId, igual);
        const encima = await venta(a, { descuento: '2.01', vendedor: 2 });
        await venta(a, { bruto: '0.00' });
        await venta(a, { categoria: 'aporte_cambio', descuento: '5.00', anuladaHistorica: durante });
        const borde = await venta(a, { fecha: hasta, descuento: '5.00' });
        await anular(a, borde, hasta);

        const dos = await A.recalcular();
        assert.equal(dos.indicadores.anulacion.valorObservado, 2);
        assert.deepEqual(dos.indicadores.anulacion.base, { muestra: 5, ventasPeriodo: 4, anuladasFueraDeCohorte: 1 });
        assert.deepEqual(dos.indicadores.descuento, {
            periodo: { desde, hasta }, valorObservado: 2,
            umbral: { casosMinimos: 1, descuentoMinimoPuntosBase: 2000, muestraMinima: 4 },
            base: { muestra: 3, ventasPeriodo: 4, ventasNoEvaluables: 1 }, cumple: false
        });
        assert.deepEqual(dos.avisos, []);

        const tercero = await venta(a, { fecha: antes, anuladaHistorica: durante });
        await venta(a);
        const [primera, segunda] = await Promise.all([A.recalcular(), A.recalcular(A.propietario)]);
        for (const resultado of [primera, segunda]) {
            assert.equal(resultado.indicadores.anulacion.valorObservado, 3);
            assert.deepEqual(resultado.indicadores.anulacion.base, { muestra: 7, ventasPeriodo: 5, anuladasFueraDeCohorte: 2 });
            assert.equal(resultado.indicadores.descuento.base.muestra, 4);
            assert.deepEqual(resultado.avisos.map(aviso => aviso.origen), ['anulacion', 'descuento']);
        }
        for (const [i, aviso] of primera.avisos.entries()) {
            assert.equal(aviso.id, segunda.avisos[i].id);
            assert.notEqual(aviso.creado, segunda.avisos[i].creado);
        }
        assert.deepEqual(await estadoAvisos(a), { avisos: 2, resueltos: 0, lecturas: 0, evidencias: 2, revisiones: 0 });

        await venta(a, { fecha: antes, anuladaHistorica: durante });
        const cuatro = await A.recalcular();
        assert.equal(cuatro.indicadores.anulacion.valorObservado, 4);
        assert.equal(cuatro.indicadores.anulacion.base.muestra, 8);
        assert.ok(cuatro.avisos.every(aviso => !aviso.creado));

        const [anulacion, descuento] = primera.avisos;
        const leer = (id, usuario = A.admin) => A.ejecutar(() => detalleAviso(usuario, { vista: A.visor(usuario), id }));
        const avisoAnulacion = (await leer(anulacion.id)).aviso;
        assert.equal(avisoAnulacion.titulo, 'Frecuencia de anulaciones');
        assert.deepEqual(avisoAnulacion.objeto, { tipo: 'venta', id: debajo });
        const cancelacion = avisoAnulacion.anomalia;
        assert.equal(cancelacion.valorObservado, 3);
        assert.equal(cancelacion.base.muestra, 7);
        assert.equal(cancelacion.casosOmitidos, 0);
        assert.deepEqual(cancelacion.casos.map(caso => caso.movimientoId), [debajo, historica, tercero]);
        assert.deepEqual(cancelacion.casos.map(caso => [caso.vendedorId, caso.ejecutorId, caso.aprobadorId, caso.origenHistorial]), [
            ['1', '3', null, 'eventos_auditoria'], ['1', '3', null, 'movimientos'], ['1', '3', null, 'movimientos']
        ]);
        const detallesDescuento = (await leer(descuento.id, A.tecnico)).aviso.anomalia;
        assert.deepEqual(detallesDescuento.casos.map(caso => [
            caso.movimientoId, caso.brutoCentavos, caso.descuentoCentavos, caso.vendedorId, caso.ejecutorId, caso.aprobadorId
        ]), [[igual, '1000', '200', '1', '1', '3'], [encima, '1000', '201', '2', '2', null]]);

        for (const usuario of [A.cajero, { ...A.cajero, rol: 'admin' }, A.inactivo, B.admin]) {
            await assert.rejects(A.recalcular(usuario), { status: 403 });
            await assert.rejects(leer(anulacion.id, usuario), { status: 403 });
        }
        await assert.rejects(A.recalcular(A.tecnico), { status: 403 });
        await assert.rejects(A.recalcular(A.admin, { vista: B.visor(B.admin), desde }), { status: 409 });
        await assert.rejects(A.recalcular(A.admin, { vista: A.visor(A.admin), desde, reglas }), { status: 400 });
        assert.deepEqual(await estadoAvisos(a), { avisos: 2, resueltos: 0, lecturas: 0, evidencias: 2, revisiones: 0 });

        const vacio = await B.recalcular();
        assert.equal(vacio.indicadores.anulacion.base.muestra, 0);
        assert.equal(vacio.indicadores.descuento.base.muestra, 0);
        assert.deepEqual(vacio.avisos, []);
        assert.equal(await venta(b, { anuladaHistorica: durante }), debajo);
        await venta(b, { anuladaHistorica: durante });
        assert.deepEqual((await B.recalcular()).avisos, []);
        await assert.rejects(B.ejecutar(() => detalleAviso(B.admin, { vista: B.visor(B.admin), id: anulacion.id })), { status: 404 });
        await venta(b, { anuladaHistorica: durante });
        const otro = (await B.recalcular()).avisos[0];
        assert.equal(otro.id, anulacion.id);
        assert.deepEqual(await estadoAvisos(b), { avisos: 1, resueltos: 0, lecturas: 0, evidencias: 1, revisiones: 0 });

        const resolver = (motivo, usuario = A.admin, vista = A.visor(usuario)) =>
            A.ejecutar(() => resolverAvisoAnomalia(usuario, { vista, id: anulacion.id, motivo }));
        await assert.rejects(resolver('  '), { status: 400 });
        await assert.rejects(resolver('Motivo válido', A.cajero), { status: 403 });
        await assert.rejects(resolver('Motivo válido', A.tecnico), { status: 403 });
        await assert.rejects(resolver('Motivo válido', A.admin, B.visor(B.admin)), { status: 409 });
        assert.deepEqual(await estadoAvisos(a), { avisos: 2, resueltos: 0, lecturas: 0, evidencias: 2, revisiones: 0 });

        const carrera = await Promise.allSettled([
            resolver('Cuadre revisado', A.admin), resolver('Ticket revisado', A.propietario)
        ]);
        const confirmadas = carrera.filter(resultado => resultado.status === 'fulfilled');
        assert.equal(confirmadas.length, 1);
        const [ganadora] = confirmadas;
        const rechazada = carrera.find(resultado => resultado.status === 'rejected');
        assert.equal(rechazada.reason.status, 409);
        assert.equal(ganadora.value.cambio, true);
        const repetida = await resolver(` ${ganadora.value.revision.motivo} `);
        assert.deepEqual(repetida, { ...ganadora.value, vista: A.visor(A.admin), cambio: false });
        const conservada = (await leer(anulacion.id)).aviso;
        assert.equal(conservada.resueltoEn, ganadora.value.resueltoEn);
        assert.deepEqual(conservada.anomalia, { ...cancelacion, revision: ganadora.value.revision });
        const lista = await A.ejecutar(() => listarAvisos(A.admin, { vista: A.visor(A.admin), estado: 'resueltos' }));
        assert.deepEqual(lista.avisos.map(aviso => aviso.id), [anulacion.id]);
        assert.deepEqual(await A.ejecutar(() => contarAvisos(A.admin)), { vista: A.visor(A.admin), activos: 1, pendientes: 1 });
        assert.ok((await A.recalcular()).avisos.every(aviso => !aviso.creado));
        assert.deepEqual(await estadoAvisos(a), { avisos: 2, resueltos: 1, lecturas: 0, evidencias: 2, revisiones: 1 });
        assert.deepEqual(await B.ejecutar(() => contarAvisos(B.admin)), { vista: B.visor(B.admin), activos: 1, pendientes: 1 });
    })
);

test('un fallo al insertar la segunda evidencia revierte ambos avisos y permite reintentar', opciones, () =>
    conBasesPostgres(['operativa'], async ({ operativa }) => {
        const negocio = await preparar(operativa, 'anomalias-fallo');
        for (const descuento of ['0', '0', '0', '2']) {
            await venta(operativa, { descuento, anuladaHistorica: descuento === '0' ? durante : null });
        }
        await operativa.query(`
            CREATE FUNCTION fallo_evidencia_prueba() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF current_setting('prueba.rechazar_aviso', true) = 'si' AND NEW.evento = 'anomalia_detectada'
                   AND NEW.despues->'umbral' ? 'descuentoMinimoPuntosBase' THEN
                    RAISE EXCEPTION 'Fallo sintético al guardar evidencia';
                END IF;
                IF current_setting('prueba.rechazar_aviso', true) = 'si' AND NEW.evento = 'anomalia_resuelta' THEN
                    RAISE EXCEPTION 'Fallo sintético al guardar revisión';
                END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER fallo_evidencia_prueba BEFORE INSERT ON eventos_auditoria
            FOR EACH ROW EXECUTE FUNCTION fallo_evidencia_prueba();
        `);
        const movimientos = () => operativa.query('SELECT * FROM movimientos ORDER BY id').then(resultado => resultado.rows);
        const previo = await movimientos();
        await assert.rejects(negocio.ejecutar(() => enTransaccion(async () => {
            await runQuery("SELECT set_config('prueba.rechazar_aviso', 'si', true)");
            return recalcularAnomalias(negocio.admin, { vista: negocio.visor(negocio.admin), desde }, reglas);
        })), /Fallo sintético al guardar evidencia/);
        assert.deepEqual(await estadoAvisos(operativa), { avisos: 0, resueltos: 0, lecturas: 0, evidencias: 0, revisiones: 0 });
        const recuperado = await negocio.recalcular();
        assert.deepEqual(recuperado.avisos.map(aviso => aviso.creado), [true, true]);
        assert.deepEqual(await estadoAvisos(operativa), { avisos: 2, resueltos: 0, lecturas: 0, evidencias: 2, revisiones: 0 });
        const datosRevision = { vista: negocio.visor(negocio.admin), id: recuperado.avisos[0].id, motivo: 'Revisión sintética' };
        await assert.rejects(negocio.ejecutar(() => enTransaccion(async () => {
            await runQuery("SELECT set_config('prueba.rechazar_aviso', 'si', true)");
            return resolverAvisoAnomalia(negocio.admin, datosRevision);
        })), /Fallo sintético al guardar revisión/);
        assert.deepEqual(await estadoAvisos(operativa), { avisos: 2, resueltos: 0, lecturas: 0, evidencias: 2, revisiones: 0 });
        const revision = await negocio.ejecutar(() => resolverAvisoAnomalia(negocio.admin, datosRevision));
        assert.equal(revision.cambio, true);
        assert.deepEqual(await estadoAvisos(operativa), { avisos: 2, resueltos: 1, lecturas: 0, evidencias: 2, revisiones: 1 });
        assert.deepEqual(await movimientos(), previo);
    })
);
