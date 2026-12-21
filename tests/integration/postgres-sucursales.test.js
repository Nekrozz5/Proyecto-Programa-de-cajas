const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { setTimeout: esperar } = require('node:timers/promises');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { instalarSucursalesEnPool } = require('../../database/migraciones-tenant');
const { negocioDeSedes } = require('../fixtures/migrations');
const { conBasesPostgres, simularPeticionAccion, cabecerasNegocio } = require('../postgres-fixture');
const { crearTokenSesion, obtenerUsuarioSesion, ejecutarConSesionAction, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { ejecutarAction } = require('../../server/actions/_wrapper');
const { panelSedesAction, recuperarPendienteAction, resumenSedesAction } = require('../../server/actions/sucursales.actions');
const { acreditarPendiente } = require('../../server/repositories/ventas.repo');
const { crearSedeAction, cambiarAccesoSedeAction, desactivarSedeAction, consultarSedeAction } = require('../../server/actions/sucursales.actions');
const { obtenerCajerosParaLogin, crearUsuario, crearUsuarioConPermiso, borrarUsuarioConPermiso,
    reactivarUsuarioConPermiso } = require('../../server/repositories/auth.repo');
const { emparejarDispositivo, revocarDispositivo } = require('../../server/repositories/dispositivos.repo');
const { obtenerCajasFisicas, obtenerCajasAbiertas, obtenerResumenCaja, abrirCaja, cerrarCaja,
    desactivarCajaFisica, reabrirCajaConPermiso, obtenerHistorialCajas } = require('../../server/repositories/cajas.repo');
const { exigirContextoTenant, ejecutarConContextoTenant } = require('../../server/tenancy/tenant-context');

const local = fn => ejecutarConSesionAction(null, fn, { porSede: true });
const sur = { codigo: 'SUR', nombre: 'Sur', estacion: 'Barra sur' };
const token = (acta, id, rol, extras = {}) => crearTokenSesion({
    tenantId: acta.tenantId, id, rol, nombre: 'Prueba', ...extras
});

function prueba(nombre, ejecutar) {
    test(nombre.startsWith('18.07') ? nombre : '18.05 · ' + nombre, { skip: !process.env.POSTGRES_TEST_URL }, async t => {
        const entorno = process.env;
        process.env = { ...entorno, PORT: '3000', POS_E2E_BOUND_PORT: '3000', SESSION_SECRET: randomBytes(32).toString('hex') };
        t.after(() => { process.env = entorno; });
        const peticion = simularPeticionAccion(t, 'a');
        await conBasesPostgres(['control', 'a', 'b'], async (pools, plan) => {
            process.env.CONTROL_DATABASE_URL = plan.control.url;
            process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ a: plan.a.url, b: plan.b.url });
            await ejecutarMigracionesControl();
            await ejecutarMigracionesPlataforma({ planes: true });
            const a = await negocioDeSedes(pools, plan, 'a');
            const previo = await token(a, 2, 'user', { deviceId: 1 });
            await instalarSucursalesEnPool(pools.a, a);
            const titular = await token(a, 1, 'propietario');
            const cajera = await token(a, 2, 'user', { deviceId: 1 });
            peticion('a', titular);
            await ejecutar({ pools, plan, a, titular, cajera, previo, peticion });
        });
    });
}

