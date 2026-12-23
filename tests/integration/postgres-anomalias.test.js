const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, enTransaccion, runQuery } = require('../../server/repositories/db');
const { consultarReglasAnomalias, guardarReglasAnomalias, recalcularAnomalias } = require('../../server/repositories/anomalias.repo');
const { procesarAnomaliasPendientes } = require('../../server/lib/procesador-anomalias');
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
        pool,
        admin, propietario, tecnico: identidad('4', 'developer'), cajero: identidad('1', 'user'),
        inactivo: identidad('5', 'admin'), visor,
        ejecutar: fn => ejecutarConContextoTenant(contexto, fn),
        consultar: (usuario = admin) => ejecutarConContextoTenant(contexto, () =>
            consultarReglasAnomalias(usuario, { vista: visor(usuario) })),
        guardar: (cambios = {}, ahora = hasta, usuario = admin) => ejecutarConContextoTenant(contexto, () =>
            guardarReglasAnomalias(usuario, {
                vista: visor(usuario), version: '0', activas: { anulacion: true, descuento: true }, reglas, ...cambios
            }, { reloj: () => new Date(ahora) })),
        recalcular: (usuario = admin, datos = { vista: visor(usuario), desde }) =>
            ejecutarConContextoTenant(contexto, () => recalcularAnomalias(usuario, datos, reglas))
    };
}

function conProcesador(nombres, comprobar) {
    return conBasesPostgres(['control', ...nombres], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const negocios = [];
        const conexiones = {};
        for (const slug of nombres) {
            const negocio = await preparar(pools[slug], slug);
            const id = negocio.admin.tenantId;
            await pools.control.query(`
                INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
                VALUES ($1, $2, $2, $3)`, [id, slug, plan[slug].base]);
            conexiones[id] = plan[slug].url;
            negocios.push(negocio);
        }
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify(conexiones);
        // El registro recorre los negocios en este orden. El fallo debe ir primero.
        negocios.sort((a, b) => a.admin.tenantId.localeCompare(b.admin.tenantId));
        await comprobar(negocios, pools.control);
    });
}

const ciclo = (ahora = hasta) => procesarAnomaliasPendientes({ reloj: () => new Date(ahora) });

async function avances(pool) {
    const { rows } = await pool.query(`
        SELECT despues->'completadas' AS horas FROM eventos_auditoria
        WHERE entidad = 'avance_anomalias' AND evento = 'hora_completada' ORDER BY id`);
    return rows.map(fila => fila.horas);
}

