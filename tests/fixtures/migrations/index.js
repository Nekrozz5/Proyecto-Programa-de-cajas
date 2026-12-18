const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { crearEsquemaDePrueba, ejecutarMigracionesEnPool } = require('../../../database/migraciones-tenant');

const VERSION_VIGENTE = 24;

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
    VERSION_VIGENTE, verificarHistorial, prepararVersion, actualizar, insertarCompra, abrirCaja, insertarSolicitud
};