prueba('18.07 · directorio, alcance administrativo, turno abierto y consolidación explícita', async ({
    pools, a, titular, cajera, peticion
}) => {
    await instalarSucursalesEnPool(pools.a, a, { operacion: true });
    assert.equal((await panelSedesAction()).data.estaciones[0].turno_abierto_id, '1');
    assert.ok((await crearSedeAction(sur)).ok);
    assert.ok((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 3, activo: true })).ok);
    const panel = (await panelSedesAction()).data;
    assert.deepEqual(panel.usuarios.find(u => u.id === '3').sedes, ['1','2']);
    assert.equal(panel.consolidar, false);
    assert.equal((await resumenSedesAction({ sedes: [1,2] })).status, 403);
    peticion('a', cajera);
    assert.equal((await panelSedesAction()).status, 403);
    peticion('a', await token(a, 3, 'admin', { sedeId: 2 }));
    const localSur = (await panelSedesAction()).data;
    assert.deepEqual(localSur.usuarios, []);
    assert.deepEqual(localSur.sedes.map(s => s.codigo), ['SUR']);
    assert.equal(Number((await resumenSedesAction()).data.total.ventas), 0);
    const turno = await local(() => abrirCaja(3, 20));
    await assert.rejects(token(a, 3, 'admin', { sedeId: 1 }), { status: 403 });
    peticion('a', titular);
    assert.equal((await desactivarSedeAction({ sedeId: 2 })).status, 409);
    assert.ok(turno);
    const permiso = (sedeId, consolidar) => cambiarAccesoSedeAction({ sedeId, usuarioId: 1, activo: true, consolidar });
    assert.ok((await permiso(1, true)).ok);
    assert.equal((await panelSedesAction()).status, 401);
    peticion('a', await token(a, 1, 'propietario'));
    assert.equal((await resumenSedesAction({ sedes: [1,2] })).status, 403);
    assert.ok((await permiso(2, true)).ok);
    const resumen = (await resumenSedesAction({ sedes: [1,2] })).data;
    assert.deepEqual(resumen.porSede.map(s => Number(s.ventas)), [30,0]);
    assert.equal(Number(resumen.total.ventas), 30);
    assert.equal(Number(resumen.existenciasActuales.find(s => s.sedeId == null).unidades), 8);
    assert.ok((await permiso(2, false)).ok);
    assert.equal((await resumenSedesAction({ sedes: [1,2] })).status, 403);
});

prueba('18.07 · censo, reingreso, revocación y recuperación única con IDs coincidentes', async ({
    pools, plan, a, titular, cajera, peticion
}) => {
    const b = await negocioDeSedes(pools, plan, 'b', { otro: true });
    const claveVenta = randomUUID();
    const payload = { claveVenta, cajaId: 1, usuarioId: 2, origen_offline: true, items: [{ productoId: 1, cantidad: 1 }],
        metodoPago: 'efectivo', montoEfectivo: 15, montoQr: 0, montoRecibido: 15, cambioEntregado: 0,
        datosEntrega: null, referenciaExterna: null };
    const ticket = { tenantId: a.tenantId, claveVenta, cajaId: 1, usuarioId: 2,
        timestamp: new Date().toISOString(), payload };
    await instalarSucursalesEnPool(pools.a, a, { operacion: true });
    await instalarSucursalesEnPool(pools.b, b, { operacion: true });
    peticion('a', cajera);
    assert.equal((await recuperarPendienteAction(ticket)).status, 403);
    peticion('a', titular);
    await local(() => acreditarPendiente({ ...payload, tenantId: a.tenantId, deviceId: 1, apertura: 0,
        created_at: ticket.timestamp }));
    assert.ok((await crearSedeAction(sur)).ok);
    assert.ok((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 2, activo: true })).ok);
    peticion('a', await token(a, 1, 'propietario', { sedeId: 2 }));
    const dispositivo = await local(() => emparejarDispositivo({ administradorId: 1, nombre: 'Sur',
        clavePublica: randomUUID(), operacionId: randomUUID() }));
    const enSur = () => token(a, 2, 'user', { deviceId: dispositivo.id, sedeId: 2 });
    await assert.rejects(enSur(), { status: 403 });
    peticion('a', titular);
    await local(() => cerrarCaja(1, 110, 1, 20));
    peticion('a', await enSur());
    assert.deepEqual((await consultarSedeAction()).data.pendientes, []);
    assert.equal((await recuperarPendienteAction(ticket)).status, 403);
    peticion('b', await token(b, 2, 'user', { deviceId: 1 }));
    assert.deepEqual((await consultarSedeAction()).data.pendientes, []);
    assert.equal((await recuperarPendienteAction(ticket)).status, 403);
    assert.equal((await recuperarPendienteAction({ ...ticket, tenantId: b.tenantId })).status, 403);
    assert.equal((await local(() => obtenerResumenCaja(1))).total_ventas, 70);
    peticion('a', titular);
    const acceso = activo => cambiarAccesoSedeAction({ sedeId: 1, usuarioId: 2, activo });
    assert.ok((await acceso(false)).ok);
    peticion('a', cajera);
    assert.equal((await recuperarPendienteAction(ticket)).status, 401);
    peticion('a', titular);
    assert.ok((await acceso(true)).ok);
    await local(() => reabrirCajaConPermiso(1, 1));
    peticion('a', cajera);
    assert.equal((await recuperarPendienteAction(ticket)).status, 401);
    peticion('a', await token(a, 2, 'user', { deviceId: 1 }));
    assert.equal((await consultarSedeAction()).data.pendientes[0].claveVenta, claveVenta);
    for (const cambios of [{ sedeId: 2 }, { deviceId: 2 }, { apertura: 1 }, { cajaFisicaId: 2 }, { rol: 'admin' },
        { payload: { ...payload, opcionesExtra: {} } }, { payload: { ...payload, caja_id: 2 } },
        { payload: { ...payload, montoEfectivo: 30 } }]) {
        assert.equal((await recuperarPendienteAction({ ...ticket, ...cambios })).status, 403);
    }
    const actual = { ...ticket, sedeId: 'unica', rol: 'user', deviceId: 1, apertura: 0, cajaFisicaId: 1 };
    const [primera, segunda] = await Promise.all([recuperarPendienteAction(ticket), recuperarPendienteAction(actual)]);
    assert.ok(primera.ok, primera.error);
    assert.equal(primera.data.claveVenta, claveVenta);
    assert.deepEqual(primera, segunda);
    assert.equal((await local(() => obtenerResumenCaja(1))).total_ventas, 45);
    peticion('a', titular);
    const resumen = (await resumenSedesAction()).data;
    assert.equal(Number(resumen.total.ventas), 45);
    assert.equal(Number(resumen.total.efectivo), 25);
    assert.equal(Number(resumen.existenciasActuales[0].unidades), 7);
    assert.deepEqual((await pools.a.query(`SELECT apertura_origen, apertura_registro, count(p.*)::int AS pagos
        FROM operacion.cobros c JOIN operacion.movimientos_pagos p USING (movimiento_id)
        WHERE c.movimiento_id=$1 GROUP BY 1,2`, [primera.data.movimientoId])).rows,
    [{ apertura_origen: 0, apertura_registro: 1, pagos: 1 }]);
});