async function muestraAutomatica(pool, fecha = durante, descuento = '20.00') {
    for (let i = 0; i < 4; i++) {
        await venta(pool, { bruto: '100.00', descuento: i === 3 ? descuento : '0.00',
            fecha, anuladaHistorica: i < 3 ? fecha : null });
    }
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

test('preferencias apagadas, acceso de gestión, activación independiente y edición sin perder pendientes', opciones, () =>
    conProcesador(['uno', 'dos'], async ([A, B], control) => {
        const vista = A.visor(A.admin);
        const apagadas = { anulacion: false, descuento: false };
        assert.deepEqual(await A.consultar(), { vista, version: '0', reglas, activas: apagadas });
        for (const usuario of [A.cajero, A.tecnico, A.inactivo, B.admin]) {
            await assert.rejects(A.consultar(usuario), { status: 403 });
            await assert.rejects(A.guardar({}, hasta, usuario), { status: 403 });
        }
        await assert.rejects(A.guardar({ vista: B.visor(B.admin) }), { status: 409 });
        for (const invalido of [{ tenantId: B.admin.tenantId }, { actorId: 1 }, { desde },
            { activas: { ...apagadas, anulacion: 1 } }, { reglas: { ...reglas, anulacionesMinimas: 1.5 } },
            { reglas: { ...reglas, descuentoMinimoPuntosBase: 0 } }]) {
            await assert.rejects(A.guardar(invalido), { status: 400 });
        }
        await muestraAutomatica(A.pool);
        await muestraAutomatica(B.pool);
        assert.deepEqual(await ciclo(), { horas: 0, creados: 0, fallidos: 0 });
        const soloAnulacion = { anulacion: true, descuento: false };
        const personalizado = { ...reglas, anulacionesMinimas: 4, descuentoMinimoPuntosBase: 1999 };
        const primera = await A.guardar({ activas: soloAnulacion, reglas: personalizado }, hasta, A.propietario);
        assert.deepEqual(await A.consultar(), { ...primera, vista });
        await assert.rejects(A.guardar(), { status: 409 });
        assert.deepEqual((await B.consultar()).activas, apagadas);
        await B.guardar();
        await control.query("UPDATE control_tenants SET estado = 'suspendido' WHERE tenant_id = $1", [B.admin.tenantId]);
        assert.deepEqual(await ciclo(), { horas: 1, creados: 0, fallidos: 0 });
        assert.deepEqual(await avances(A.pool), [{ anulacion: desde }]);
        assert.deepEqual(await avances(B.pool), []);

        await muestraAutomatica(A.pool, hasta);
        await muestraAutomatica(A.pool, '2025-06-02T12:05:00.000Z');
        const corte = '2025-06-02T13:05:00.000Z';
        const segunda = await A.guardar({ version: primera.version }, corte);
        assert.deepEqual(await ciclo(corte), { horas: 2, creados: 3, fallidos: 0 });
        const { rows } = await A.pool.query('SELECT origen, incidencia FROM avisos ORDER BY id');
        assert.deepEqual(rows, [
            { origen: 'anulacion', incidencia: 'anomalia:v1:2025-06-02T11:00:00.000Z' },
            { origen: 'anulacion', incidencia: 'anomalia:v1:2025-06-02T12:00:00.000Z' },
            { origen: 'descuento', incidencia: 'anomalia:v1:2025-06-02T12:00:00.000Z' }
        ]);
        await A.guardar({ version: segunda.version, activas: apagadas }, corte);
        assert.deepEqual(await ciclo('2025-06-04T00:00:00Z'), { horas: 0, creados: 0, fallidos: 0 });
    })
);

test('el procesador excluye la hora abierta y distingue 19,99 % de 20 % con tres y cuatro comparables', opciones, () =>
    conProcesador(['limites'], async ([A]) => {
        await A.guardar();
        for (const descuento of ['20.00', '0', '0']) {
            await venta(A.pool, { bruto: '100', descuento });
        }
        await muestraAutomatica(A.pool, hasta, '19.99');
        await muestraAutomatica(A.pool, '2025-06-02T12:00:00.000Z');
        assert.deepEqual(await ciclo('2025-06-02T10:59:59.999Z'), { horas: 0, creados: 0, fallidos: 0 });
        assert.deepEqual(await ciclo(), { horas: 1, creados: 0, fallidos: 0 });
        assert.deepEqual(await ciclo('2025-06-02T12:59:59.999Z'), { horas: 1, creados: 1, fallidos: 0 });
        assert.deepEqual((await A.pool.query('SELECT origen FROM avisos')).rows, [{ origen: 'anulacion' }]);
        assert.deepEqual(await ciclo('2025-06-02T13:00:00.000Z'), { horas: 1, creados: 2, fallidos: 0 });
        const { rows } = await A.pool.query(`
            SELECT despues FROM eventos_auditoria WHERE evento = 'anomalia_detectada'
                AND despues->'umbral' ? 'descuentoMinimoPuntosBase'`);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].despues.base.muestra, 4);
        assert.equal(rows[0].despues.casos[0].descuentoCentavos, '2000');
        assert.equal(rows[0].despues.casos[0].brutoCentavos, '10000');
    })
);

test('fallar al guardar el avance revierte solo esa hora y el siguiente ciclo la recupera en lotes', opciones, () =>
    conProcesador(['primero', 'segundo'], async ([A, B]) => {
        for (const negocio of [A, B]) {
            await negocio.guardar();
            await muestraAutomatica(negocio.pool, hasta);
        }
        // El primer intento de la segunda hora falla después de escribir ambos avisos.
        // La secuencia de prueba no retrocede al revertir la transacción.
        await A.pool.query(`
            CREATE SEQUENCE intento_avance;
            CREATE FUNCTION fallo_avance() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF nextval('intento_avance') = 2 THEN RAISE EXCEPTION 'Fallo de avance'; END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER fallo_avance BEFORE INSERT ON eventos_auditoria
                FOR EACH ROW WHEN (NEW.entidad = 'avance_anomalias') EXECUTE FUNCTION fallo_avance()`);
        const corte = '2025-06-02T12:00:00.000Z';
        assert.deepEqual(await ciclo(corte), { horas: 3, creados: 2, fallidos: 1 });
        assert.equal((await estadoAvisos(A.pool)).avisos, 0);
        assert.equal((await estadoAvisos(A.pool)).evidencias, 0);
        assert.equal((await estadoAvisos(B.pool)).avisos, 2);
        assert.deepEqual(await avances(A.pool), [{ anulacion: desde, descuento: desde }]);
        assert.deepEqual(await ciclo(corte), { horas: 1, creados: 2, fallidos: 0 });
        assert.deepEqual(await avances(A.pool), await avances(B.pool));
        const atraso = '2025-06-03T02:01:00.000Z';
        assert.deepEqual(await ciclo(atraso), { horas: 24, creados: 0, fallidos: 0 });
        assert.deepEqual(await ciclo(atraso), { horas: 4, creados: 0, fallidos: 0 });
        assert.deepEqual(await ciclo(atraso), { horas: 0, creados: 0, fallidos: 0 });
        for (const negocio of [A, B]) {
            const horas = await avances(negocio.pool);
            assert.equal(horas.length, 16);
            assert.equal(horas.at(-1).anulacion, '2025-06-03T01:00:00.000Z');
            assert.equal((await estadoAvisos(negocio.pool)).evidencias, 2);
        }
    })
);

