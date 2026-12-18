const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant, runQuery, getQuery, allQuery } = require('../../server/repositories/db');
const { crearInsumo, registrarCompraInsumo, corregirCompraInsumo, actualizarInsumo } = require('../../server/repositories/inventario.repo');
const { crearOrden, emitirOrden, recibirOrden } = require('../../server/repositories/ordenes.repo');
const { obtenerHistorialPrecios } = require('../../server/repositories/precios.repo');

async function usuario(contexto, rol) {
    const id = (await runQuery(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, $2, $2, $3, $2) RETURNING id`, [contexto.tenantId, rol, randomUUID()])).lastID;
    return { id, rol, tenantId: contexto.tenantId };
}

function comprar(insumoId, cantidad, total, actor, extra = {}) {
    return registrarCompraInsumo(insumoId, cantidad, total, 'Compra', 'Proveedor',
        { proveedorNit: '00123', usuarioId: actor.id, ...extra });
}

test('Historial de precios de compras efectivas y aislamiento', { timeout: 60_000 }, t =>
    conBasesPostgres(['preciosA', 'preciosB'], async pools => {
        await ejecutarMigracionesEnPool(pools.preciosA);
        await ejecutarMigracionesEnPool(pools.preciosB);
        const a = contextoOperativo(pools.preciosA, 'precios-a');
        const b = contextoOperativo(pools.preciosB, 'precios-b');
        const estadoA = await ejecutarConContextoTenant(a, async () => {
            const admin = await usuario(a, 'admin');
            const propietario = await usuario(a, 'propietario');
            const developer = await usuario(a, 'developer');
            const cajero = await usuario(a, 'user');
            const insumoId = await crearInsumo('Harina', 'kilos', 5, 3);
            const consulta = (filtros = {}) => obtenerHistorialPrecios(admin, { insumoId, ...filtros });

            await t.test('precio de compra en unidad base, documento original y filtro con anterior', async () => {
                const primera = await comprar(insumoId, 2, 20, admin);
                const segunda = await registrarCompraInsumo(insumoId, null, 12, 'Compra', 'Proveedor renombrado', {
                    proveedorNit: '00123', usuarioId: admin.id, conFactura: true, nroFacturaCompra: 'F-02',
                    fechaFactura: '2026-01-02', nroAutorizacionCuf: 'CUF-SINTETICO'
                }, null, { nuevaPresentacion: { nombre: 'Bolsa', cantidadBase: 1 }, cantidadPresentaciones: 1 });
                await runQuery('UPDATE movimientos_insumos SET fecha_hora = $1 WHERE id = $2', ['2026-01-02T03:59:59Z', primera.compraId]);
                await runQuery('UPDATE movimientos_insumos SET fecha_hora = $1 WHERE id = $2', ['2026-01-02T04:00:00Z', segunda.compraId]);
                const inicial = await consulta();
                assert.equal(inicial.compras.length, 2);
                const [reciente, previa] = inicial.compras;
                assert.equal(previa.costoUnitarioBase, 10);
                assert.equal(previa.variacionPorcentual, null);
                assert.equal(previa.motivoSinComparacion, 'sin_anterior_comparable');
                assert.equal(reciente.costoUnitarioBase, 12);
                assert.equal(reciente.variacionAbsoluta, 2);
                assert.equal(reciente.variacionPorcentual, 20);
                assert.equal(reciente.compraAnteriorId, primera.compraId);
                assert.equal(reciente.unidadBase, 'kilos');
                assert.equal(reciente.fuenteUnidad, 'catalogo_actual');
                assert.equal(reciente.unidadInferida, true);
                assert.equal(reciente.moneda, 'BOB');
                assert.equal(reciente.criterioImpuestos, 'total_pagado');
                assert.equal(reciente.proveedorClave, 'nit:00123');
                assert.equal(reciente.nroFacturaCompra, 'F-02');
                assert.equal(reciente.fechaFactura, '2026-01-02');
                assert.equal(reciente.fecha, '2026-01-02 00:00:00');
                assert.deepEqual((await consulta({ desde: '2026-01-02', hasta: '2026-01-02' })).compras, [reciente]);
                const pagina = await consulta({ limite: 1 });
                assert.equal(pagina.siguienteCursor, segunda.compraId);
                assert.deepEqual((await consulta({ antesDe: pagina.siguienteCursor, limite: 1 })).compras, [previa]);

                const parametros = { insumoId, compraId: segunda.compraId, cantidadNueva: 1, costoNuevo: 14,
                    motivo: 'Precio efectivo corregido', usuarioId: admin.id };
                const intentos = await Promise.allSettled([
                    corregirCompraInsumo(parametros), corregirCompraInsumo(parametros)
                ]);
                const exitos = intentos.filter(i => i.status === 'fulfilled');
                assert.equal(exitos.length, 1);
                assert.match(intentos.find(i => i.status === 'rejected').reason.message, /ya fue corregida/);
                const corregida = await consulta();
                assert.equal(corregida.compras.length, 2);
                const vigente = corregida.compras[0];
                assert.equal(vigente.compraId, segunda.compraId);
                assert.equal(vigente.compraVigenteId, exitos[0].value.compraReemplazoId);
                assert.equal(vigente.version, 2);
                assert.equal(vigente.costoUnitarioBase, 14);
                assert.equal(vigente.variacionAbsoluta, 4);
                assert.equal(vigente.variacionPorcentual, 40);
                assert.equal(vigente.fecha, reciente.fecha);
                assert.equal(vigente.conFactura, true);
                assert.equal(vigente.proveedorId, reciente.proveedorId);
                assert.equal(vigente.nroAutorizacionCuf, 'CUF-SINTETICO');
                const movimientos = await allQuery('SELECT * FROM movimientos_insumos WHERE insumo_id = $1 ORDER BY id', [insumoId]);
                const saldo = await getQuery('SELECT stock_actual, costo_por_unidad FROM insumos WHERE id = $1', [insumoId]);
                await assert.rejects(corregirCompraInsumo(parametros), /ya fue corregida/);
                assert.deepEqual(await allQuery('SELECT * FROM movimientos_insumos WHERE insumo_id = $1 ORDER BY id', [insumoId]), movimientos);
                assert.deepEqual(await getQuery('SELECT stock_actual, costo_por_unidad FROM insumos WHERE id = $1', [insumoId]), saldo);
                assert.deepEqual(await consulta(), corregida);
                const terceraVersion = await corregirCompraInsumo({ ...parametros, compraId: vigente.compraVigenteId, costoNuevo: 12 });
                const final = (await consulta()).compras;
                assert.equal(final.length, 2);
                assert.equal(final[0].version, 3);
                assert.equal(final[0].compraVigenteId, terceraVersion.compraReemplazoId);
                assert.equal(final[0].variacionPorcentual, 20);
            });

            await t.test('homónimos, proveedores sin NIT, cero y compras no comparables', async () => {
                const id = await crearInsumo('Azúcar', 'kilos');
                await comprar(id, 1, 0, admin);
                await comprar(id, 2, 8, admin);
                await comprar(id, 1, 9, admin, { proveedorNit: '777' });
                await comprar(id, 1, 6, admin, { proveedorNit: null });
                await comprar(id, 1, 7, admin, { proveedorNit: null });
                const { compras } = await consulta({ insumoId: id });
                assert.equal(compras.length, 5);
                assert.notEqual(compras[0].proveedorClave, compras[1].proveedorClave);
                assert.equal(compras[0].motivoSinComparacion, 'proveedor_sin_identificar');
                assert.equal(compras[2].proveedorClave, 'nit:777');
                assert.equal(compras[2].costoAnterior, null);
                assert.equal(compras[3].costoAnterior, 0);
                assert.equal(compras[3].variacionAbsoluta, 4);
                assert.equal(compras[3].variacionPorcentual, null);
                assert.equal(compras[3].motivoSinComparacion, 'anterior_cero');
                assert.equal((await consulta({ insumoId: id, proveedorClave: 'nit:00123' })).compras.length, 2);
                // Una fila anterior puede carecer del total o contener el cero del valor por defecto.
                const incompleta = (await runQuery(`INSERT INTO movimientos_insumos
                    (insumo_id, tipo, cantidad, costo_unitario, monto_total_compra, proveedor_nit)
                    VALUES ($1, 'compra', 1, 5, 0, '00123') RETURNING id`, [id])).lastID;
                const fila = (await consulta({ insumoId: id })).compras.find(c => c.compraId === incompleta);
                assert.equal(fila.costoUnitarioBase, null);
                assert.equal(fila.motivoSinComparacion, 'costo_no_disponible');
            });

            await t.test('orden pendiente queda fuera y se usa la compra real con unidad congelada', async () => {
                const id = await crearInsumo('Café', 'kilos');
                const referencia = randomUUID();
                await crearOrden(admin, { referencia, proveedorNombre: 'Proveedor', proveedorNit: '00123',
                    lineas: [{ insumoId: id, cantidad: 3, precioAcordado: 8 }] });
                await emitirOrden(admin, referencia);
                assert.deepEqual((await consulta({ insumoId: id })).compras, []);
                await recibirOrden(admin, { referencia, clave: randomUUID(), linea: 1, cantidad: 2, costoTotal: 20 });
                const entrega = { referencia, clave: randomUUID(), linea: 1, cantidad: 1, costoTotal: 12 };
                const recepcion = await recibirOrden(admin, entrega);
                assert.equal((await recibirOrden(admin, entrega)).compraId, recepcion.compraId);
                const inicial = (await consulta({ insumoId: id })).compras;
                assert.deepEqual(inicial.map(c => c.costoUnitarioBase), [12, 10]);
                assert.equal(inicial[0].variacionPorcentual, 20);
                assert.equal(inicial[0].unidadInferida, false);
                const correccion = await corregirCompraInsumo({ insumoId: id, compraId: recepcion.compraId, cantidadNueva: 1,
                    costoNuevo: 13, motivo: 'Importe real', usuarioId: admin.id });
                await actualizarInsumo(id, { unidadMedida: 'gramos' }, admin.id);
                const [fila] = (await consulta({ insumoId: id })).compras;
                assert.equal(fila.compraVigenteId, correccion.compraReemplazoId);
                assert.equal(fila.ordenReferencia, referencia);
                assert.equal(fila.origen, 'recepcion_orden');
                assert.equal(fila.fuenteUnidad, 'orden');
                assert.equal(fila.unidadBase, 'kilos');
                assert.equal(fila.costoUnitarioBase, 13);
                assert.equal(fila.variacionPorcentual, 30);
                assert.equal(fila.unidadInferida, false);
                const referenciaGramos = randomUUID();
                await crearOrden(admin, { referencia: referenciaGramos, proveedorNombre: 'Proveedor', proveedorNit: '00123',
                    lineas: [{ insumoId: id, cantidad: 1000, precioAcordado: 0.01 }] });
                await emitirOrden(admin, referenciaGramos);
                await recibirOrden(admin, { referencia: referenciaGramos, clave: randomUUID(), linea: 1, cantidad: 1000, costoTotal: 10 });
                const porUnidad = (await consulta({ insumoId: id })).compras;
                assert.equal(porUnidad[0].unidadBase, 'gramos');
                assert.equal(porUnidad[0].costoUnitarioBase, 0.01);
                assert.equal(porUnidad[0].variacionPorcentual, null);
                assert.equal(porUnidad[1].unidadBase, 'kilos');
            });

            await t.test('roles, actor vigente, entrada inválida y operación de lectura', async () => {
                const antes = await getQuery('SELECT COUNT(*) AS total FROM movimientos_insumos');
                assert.equal((await obtenerHistorialPrecios(propietario, { insumoId })).compras.length, 2);
                assert.equal((await obtenerHistorialPrecios(developer, { insumoId })).compras.length, 2);
                await assert.rejects(obtenerHistorialPrecios({ ...cajero, rol: 'admin' }, { insumoId }), { status: 403 });
                await assert.rejects(obtenerHistorialPrecios(null, { insumoId }), { status: 403 });
                await runQuery('UPDATE usuarios SET activo = 0 WHERE id = $1', [propietario.id]);
                await assert.rejects(obtenerHistorialPrecios(propietario, { insumoId }), { status: 403 });
                await assert.rejects(consulta({ insumoId: 999999 }), { status: 404 });
                await assert.rejects(consulta({ limite: 0 }), { status: 400 });
                await assert.rejects(consulta({ antesDe: 999999 }), { status: 404 });
                assert.deepEqual(await getQuery('SELECT COUNT(*) AS total FROM movimientos_insumos'), antes);
            });
            return { admin, insumoId };
        });

        await t.test('dos negocios con identificadores coincidentes no comparten historial', () => ejecutarConContextoTenant(b, async () => {
            const admin = await usuario(b, 'admin');
            const insumoId = await crearInsumo('Harina', 'kilos');
            assert.equal(admin.id, estadoA.admin.id);
            assert.equal(insumoId, estadoA.insumoId);
            await comprar(insumoId, 1, 99, admin);
            await assert.rejects(obtenerHistorialPrecios(estadoA.admin, { insumoId }), { status: 403 });
            const resultado = await obtenerHistorialPrecios(admin, { insumoId });
            assert.equal(resultado.compras.length, 1);
            assert.equal(resultado.compras[0].costoUnitarioBase, 99);
        }));
    }));