prueba('sede única, IDs repetidos, selección ajena, límites de acciones y terminal', async ({
    pools, plan, a, titular, cajera, previo, peticion
}) => {
    const b = await negocioDeSedes(pools, plan, 'b', { otro: true });
    await instalarSucursalesEnPool(pools.b, b);
    peticion('a', previo);
    assert.equal((await consultarSedeAction()).status, 401);
    peticion('a', cajera);
    assert.equal((await ejecutarAction(() => obtenerResumenCaja(1))).data.total_ventas, 30);
    assert.equal((await consultarSedeAction()).data.sedeId, '1');
    assert.equal((await crearSedeAction(sur)).status, 403);
    peticion('a', titular);
    assert.equal((await crearSedeAction({ ...sur, tenantId: b.tenantId })).status, 403);
    assert.equal((await crearSedeAction(sur)).data, '2');
    assert.equal((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 99, activo: true })).status, 403);
    assert.equal((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 3, activo: true, consolidar: true })).status, 403);
    assert.equal((await local(obtenerCajerosParaLogin)).length, 0);
    peticion('a', cajera);
    assert.deepEqual((await consultarSedeAction(1)).data.estaciones.map(e => e.nombre), ['Barra']);
    assert.equal((await consultarSedeAction(2)).status, 403);
    assert.equal((await ejecutarAction(() => assert.fail('acción global'))).status, 403);
    assert.equal(await obtenerUsuarioSesion({ method: 'GET', headers: cabecerasNegocio('a', cajera) }), null);
    await assert.rejects(local(() => abrirCaja(2, 0, 2)), { status: 403 });
    await assert.rejects(local(() => abrirCaja(3, 0, 1)), { status: 403 });
    await assert.rejects(token(a, 2, 'user', { deviceId: 1, sedeId: 2 }), { status: 403 });
    peticion('b', cajera);
    assert.equal((await consultarSedeAction()).status, 401);
    peticion('b', await token(b, 2, 'user', { deviceId: 1 }));
    assert.equal((await local(() => obtenerResumenCaja(1))).total_ventas, 70);
    assert.equal((await pools.b.query('SELECT stock_actual FROM insumos WHERE id=1')).rows[0].stock_actual, 40);
    peticion('a', titular);
    await local(() => revocarDispositivo({ administradorId: 1, dispositivoId: 1 }));
    peticion('a', cajera);
    assert.equal((await consultarSedeAction()).status, 401);
});

