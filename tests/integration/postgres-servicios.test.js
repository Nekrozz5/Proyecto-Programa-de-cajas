const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { conBasesPostgres, contextoOperativo, simularPeticionAccion } = require('../postgres-fixture');
const { leerHojas } = require('../helpers/validaciones-simulador');
const { prepararVersion, actualizar, verificarHistorial } = require('../fixtures/migrations');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearTokenSesion } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { obtenerServicios, guardarServicio, obtenerProyeccionServicios } = require('../../server/repositories/servicios.repo');
const { generarPaqueteMensualExcel, generarReporteExcel } = require('../../server/repositories/reportes.repo');

const opciones = { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere PostgreSQL de prueba' };
const alquiler = { mes: '2026-01', nombre: 'Alquiler', tipo: 'fijo', importe: '1200', version: 0 };

async function usuarios(pool, tenantId) {
    await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
        SELECT $1, rol, rol, rol, '' FROM unnest(ARRAY['propietario','admin','developer']) AS roles(rol)`, [tenantId]);
}

test('v29 conserva versiones previas y permite editar el alquiler desde un mes sin perder tarifas futuras', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const historial = await prepararVersion(local, 28);
        const contexto = contextoOperativo(local);
        await usuarios(local, contexto.tenantId);
        await actualizar(local, historial);
        await ejecutarConContextoTenant(contexto, async () => {
            const leer = mes => obtenerServicios({ mes });
            const guardar = datos => guardarServicio({ ...alquiler, ...datos }, { id: 1 });
            const { id } = await guardar({});
            await assert.rejects(guardar({ nombre: '  ALQUILER ' }), { status: 409 });
            await guardar({ version: id, mes: '2026-06', importe: '790' });
            const marzo = await guardar({ version: id, mes: '2026-03', importe: '850,10' });
            assert.equal((await leer('2025-12')).total, 0);
            assert.equal((await leer('2026-02')).total, 1200);
            assert.equal((await leer('2026-03')).total, 850.1);
            assert.equal((await leer('2026-05')).total, 850.1);
            assert.equal((await leer('2026-07')).total, 790);
            const cambio = { mes: '2026-04', version: marzo.id, tipo: 'variable', importe: '12.15' };
            const intentos = await Promise.allSettled([guardar(cambio), guardar(cambio)]);
            assert.equal(intentos.filter(i => i.status === 'fulfilled').length, 1);
            assert.equal(intentos.find(i => i.status === 'rejected').reason.status, 409);
            const abril = await leer('2026-04');
            assert.equal(abril.variables, 12.15);
            assert.equal((await leer('2026-05')).pendientes, 1);
            await guardar({ mes: '2026-05', version: abril.servicios[0].version, tipo: 'pausado', importe: null });
            assert.equal((await leer('2026-05')).pendientes, 0);
            assert.equal((await leer('2026-06')).total, 790);
            await assert.rejects(local.query('UPDATE costos_servicios SET centavos = 10 WHERE id = $1', [id]), /inmutable/);
            await actualizar(local, await verificarHistorial(local));
            assert.equal((await leer('2026-03')).total, 850.1);
        });
    }));

test('paquete mensual descuenta gastos adicionales una vez y mantiene los egresos del turno', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        const historial = await prepararVersion(local, 14);
        const contexto = contextoOperativo(local);
        await usuarios(local, contexto.tenantId);
        await local.query(`
            INSERT INTO configuracion_negocio (id, nombre_negocio) VALUES (1, 'Prueba');
            INSERT INTO cajas_fisicas (nombre) VALUES ('Local');
            INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, 1, 100);
            INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, metodo_pago, monto, fecha_hora)
                VALUES (1, 1, 'egreso', 'gasto_operativo', 'efectivo', 15.25, '2026-02-10T12:00:00Z');
        `);
        await actualizar(local, historial);
        await ejecutarConContextoTenant(contexto, async () => {
            const mes = '2026-02';
            const guardar = datos => guardarServicio({ ...alquiler, mes, tipo: 'variable', ...datos }, { id: 2 });
            await guardarServicio(alquiler, { id: 1 });
            await guardar({ nombre: 'Luz', importe: '15.25', enCaja: true });
            const agua = await guardar({ nombre: 'Agua', importe: '21' });
            await guardar({ nombre: 'Agua', importe: '20.10', version: agua.id });
            await guardar({ nombre: 'Internet', importe: null });
            const libro = await leerHojas(await generarPaqueteMensualExcel({ mes }));
            const resumen = Object.fromEntries(libro['Resumen Mensual']);
            assert.equal(resumen['Servicios adicionales'], 1220.1);
            assert.equal(resumen['Servicios pendientes de importe'], 1);
            assert.equal(resumen['Gastos operativos'], 1235.35);
            assert.equal(resumen['Resultado operativo estimado'], -1235.35);
            assert.equal(resumen['Egresos de caja totales'], 15.25);
            assert.equal(resumen['Sin historial para estimar'], 1);
            const general = await leerHojas(await generarReporteExcel(null, { desde: '2026-02-01', hasta: '2026-02-28' }));
            const contable = Object.fromEntries(general['Resumen Contable']);
            assert.equal(contable['(=) RESULTADO OPERATIVO ESTIMADO'], -1235.35);
            assert.equal(contable['Egresos de Caja Totales'], 15.25);
            assert.equal(contable['Servicios adicionales de meses completos'], 1220.1);
            assert.equal(general['Costos por producto'][1][1], 'Sin ventas desglosadas');
            assert.deepEqual(libro.Servicios.slice(1).map(fila => [fila[0], fila[3], fila[4]]), [
                ['Agua', 20.1, 'Gasto adicional'], ['Alquiler', 1200, 'Gasto adicional'],
                ['Internet', null, 'Pendiente'], ['Luz', 15.25, 'Incluido en caja']
            ]);
            assert.equal((await local.query('SELECT id FROM movimientos')).rowCount, 1);
        });
    }));

test('los Excel distinguen previsión e importe real por mes y respetan filtros, anulaciones y horario boliviano', opciones, () =>
    conBasesPostgres(['local'], async ({ local }) => {
        await ejecutarMigracionesEnPool(local);
        const contexto = contextoOperativo(local);
        await usuarios(local, contexto.tenantId);
        await local.query(`
            INSERT INTO configuracion_negocio (id, nombre_negocio) VALUES (1, 'Prueba');
            INSERT INTO cajas_fisicas (nombre) VALUES ('Principal');
            INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (1, 1, 100);
            INSERT INTO productos (nombre, precio) VALUES ('Café', 10);
            INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable, metodo_pago, monto, subtotal_bruto, fecha_hora, estado)
            VALUES (1, 1, 'ingreso', 'venta', 'efectivo', 25, 25, '2026-01-01T04:00:00Z', 'completado'),
                   (1, 1, 'ingreso', 'venta', 'efectivo', 15, 15, '2026-02-01T03:59:59Z', 'completado'),
                   (1, 1, 'ingreso', 'venta', 'efectivo', 10, 10, '2026-02-01T04:00:00Z', 'completado'),
                   (1, 1, 'ingreso', 'venta', 'efectivo', 10, 10, '2026-01-15T12:00:00Z', 'anulado');
            INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
            VALUES (1,1,2.5,10,3.5,25), (2,1,1.5,10,3.5,15), (3,1,1,10,3.5,10), (4,1,1,10,3.5,10);
        `);
        await ejecutarConContextoTenant(contexto, async () => {
            const mes = '2026-01';
            const guardar = datos => guardarServicio({ ...alquiler, ...datos }, { id: 1 });
            const luz = { nombre: 'Luz', tipo: 'variable' };
            await guardar({ importe: '6' });
            await guardar({ ...luz, mes: '2025-09', importe: 500 });
            const version = (await obtenerServicios({ mes: '2025-09' })).servicios[0].version;
            const octubre = await guardar({ ...luz, mes: '2025-10', importe: 0, version });
            const diciembre = await guardar({ ...luz, mes: '2025-12', importe: 90, version: octubre.id });
            const corregida = await guardar({ ...luz, mes: '2025-12', importe: 4, version: diciembre.id });
            await guardar({ ...luz, mes: '2026-02', importe: 10, version: corregida.id });
            const prevision = await obtenerProyeccionServicios({ mes });
            assert.deepEqual([prevision.total, prevision.previsto, prevision.unidades], [6, 8, 4]);
            const enero = prevision.servicios.find(s => s.nombre === 'Luz');
            assert.deepEqual([enero.importe, enero.estimacion, enero.muestras], [null, 2, 2]);
            const filtros = { desde: mes + '-01', hasta: mes + '-31', margen: '45' };
            const general = async cambios => leerHojas(await generarReporteExcel(null, { ...filtros, ...cambios }));
            const completo = await general();
            const paquete = await leerHojas(await generarPaqueteMensualExcel({ mes, margen: 45 }));
            assert.deepEqual(completo['Costos por producto'], paquete['Costos por producto']);
            assert.deepEqual(paquete['Costos por producto'][1].slice(0, 13),
                [mes, 'Café', 4, 10, 3.5, 65, 2, 5.5, 4.5, 45, 45, 10, 2]);
            const resultado = libro => Object.fromEntries(libro['Resumen Contable'])['(=) RESULTADO OPERATIVO ESTIMADO'];
            assert.equal(resultado(completo), 20);
            assert.equal(Object.fromEntries(paquete['Resumen Mensual'])['Resultado operativo estimado'], 20);
            const parcial = await general({ hasta: mes + '-15' });
            assert.equal(resultado(parcial), 16.25);
            assert.equal(parcial['Costos por producto'][1][6], 2);
            assert.equal(resultado(await general({ usuarioId: 1 })), 26);
            const ambos = await general({ hasta: '2026-02-28' });
            assert.deepEqual(ambos['Costos por producto'].slice(1).map(f => [f[0], f[6]]), [[mes, 2], ['2026-02', 16]]);
            assert.equal(resultado(ambos), 10.5);
            const marzo = await obtenerProyeccionServicios({ mes: '2026-03' });
            assert.equal(marzo.previsto, 13);
            await guardar({ ...luz, mes, importe: 2.01, version: corregida.id });
            const conFactura = await obtenerProyeccionServicios({ mes });
            assert.deepEqual([conFactura.total, conFactura.previsto, conFactura.pendientes], [8.01, 8.01, 0]);
            const promedio = (await obtenerProyeccionServicios({ mes: '2026-03' })).servicios.find(s => s.nombre === 'Luz');
            assert.deepEqual([promedio.muestras, promedio.estimacion], [3, 5.34]);
            await assert.rejects(general({ margen: 100 }), { status: 400 });
            await assert.rejects(generarPaqueteMensualExcel({ mes, margen: -1 }), { status: 400 });
        });
    }));

test('las acciones comprueban sesión y rol y separan los servicios de cada negocio', opciones, t =>
    conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        const { obtenerServiciosAction, guardarServicioAction, obtenerProyeccionServiciosAction } = await import('../../server/actions/servicios.actions.js');
        const secreto = process.env.SESSION_SECRET;
        process.env.SESSION_SECRET = randomBytes(32).toString('hex');
        t.after(() => {
            if (secreto === undefined) delete process.env.SESSION_SECRET;
            else process.env.SESSION_SECRET = secreto;
        });
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url });
        await ejecutarMigracionesControl();
        const tenants = { uno: randomUUID(), dos: randomUUID() };
        for (const [slug, tenantId] of Object.entries(tenants)) {
            await pools.control.query(`INSERT INTO control_tenants (tenant_id, slug, nombre, database_name)
                VALUES ($1, $2, $2, $3)`, [tenantId, slug, plan[slug].base]);
            await ejecutarMigracionesEnPool(pools[slug]);
            await verificarHistorial(pools[slug]);
            await usuarios(pools[slug], tenantId);
        }
        const solicitar = simularPeticionAccion(t, 'uno');
        const entrar = async (slug, id, rol) =>
            solicitar(slug, await crearTokenSesion({ tenantId: tenants[slug], id, nombre: rol, rol }));
        const leer = () => obtenerServiciosAction({ mes: alquiler.mes });
        assert.equal((await leer()).status, 401);
        const simular = () => obtenerProyeccionServiciosAction({ mes: alquiler.mes });
        assert.equal((await simular()).status, 401);
        await entrar('uno', 1, 'propietario');
        assert.equal((await guardarServicioAction({ ...alquiler, tenantId: tenants.dos })).status, 400);
        assert.equal((await guardarServicioAction(alquiler)).ok, true);
        await entrar('uno', 3, 'developer');
        assert.equal((await leer()).data.editable, false);
        assert.equal((await guardarServicioAction(alquiler)).status, 403);
        await entrar('dos', 2, 'admin');
        assert.equal((await simular()).data.previsto, 0);
        assert.equal((await leer()).data.total, 0);
        assert.equal((await guardarServicioAction({ ...alquiler, importe: '300' })).ok, true);
        assert.equal((await leer()).data.total, 300);
        await entrar('uno', 2, 'admin');
        assert.equal((await simular()).data.previsto, 1200);
        assert.equal((await leer()).data.total, 1200);
    }));
