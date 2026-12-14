const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres } = require('./postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../database/migraciones-tenant');

test('v10 y v11 migran dos negocios una vez y protegen los registros históricos', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async () => {
    await conBasesPostgres(['a', 'b'], async ({ a, b }) => {
        for (const pool of [a, b]) {
            assert.equal(await ejecutarMigracionesEnPool(pool), 14);
            assert.equal(await ejecutarMigracionesEnPool(pool), 14);
            const { rows: versiones } = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
            assert.deepEqual(versiones.map(({ version }) => version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

            const { rows: [usuario] } = await pool.query(`
                INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
                VALUES ($1, 'Auditor', 'auditor', 'hash', 'admin') RETURNING id
            `, [randomUUID()]);
            const { rows: [estacion] } = await pool.query(`
                INSERT INTO cajas_fisicas (nombre) VALUES ('Estación de prueba') RETURNING id
            `);
            const { rows: [caja] } = await pool.query(`
                INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, $2, 10) RETURNING id
            `, [usuario.id, estacion.id]);
            const { rows: [venta] } = await pool.query(`
                INSERT INTO movimientos (caja_id, usuario_id, tipo, monto, metodo_pago,
                    tipo_comprobante, cliente_tipo_documento, cliente_nit_ci, descripcion)
                VALUES ($1, $2, 'ingreso', 10, 'efectivo', 'factura', 'CI', '1234567', 'Texto original')
                RETURNING id, nro_recibo_interno
            `, [caja.id, usuario.id]);
            assert.ok(venta.nro_recibo_interno);
            const { rows: [pago] } = await pool.query(`
                INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
                VALUES ($1, 'efectivo', 10) RETURNING id
            `, [venta.id]);

            await assert.rejects(pool.query('UPDATE movimientos SET monto = 11 WHERE id = $1', [venta.id]), /anulación auditada/);
            await assert.rejects(pool.query('DELETE FROM movimientos_pagos WHERE id = $1', [pago.id]), /registros históricos/);
            await pool.query(`
                UPDATE movimientos SET estado = 'anulado', anulado_por = $1,
                    fecha_anulacion = CURRENT_TIMESTAMP, motivo_anulacion = 'Prueba de anulación',
                    descripcion = 'Texto antiguo modificado por v9'
                WHERE id = $2
            `, [usuario.id, venta.id]);
            const { rows: [anulada] } = await pool.query('SELECT descripcion FROM movimientos WHERE id = $1', [venta.id]);
            assert.equal(anulada.descripcion, 'Texto original');

            await pool.query(`
                UPDATE cajas SET estado = 'cerrada', efectivo_esperado = 10, efectivo_real = 10,
                    qr_real = 0, diferencia_efectivo = 0, diferencia_qr = 0,
                    fecha_cierre = CURRENT_TIMESTAMP WHERE id = $1
            `, [caja.id]);
            await pool.query(`
                UPDATE cajas SET estado = 'abierta', veces_reabierta = 1,
                    historial_reaperturas = 'Revisión de prueba', efectivo_esperado = NULL,
                    efectivo_real = NULL, diferencia_efectivo = NULL, qr_esperado = 0,
                    qr_real = NULL, diferencia_qr = NULL, fecha_cierre = NULL WHERE id = $1
            `, [caja.id]);
            const { rows: eventos } = await pool.query(`
                SELECT entidad, evento, antes, despues FROM eventos_auditoria ORDER BY id
            `);
            assert.deepEqual(eventos.map(({ evento }) => evento), ['anulacion', 'cierre', 'reapertura']);
            assert.equal(eventos[0].antes.descripcion, 'Texto original');
            assert.equal(eventos[1].despues.estado, 'cerrada');
            assert.equal(eventos[2].despues.estado, 'abierta');
            await assert.rejects(pool.query('DELETE FROM eventos_auditoria'), /inmutable/);
        }
        assert.equal((await a.query('SELECT count(*)::int AS total FROM movimientos')).rows[0].total, 1);
        assert.equal((await b.query('SELECT count(*)::int AS total FROM movimientos')).rows[0].total, 1);
    });
});