prueba('revocar acceso, reactivar cuenta y revocar sesión administrativa no rehabilitan tokens', async ({
    a, titular, cajera, peticion
}) => {
    const acceso = activo => cambiarAccesoSedeAction({ sedeId: 1, usuarioId: 2, activo });
    assert.ok((await acceso(false)).ok);
    peticion('a', cajera);
    assert.equal((await consultarSedeAction()).status, 401);
    peticion('a', titular);
    assert.ok((await acceso(true)).ok);
    const renovada = await token(a, 2, 'user', { deviceId: 1 });
    peticion('a', cajera);
    assert.equal((await consultarSedeAction()).status, 401);
    peticion('a', renovada);
    assert.ok((await consultarSedeAction()).ok);
    peticion('a', titular);
    await local(() => borrarUsuarioConPermiso(1, 2));
    await local(() => reactivarUsuarioConPermiso(1, 2, randomUUID()));
    await assert.rejects(token(a, 2, 'user', { deviceId: 1 }), { status: 403 });
    assert.ok((await acceso(true)).ok);
    peticion('a', renovada);
    assert.equal((await consultarSedeAction()).status, 401);
    await revocarSesionesAdministrativas(a.tenantId, 1);
    peticion('a', titular);
    assert.equal((await crearSedeAction(sur)).status, 401);
});

prueba('la revocación que se confirma mientras espera una apertura impide la escritura', async ({
    pools, a, cajera, peticion
}) => {
    await local(() => cerrarCaja(1, 110, 1, 20));
    peticion('a', cajera);
    const bloqueo = await pools.a.connect();
    let intento;
    try {
        await bloqueo.query('BEGIN');
        const { rows: [{ pid }] } = await bloqueo.query(
            "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended('cupos:' || $1, 0))", [a.tenantId]);
        await bloqueo.query('UPDATE sucursal_accesos SET activo=false WHERE usuario_id=2 AND sede_id=1');
        intento = local(() => abrirCaja(2, 0, 1)).catch(error => error);
        const limite = Date.now() + 5000;
        while (Date.now() < limite) {
            const { rowCount } = await pools.a.query(`SELECT FROM pg_stat_activity
                WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`, [pid]);
            if (rowCount) break;
            await esperar(20);
        }
        assert.ok(Date.now() < limite);
        await bloqueo.query('COMMIT');
        assert.equal((await intento).status, 403);
        assert.equal((await pools.a.query("SELECT FROM cajas WHERE estado='abierta'")).rowCount, 0);
    } finally {
        await bloqueo.query('ROLLBACK');
        bloqueo.release();
        await intento;
    }
});

prueba('apertura, cierre, baja y reapertura mantienen sede, titular y estación', async ({
    a, titular, cajera, peticion
}) => {
    assert.ok((await crearSedeAction(sur)).ok);
    assert.ok((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 3, activo: true })).ok);
    const admin = await token(a, 3, 'admin', { sedeId: 2 });
    const centro = await token(a, 3, 'admin', { sedeId: 1 });
    peticion('a', admin);
    assert.deepEqual(await local(obtenerCajasAbiertas), []);
    await assert.rejects(local(() => cerrarCaja(1, 110, 3, 20)), { status: 403 });
    await assert.rejects(local(() => desactivarCajaFisica(1, 3)), { status: 403 });
    const turno = await local(() => abrirCaja(3, 50));
    assert.equal((await local(obtenerCajasAbiertas))[0].caja_fisica_id, '2');
    await assert.rejects(local(() => desactivarCajaFisica(2, 3)), /al menos una/);
    peticion('a', centro);
    assert.equal((await consultarSedeAction()).status, 401);
    peticion('a', cajera);
    await assert.rejects(local(() => obtenerResumenCaja(turno)), { status: 403 });
    peticion('a', titular);
    assert.equal((await desactivarSedeAction({ sedeId: 2 })).status, 409);
    assert.equal((await desactivarSedeAction({ sedeId: 1 })).status, 409);
    assert.equal((await local(() => obtenerHistorialCajas())).length, 1);
    peticion('a', admin);
    await local(() => cerrarCaja(turno, 50, 3, 0));
    peticion('a', titular);
    await assert.rejects(local(() => reabrirCajaConPermiso(1, turno)), { status: 403 });
    peticion('a', admin);
    await local(() => reabrirCajaConPermiso(3, turno));
    assert.equal((await local(obtenerCajasAbiertas))[0].veces_reabierta, 1);
    await local(() => cerrarCaja(turno, 50, 3, 0));
    peticion('a', titular);
    assert.ok((await desactivarSedeAction({ sedeId: 2 })).ok);
    assert.equal((await crearSedeAction({ ...sur, estacion: 'Alternativa' })).status, 409);
    peticion('a', admin);
    assert.equal((await consultarSedeAction()).status, 401);
});