// Cada proceso abre pools nuevos sobre el registro y las bases del fixture.
// La salida contiene solo contadores, nunca las URL del entorno.
async function cicloEnOtroProceso() {
    const hijo = spawn(process.execPath, ['-e', `
        const { procesarAnomaliasPendientes } = require('./server/lib/procesador-anomalias');
        const { cerrarPoolsPostgres } = require('./database/postgres');
        procesarAnomaliasPendientes({ reloj: () => new Date('${hasta}') })
            .then(resumen => process.stdout.write(JSON.stringify(resumen)))
            .catch(() => { process.exitCode = 1; })
            .finally(cerrarPoolsPostgres);
    `], { cwd: `${__dirname}/../..`, stdio: ['ignore', 'pipe', 'ignore'] });
    let salida = '';
    hijo.stdout.on('data', datos => { salida += datos; });
    const [codigo] = await once(hijo, 'close');
    assert.equal(codigo, 0);
    return JSON.parse(salida);
}

test('dos procesos en la misma hora y un reinicio conservan evidencia, IDs, aislamiento y resolución', opciones, () =>
    conProcesador(['sur', 'norte'], async ([A, B]) => {
        for (const negocio of [A, B]) {
            await muestraAutomatica(negocio.pool);
            await negocio.guardar();
            // El trabajo automático no necesita una identidad administrativa activa.
            await negocio.pool.query("UPDATE usuarios SET activo = 0 WHERE rol IN ('admin', 'propietario')");
        }
        // No basta lanzar dos promesas. Retener el bloqueo hasta observar ambos
        // procesos en PostgreSQL garantiza que sus ciclos realmente se solapen.
        const barrera = await A.pool.connect();
        let procesos;
        let esperando = 0;
        try {
            await barrera.query('BEGIN');
            await barrera.query('SELECT pg_advisory_xact_lock(26008, hashtext($1))', [A.admin.tenantId]);
            procesos = Promise.allSettled([cicloEnOtroProceso(), cicloEnOtroProceso()]);
            const limite = Date.now() + 10_000;
            while (esperando < 2 && Date.now() < limite) {
                const { rows } = await barrera.query(`
                    SELECT count(*)::int AS cantidad FROM pg_locks
                    WHERE locktype = 'advisory' AND NOT granted AND classid = 26008
                        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
                esperando = rows[0].cantidad;
                if (esperando < 2) await new Promise(resolver => setTimeout(resolver, 20));
            }
        } finally {
            await barrera.query('ROLLBACK');
            barrera.release();
        }
        const resultados = await procesos;
        assert.equal(esperando, 2);
        for (const resultado of resultados) {
            if (resultado.status === 'rejected') throw resultado.reason;
            assert.equal(resultado.value.fallidos, 0);
        }
        assert.equal(resultados.reduce((total, r) => total + r.value.creados, 0), 4);
        for (const negocio of [A, B]) {
            assert.deepEqual(await avances(negocio.pool), [{ anulacion: desde, descuento: desde }]);
            const { rows } = await negocio.pool.query(`
                SELECT a.id, a.origen, a.movimiento_id, e.actor_id, e.despues->>'generacion' AS generacion,
                    e.despues->>'versionReglas' = r.id::text AS vinculada
                FROM avisos a JOIN eventos_auditoria e ON e.entidad = 'avisos' AND e.entidad_id = a.id
                JOIN eventos_auditoria r ON r.entidad = 'reglas_anomalias'
                WHERE a.tenant_id = $1 AND e.evento = 'anomalia_detectada' ORDER BY a.id`, [negocio.admin.tenantId]);
            assert.deepEqual(rows, [
                { id: '1', origen: 'anulacion', movimiento_id: '1', actor_id: null, generacion: 'automatica', vinculada: true },
                { id: '2', origen: 'descuento', movimiento_id: '4', actor_id: null, generacion: 'automatica', vinculada: true }
            ]);
        }
        await A.pool.query('UPDATE usuarios SET activo = 1 WHERE id = 2');
        const vista = A.visor(A.admin);
        await A.ejecutar(() => resolverAvisoAnomalia(A.admin, { vista, id: '1', motivo: 'Cuadre correcto' }));
        await venta(A.pool, { anuladaHistorica: durante });
        assert.deepEqual(await cicloEnOtroProceso(), { horas: 0, creados: 0, fallidos: 0 });
        const repetido = await A.recalcular();
        assert.equal(repetido.indicadores.anulacion.valorObservado, 4);
        assert.deepEqual(repetido.avisos.map(aviso => [aviso.id, aviso.creado]), [['1', false], ['2', false]]);
        const { aviso } = await A.ejecutar(() => detalleAviso(A.admin, { vista, id: '1' }));
        assert.equal(aviso.anomalia.valorObservado, 3);
        assert.deepEqual(aviso.anomalia.revision, { actorId: '2', motivo: 'Cuadre correcto' });
        assert.deepEqual(await estadoAvisos(A.pool), { avisos: 2, resueltos: 1, lecturas: 0, evidencias: 2, revisiones: 1 });
        assert.deepEqual(await estadoAvisos(B.pool), { avisos: 2, resueltos: 0, lecturas: 0, evidencias: 2, revisiones: 0 });
    })
);
