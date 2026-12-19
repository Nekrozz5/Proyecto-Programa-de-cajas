const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { obtenerRentabilidadAction } = require('../../server/actions/margenes.actions.js');
const { obtenerRentabilidad } = require('../../server/repositories/margenes.repo');
const { obtenerMatrizRendimiento } = require('../../server/repositories/analiticas.repo');
const { obtenerEstadisticasCaja } = require('../../server/repositories/reportes.repo');
const { obtenerComparacionVentas } = require('../../server/repositories/comparacion.repo');

const periodo = { desde: '2025-01-01', hastaExclusivo: '2025-01-02' };
const orden = { campo: 'clave', direccion: 'asc' };
const metricas = fila => [fila.unidadesNetas, fila.ventasNetas, fila.cmv, fila.ganancia, fila.margen];

async function insertar(pool, sql, params = []) {
    return (await pool.query(`${sql} RETURNING id`, params)).rows[0].id;
}

async function venta(pool, caja, actor, fecha, lineas, { descuento = 0, neto, estado = 'completado', canal = 'local' } = {}) {
    const bruto = lineas.reduce((suma, l) => suma + l[2], 0);
    neto ??= bruto - descuento;
    const id = await insertar(pool, `INSERT INTO movimientos (caja_id, usuario_id, tipo, categoria_contable,
        fecha_hora, subtotal_bruto, descuento_total, monto, metodo_pago, monto_efectivo, estado, canal_venta)
        VALUES ($1, $2, 'ingreso', 'venta', $3, $4, $5, $6, 'efectivo', $6, $7, $8)`,
        [caja, actor, fecha, bruto, descuento, neto, estado, canal]);
    const detalles = [];
    for (const [producto, cantidad, subtotal, costo] of lineas) {
        detalles.push(await insertar(pool, `INSERT INTO detalle_movimientos (movimiento_id, producto_id,
            cantidad, subtotal, precio_unitario, costo_unitario) VALUES ($1,$2,$3,$4,$5,$6)`,
            [id, producto, cantidad, subtotal, subtotal / cantidad, costo]));
    }
    await pool.query(`INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto) VALUES ($1,'efectivo',$2)`, [id, neto]);
    return { id, detalles };
}

async function preparar(pool, tenantId, factor) {
    await ejecutarMigracionesEnPool(pool);
    const usuarios = {};
    for (const rol of ['admin', 'propietario', 'developer', 'user']) {
        usuarios[rol] = await insertar(pool, `INSERT INTO usuarios (tenant_id,nombre,nombre_usuario,pin_o_password,rol)
            VALUES ($1,$2,$2,'prueba-sin-login',$2)`, [tenantId, rol]);
    }
    const dispositivo = await insertar(pool, `INSERT INTO dispositivos_pos (tenant_id,nombre,clave_publica,estado,creado_por)
        VALUES ($1,'Terminal','clave-de-prueba','activo',$2)`, [tenantId, usuarios.admin]);
    const estacion = await insertar(pool, `INSERT INTO cajas_fisicas (nombre,activa) VALUES ('Principal',0)`);
    const otraEstacion = await insertar(pool, `INSERT INTO cajas_fisicas (nombre) VALUES ('Otra')`);
    const caja = await insertar(pool, `INSERT INTO cajas (usuario_id,caja_fisica_id,monto_inicial) VALUES ($1,$2,0)`, [usuarios.user, estacion]);
    const otraCaja = await insertar(pool, `INSERT INTO cajas (usuario_id,caja_fisica_id,monto_inicial,estado) VALUES ($1,$2,0,'cerrada')`, [usuarios.user, otraEstacion]);
    const a = await insertar(pool, `INSERT INTO productos (nombre,precio,costo,categoria) VALUES ('A',10,5,'Bebidas')`);
    const b = await insertar(pool, `INSERT INTO productos (nombre,precio,costo,categoria,activo) VALUES ('B',90,81,NULL,0)`);
    const v1 = await venta(pool, caja, usuarios.user, '2025-01-01T04:00:00Z', [[a, 1, 10 * factor, 5]]);
    const v2 = await venta(pool, caja, usuarios.user, '2025-01-02T03:59:59Z', [[b, 1, 90 * factor, 81]]);
    await pool.query(`INSERT INTO detalle_movimientos_modificadores (detalle_movimiento_id,nombre,precio_adicional,costo_adicional)
        VALUES ($1,'Uno',1,1),($1,'Dos',2,2)`, [v2.detalles[0]]);
    await venta(pool, caja, usuarios.user, '2025-01-01T05:00:00Z', [[a, 1, 10, 5]], { estado: 'anulado' });
    await pool.query(`INSERT INTO movimientos (caja_id,usuario_id,tipo,categoria_contable,fecha_hora,monto,metodo_pago,monto_efectivo)
        VALUES ($1,$2,'ingreso','aporte_cambio','2025-01-01T05:00:00Z',20,'efectivo',20)`, [caja, usuarios.user]);
    return { usuarios, dispositivo, estacion, otraEstacion, caja, otraCaja, a, b, v1, v2 };
}

