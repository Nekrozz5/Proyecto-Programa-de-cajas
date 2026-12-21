const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { crearEsquemaDePrueba, ejecutarMigracionesEnPool } = require('../../../database/migraciones-tenant');
const { crearTenant } = require('../../../server/tenancy/tenant-registry');

const VERSION_VIGENTE = 29;

async function negocioDeSedes(pools, plan, slug, { historico = true, otro = false } = {}) {
    const pool = pools[slug];
    const { tenant_id: tenantId } = await crearTenant({ nombre: slug, slug, databaseName: plan[slug].base });
    const version = await ejecutarMigracionesEnPool(pool);
    await pools.control.query('UPDATE control_tenants SET schema_version = $2 WHERE tenant_id = $1', [tenantId, version]);
    const acta = { tenantId, localUnico: true, colasVerificadas: true, evidencia: 'Censo de prueba ' + slug,
        responsable: 'Titular de ensayo', usuarios: [], terminales: [] };
    if (!historico) return acta;
    await pool.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
        VALUES ($1,'Titular','titular','propietario',''), ($1,'Operadora','operadora','user',''),
               ($1,'Admin','admin','admin','')`, [tenantId]);
    await pool.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
        VALUES ($1,'Terminal inicial','sintética','activo',1)`, [tenantId]);
    await pool.query(`
        INSERT INTO cajas_fisicas (nombre) VALUES ('Barra');
        INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (2,1,100);
    `);
    const precio = otro ? 35 : 15;
    const saldo = otro ? 40 : 8;
    await pool.query("INSERT INTO productos (nombre, precio, costo, tipo_inventario) VALUES ('Taza',$1,2,'receta')", [precio]);
    await pool.query(`INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, monto, metodo_pago,
        monto_efectivo, monto_qr, clave_venta) VALUES (1,2,'ingreso',$1,$1,'mixto',10,$2,$3)`,
    [2 * precio, 2 * precio - 10, randomUUID()]);
    await pool.query(`INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
        VALUES (1,'efectivo',10),(1,'qr',$1)`, [2 * precio - 10]);
    await pool.query(`INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
        VALUES (1,1,2,$1,2,$2)`, [precio, 2 * precio]);
    await pool.query(`INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad)
        VALUES ('Unidad','unidades',$1,2)`, [saldo]);
    await pool.query('INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES (1,1,1)');
    await pool.query(`INSERT INTO movimientos_insumos (insumo_id, movimiento_id, tipo, cantidad, stock_resultante,
        costo_unitario, costo_promedio_resultante, monto_total_compra)
        VALUES (1,NULL,'compra',$1,$1,2,2,$2), (1,1,'consumo_venta',2,$3,2,2,0)`,
    [saldo + 2, (saldo + 2) * 2, saldo]);
    return { ...acta, usuarios: [1, 2, 3], terminales: [1] };
}

async function verificarHistorial(pool, hasta = VERSION_VIGENTE) {
    const { rows } = await pool.query('SELECT version, applied_at FROM schema_migrations ORDER BY version');
    assert.deepEqual(rows.map(({ version }) => version), Array.from({ length: hasta }, (_, i) => i + 1));
    assert.ok(rows.every(({ applied_at }) => applied_at instanceof Date));
    return rows;
}

async function prepararVersion(pool, version) {
    assert.equal(await crearEsquemaDePrueba(pool, version), version);
    return verificarHistorial(pool, version);
}

async function actualizar(pool, historial) {
    assert.equal(await ejecutarMigracionesEnPool(pool), VERSION_VIGENTE);
    const completo = await verificarHistorial(pool);
    assert.deepEqual(completo.slice(0, historial.length), historial);
}

async function insertarCompra(pool) {
    const { rows: [insumo] } = await pool.query(`
        INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad)
        VALUES ('Papel', 'unidades', 8, 2.50) RETURNING id
    `);
    const { rows: [compra] } = await pool.query(`
        INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, stock_resultante, costo_unitario,
            costo_promedio_resultante, monto_total_compra, con_factura, nro_factura_compra)
        VALUES ($1, 'compra', 8, 8, 2.50, 2.50, 20, 1, 'C-13') RETURNING *
    `, [insumo.id]);
    return compra;
}

async function abrirCaja(pool, facturacion = true) {
    await pool.query(`
        INSERT INTO configuracion_negocio (id, nombre_negocio, regimen_tributario, emite_factura)
        VALUES (1, 'Papelería de prueba', 'regimen_general', $1)
    `, [Number(facturacion)]);
    const { rows: [usuario] } = await pool.query(`
        INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Operador', 'operador', '', 'user') RETURNING id
    `, [randomUUID()]);
    await pool.query("INSERT INTO cajas_fisicas (nombre) VALUES ('Principal')");
    const { rows: [caja] } = await pool.query(`
        INSERT INTO cajas (usuario_id, monto_inicial) VALUES ($1, 0) RETURNING id, usuario_id
    `, [usuario.id]);
    return caja;
}

async function insertarSolicitud(pool, version) {
    const caja = await abrirCaja(pool);
    const offline = version === 13;
    const { rows: [venta] } = await pool.query(`
        INSERT INTO movimientos (caja_id, usuario_id, tipo, monto, metodo_pago, tipo_comprobante, clave_venta
            ${offline ? ', origen_offline, sincronizado_en' : ''})
        VALUES ($1, $2, 'ingreso', 20, 'efectivo', 'factura', $3
            ${offline ? ", TRUE, '2026-01-02 11:00:00-04'" : ''})
        RETURNING *
    `, [caja.id, caja.usuario_id, randomUUID()]);
    const { rows: [solicitud] } = await pool.query(`
        INSERT INTO solicitudes_fiscales (movimiento_id, proveedor, idempotencia, estado)
        VALUES ($1, 'prueba', $2, 'incierta') RETURNING *
    `, [venta.id, randomUUID()]);
    const { rows: [intento] } = await pool.query(`
        INSERT INTO intentos_fiscales (solicitud_id, operacion, idempotencia, resultado)
        VALUES ($1, 'emision', $2, 'incierto') RETURNING *
    `, [solicitud.id, solicitud.idempotencia]);
    return { venta, solicitud, intento };
}

module.exports = {
    negocioDeSedes,
    VERSION_VIGENTE, verificarHistorial, prepararVersion, actualizar, insertarCompra, abrirCaja, insertarSolicitud
};