prueba('las asignaciones no consumen plazas y el límite incluye las dos sedes', async ({
    pools, a, titular, peticion
}) => {
    const plan = (revision, codigo) => pools.control.query(`INSERT INTO plataforma_asignaciones
        (tenant_id, revision, codigo, version, operacion_id) VALUES ($1,$2,$3,1,$4)`,
    [a.tenantId, revision, codigo, randomUUID()]);
    await plan(1, 'basico');
    assert.ok((await crearSedeAction(sur)).ok);
    assert.ok((await cambiarAccesoSedeAction({ sedeId: 2, usuarioId: 2, activo: true })).ok);
    const titularSur = await token(a, 1, 'propietario', { sedeId: 2 });
    peticion('a', titularSur);
    const alta = { administradorId: 1, nombre: 'Terminal sur', clavePublica: randomUUID(), operacionId: randomUUID() };
    await assert.rejects(local(() => emparejarDispositivo(alta)), { status: 409 });
    await assert.rejects(local(() => crearUsuarioConPermiso(1, 'Extra', '1234', 'user', randomUUID())), { status: 409 });
    await plan(2, 'estandar');
    const dispositivo = await local(() => emparejarDispositivo(alta));
    assert.equal((await local(() => emparejarDispositivo(alta))).id, dispositivo.id);
    await assert.rejects(token(a, 2, 'user', { deviceId: dispositivo.id }), { status: 403 });
    peticion('a', titular);
    await assert.rejects(local(() => emparejarDispositivo(alta)), { status: 403 });
    await assert.rejects(local(() => revocarDispositivo({ administradorId: 1, dispositivoId: dispositivo.id })), { status: 403 });
    await local(() => cerrarCaja(1, 110, 1, 20));
    peticion('a', await token(a, 2, 'user', { deviceId: dispositivo.id }));
    assert.equal((await consultarSedeAction()).data.sedeId, '2');
    assert.equal((await pools.a.query('SELECT FROM cupos_operaciones')).rowCount, 1);
});

prueba('instalación limpia, primer titular y bloqueo fuera de pruebas', async ({ pools, plan, peticion }) => {
    const b = await negocioDeSedes(pools, plan, 'b', { historico: false });
    await instalarSucursalesEnPool(pools.b, b);
    const ctx = { tenantId: b.tenantId, tenant: { tenant_id: b.tenantId, slug: 'b' }, pool: pools.b };
    const id = await ejecutarConContextoTenant(ctx, () => crearUsuario('Dueño', 'Ensayo123', 'propietario'));
    peticion('b', await token(b, id, 'propietario'));
    assert.equal((await ejecutarAction(() => abrirCaja(id, 0))).data, '1');
    assert.equal((await local(() => exigirContextoTenant().sede.id)), '1');
    await assert.rejects(ejecutarConContextoTenant(ctx, () => obtenerCajasFisicas()), { status: 403 });
    process.env.NODE_ENV = 'production';
    await assert.rejects(instalarSucursalesEnPool(pools.b, b), /aislado/);
    assert.equal((await consultarSedeAction()).ok, false);
});