async function devolver(pool, datos, ventaOrigen, fecha, cantidad, neto, costo, reponer) {
    const id = await insertar(pool, `INSERT INTO movimientos (caja_id,usuario_id,tipo,categoria_contable,fecha_hora,
        subtotal_bruto,monto,metodo_pago,monto_efectivo,canal_venta) VALUES
        ($1,$2,'egreso','devolucion',$3,$4,$4,'efectivo',$4,'mototaxi')`, [datos.caja, datos.usuarios.admin, fecha, neto]);
    await pool.query(`INSERT INTO devoluciones (movimiento_id,venta_id,clave,huella,rol_autorizante,motivo,resultado)
        VALUES ($1,$2,$3,'prueba','admin','Devolución sintética','{}')`, [id, ventaOrigen.id, randomUUID()]);
    await pool.query(`INSERT INTO devoluciones_detalle (movimiento_id,detalle_id,cantidad,reponer,neto,descuento,costo)
        VALUES ($1,$2,$3,$4,$5,0,$6)`, [id, ventaOrigen.detalles[0], cantidad, reponer, neto, costo]);
    return id;
}

test('rentabilidad concilia turno, dimensiones y comparación, con sesión y dos negocios aislados', { timeout: 90_000 }, async t => {
    await assert.rejects(obtenerRentabilidad({ periodo }), /contexto de tenant obligatorio/i);
    await conBasesPostgres(['control', 'margen-a', 'margen-b'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANCY_MODE = 'AWS_MULTI_TENANT';
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify(Object.fromEntries(['margen-a', 'margen-b'].map(k => [k, plan[k].url])));
        process.env.SESSION_SECRET = randomBytes(32).toString('hex');
        await ejecutarMigracionesControl();
        const negocios = [];
        for (const [slug, factor] of [['margen-a', 1], ['margen-b', 2]]) {
            const tenant = await crearTenant({ nombre: slug, slug, databaseName: plan[slug].base });
            const pool = pools[slug];
            negocios.push({ tenant, pool, datos: await preparar(pool, tenant.tenant_id, factor) });
        }
        const [a, b] = negocios;
        assert.equal(a.datos.a, b.datos.a);
        assert.equal(a.datos.estacion, b.datos.estacion);
        let token;
        t.mock.method(require('next/headers'), 'cookies', async () => ({ get: () => token ? { value: token } : undefined }));
        const entrar = async (negocio, rol) => {
            token = await crearTokenSesion({ id: Number(negocio.datos.usuarios[rol]), nombre: rol, rol,
                tenantId: negocio.tenant.tenant_id, deviceId: Number(negocio.datos.dispositivo) });
        };
        const solicitud = { periodo, orden, cajaFisicaId: Number(a.datos.estacion), canal: 'local' };
        assert.equal((await obtenerRentabilidadAction(solicitud)).status, 401);
        await entrar(a, 'user');
        assert.equal((await obtenerRentabilidadAction(solicitud)).status, 403);
        await entrar(a, 'admin');
        const leer = async (dimension, extra = {}) => {
            const respuesta = await obtenerRentabilidadAction({ ...solicitud, dimension, ...extra });
            assert.equal(respuesta.ok, true, respuesta.error);
            return respuesta.data;
        };
        const leerTres = () => Promise.all(['hora', 'producto', 'categoria'].map(d => leer(d)));
        const [horas, productos, categorias] = await leerTres();
        for (const vista of [horas, productos, categorias]) {
            assert.deepEqual(metricas(vista.totales), [2, 100, 86, 14, 14]);
            assert.equal(vista.sinDesglose.tickets, 0);
            assert.equal(vista.filas.length, 2);
        }
        assert.deepEqual(horas.filas.map(f => [f.clave, ...metricas(f)]), [['00:00', 1, 10, 5, 5, 50], ['23:00', 1, 90, 81, 9, 10]]);
        assert.deepEqual(productos.filas.map(f => [f.nombre, f.activo, f.categoria, ...metricas(f)]),
            [['A', true, 'Bebidas', 1, 10, 5, 5, 50], ['B', false, null, 1, 90, 81, 9, 10]]);
        assert.deepEqual(categorias.filas.map(f => [f.clave, ...metricas(f)]), [['Bebidas', 1, 10, 5, 5, 50], [null, 1, 90, 81, 9, 10]]);
        const contexto = contextoOperativo(a.pool, 'margen-a', a.tenant.tenant_id);
        const turno = await ejecutarConContextoTenant(contexto, () => obtenerEstadisticasCaja(a.datos.caja));
        assert.deepEqual([turno.ventasNetas, turno.costoTotalVentas, turno.gananciaBruta], [100, 86, 14]);
        const matriz = await ejecutarConContextoTenant(contexto, () => obtenerMatrizRendimiento(10000));
        assert.deepEqual([matriz.totalIngresos, matriz.totalCMV], [100, 86]);
        assert.deepEqual(matriz.productos.map(p => [p.producto_nombre,p.margen_total]), [['B',9],['A',5]]);
        await a.pool.query('UPDATE productos SET costo = 999');
        const persistencia = async () => Promise.all(['movimientos', 'detalle_movimientos', 'devoluciones', 'devoluciones_detalle', 'productos']
            .map(tabla => a.pool.query(`SELECT * FROM ${tabla} ORDER BY 1, 2`).then(r => r.rows)));
        const antes = await persistencia();
        const despues = await leerTres();
        for (const [i, vista] of despues.entries()) assert.deepEqual(vista.filas, [horas, productos, categorias][i].filas);
        assert.deepEqual(await ejecutarConContextoTenant(contexto, () => obtenerMatrizRendimiento(10000)), matriz);
        assert.deepEqual(await persistencia(), antes);
        for (const rol of ['propietario', 'developer']) {
            await entrar(a, rol);
            assert.deepEqual(metricas((await leer('hora')).totales), [2, 100, 86, 14, 14]);
        }
        await entrar(b, 'admin');
        assert.deepEqual(metricas((await leer('producto', { tenantId: a.tenant.tenant_id })).totales), [2, 200, 86, 114, 57]);
        await entrar(a, 'admin');
        for (const extra of [{ dimension: 'invalida' }, { cajaFisicaId: 999 }, { canal: 'invalido' },
            { periodo: { desde: '2025-01-02', hastaExclusivo: '2025-01-01' } }]) {
            const r = await obtenerRentabilidadAction({ ...solicitud, ...extra });
            assert.equal(r.status, 400);
            assert.equal(r.data, null);
        }
        assert.deepEqual((await leer('hora', { cajaFisicaId: Number(a.datos.otraEstacion) })).filas, []);

        // Medianoche local siguiente, descuento empatado y CMV fraccionario.
        await venta(a.pool, a.datos.otraCaja, a.datos.usuarios.user, '2025-01-02T04:00:00Z',
            [[a.datos.a, 1, 10, 0.004], [a.datos.b, 1, 10, 0.004]], { descuento: 0.01, neto: 19.99, canal: 'mototaxi' });
        await devolver(a.pool, a.datos, a.datos.v1, '2025-01-02T05:00:00Z', 1, 10, 5, true);
        await devolver(a.pool, a.datos, a.datos.v2, '2025-01-02T06:00:00Z', 0.5, 45, 40.5, false);
        const siguiente = { desde: '2025-01-02', hastaExclusivo: '2025-01-03' };
        const fraccion = await leer('producto', { periodo: siguiente, cajaFisicaId: Number(a.datos.otraEstacion), canal: 'mototaxi' });
        assert.deepEqual(fraccion.filas.map(f => [f.nombre, f.ventasNetas, f.cmv, f.ganancia]), [['A',9.99,0.01,9.98],['B',10,0,10]]);
        const devueltas = await leer('hora', { periodo: siguiente });
        assert.deepEqual(devueltas.filas.map(f => [f.clave, f.unidadesNetas, f.ventasNetas, f.cmv, f.ganancia]),
            [['01:00',-1,-10,-5,-5],['02:00',-0.5,-45,0,-45]]);
        assert.deepEqual(metricas(devueltas.totales), [-1.5,-55,-5,-50,90.91]);
        const comparacion = await ejecutarConContextoTenant(contexto, () => obtenerComparacionVentas({
            actual: siguiente, base: periodo, cajaFisicaId: Number(a.datos.estacion), canal: 'local' }));
        assert.equal(comparacion.actual.ventasNetas, devueltas.totales.ventasNetas);
        assert.equal(comparacion.base.ventasNetas, horas.totales.ventasNetas);
        assert.deepEqual(metricas((await leer('producto', { periodo: siguiente, cajaFisicaId: null, canal: null })).totales),
            [0.5,-35.01,-4.99,-30.02,85.75]);

        // Cabecera histórica incoherente: totales conservados y aviso de cobertura.
        await venta(a.pool, a.datos.otraCaja, a.datos.usuarios.user, '2025-01-03T04:00:00Z',
            [[a.datos.a, 1, 10, 5]], { neto: 9 });
        const invalida = await leer('categoria', { periodo: { desde: '2025-01-03', hastaExclusivo: '2025-01-04' }, cajaFisicaId: null });
        assert.deepEqual(invalida.filas, []);
        assert.deepEqual(metricas(invalida.totales), [0,9,5,4,44.44]);
        assert.equal(invalida.sinDesglose.tickets, 1);
        await venta(a.pool, a.datos.otraCaja, a.datos.usuarios.user, '2025-01-04T04:00:00Z',
            [[a.datos.a, 1, 10, 5]], { neto: 100000000000000 });
        const fallo = await obtenerRentabilidadAction({ ...solicitud, cajaFisicaId: null,
            periodo: { desde: '2025-01-04', hastaExclusivo: '2025-01-05' } });
        assert.deepEqual([fallo.status, fallo.data, fallo.error], [500, null, 'No se pudo consultar la rentabilidad.']);
        await revocarSesionesAdministrativas(a.tenant.tenant_id, Number(a.datos.usuarios.admin));
        assert.equal((await obtenerRentabilidadAction(solicitud)).status, 401);
    }, { options: '-c timezone=Asia/Tokyo' });
});
