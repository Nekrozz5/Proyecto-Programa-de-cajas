const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const ExcelJS = require('exceljs');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const reportes = require('../../server/repositories/reportes.repo');

const fechaBolivia = () => new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());

async function leerHoja(buffer, nombre) {
    const libro = new ExcelJS.Workbook();
    await libro.xlsx.load(buffer);
    return libro.getWorksheet(nombre).getRows(1, libro.getWorksheet(nombre).rowCount)
        .map((fila) => fila.values.slice(1));
}

test('una factura vinculada se cuenta una vez y los datos faltantes bloquean RCV', {
    skip: !process.env.POSTGRES_TEST_URL && 'Configura POSTGRES_TEST_URL con permiso CREATEDB'
}, async () => {
    await conBasesPostgres(['fase_c'], async ({ fase_c: pool }) => {
        await ejecutarMigracionesEnPool(pool);
        const tenantId = randomUUID();
        const fecha = fechaBolivia();
        await pool.query(`INSERT INTO configuracion_negocio (id, regimen_tributario, iva_porcentaje)
            VALUES (1, 'regimen_general', 13)`);
        const { rows: [usuario] } = await pool.query(`INSERT INTO usuarios
            (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, 'Contador', 'contador', 'hash', 'admin') RETURNING id`, [tenantId]);
        const { rows: [estacion] } = await pool.query(`INSERT INTO cajas_fisicas (nombre)
            VALUES ('Principal') RETURNING id`);
        const { rows: [caja] } = await pool.query(`INSERT INTO cajas
            (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, $2, 0) RETURNING id`,
        [usuario.id, estacion.id]);
        const { rows: [insumo] } = await pool.query(`INSERT INTO insumos (nombre, unidad_medida)
            VALUES ('Material', 'unidades') RETURNING id`);
        const { rows: [egreso] } = await pool.query(`INSERT INTO movimientos
            (caja_id, usuario_id, tipo, categoria_contable, monto, metodo_pago, tipo_comprobante,
             nro_factura, cuf_autorizacion, proveedor_nit_snapshot, proveedor_nombre_snapshot,
             fecha_factura, regimen_tributario, iva_porcentaje, iva_monto)
            VALUES ($1, $2, 'egreso', 'compra_insumo', 20, 'efectivo', 'factura',
                '200', 'CUF-200', '1234567', 'Proveedor Real', $3, 'regimen_general', 13, 2.6)
            RETURNING id`, [caja.id, usuario.id, fecha]);
        for (const importe of [8, 12]) {
            await pool.query(`INSERT INTO movimientos_insumos
                (insumo_id, movimiento_id, tipo, cantidad, costo_unitario, monto_total_compra,
                 proveedor_nombre, proveedor_nit, nro_factura_compra, nro_autorizacion_cuf,
                 con_factura, fecha_factura)
                VALUES ($1, $2, 'compra', 1, $3, $3, 'Proveedor Real', '1234567',
                    '200', 'CUF-200', 1, $4)`, [insumo.id, egreso.id, importe, fecha]);
        }
        await pool.query(`INSERT INTO movimientos_insumos
            (insumo_id, tipo, cantidad, costo_unitario, monto_total_compra,
             proveedor_nombre, proveedor_nit, nro_factura_compra, nro_autorizacion_cuf, con_factura)
            VALUES ($1, 'compra', 1, 10, 10, 'Proveedor Pendiente', NULL, '201', 'CUF-201', 1)`, [insumo.id]);

        await ejecutarConContextoTenant(contextoOperativo(pool, 'fase_c', tenantId), async () => {
            const compras = await reportes.obtenerComprasFacturadasRCV({ desde: fecha, hasta: fecha });
            assert.equal(compras.length, 2);
            const vinculada = compras.find((c) => c.nro_factura === '200');
            assert.equal(vinculada.origen, 'insumo');
            assert.equal(vinculada.importe_total_compra, 20);
            assert.equal(vinculada.credito_fiscal, 2.6);
            const pendientes = reportes.validarComprasRCV(compras);
            assert.equal(pendientes.length, 1);
            assert.match(pendientes[0].campos.join(','), /NIT del proveedor/);
            await assert.rejects(reportes.generarRCVComprasTXT({ desde: fecha, hasta: fecha }),
                (error) => error.status === 422 && error.pendientes.length === 1);
            await assert.rejects(reportes.generarRCVComprasExcel({ desde: fecha, hasta: fecha }),
                (error) => error.status === 422 && error.pendientes.length === 1);

            const excel = await reportes.generarReporteExcel(null, { desde: fecha, hasta: fecha });
            const resumen = await leerHoja(excel, 'Resumen Contable');
            assert.deepEqual(resumen.find((fila) => fila[0] === 'Crédito Fiscal IVA en Compras Facturadas de Inventario'),
                ['Crédito Fiscal IVA en Compras Facturadas de Inventario', 2.6]);
            const paquete = await reportes.generarPaqueteMensualExcel({ mes: fecha.slice(0, 7) });
            const rcvPaquete = await leerHoja(paquete, 'RCV Compras Validado');
            assert.equal(rcvPaquete.length, 2);
            assert.equal(rcvPaquete[1][7], 20);
            const csv = await reportes.generarReporteCSV(null, { desde: fecha, hasta: fecha });
            assert.match(csv, /^\uFEFFID_Movimiento;/);
            const [cabecera, ...filas] = csv.replace(/^\uFEFF/, '').trim().split('\r\n');
            assert.ok(filas.every((fila) => fila.split(';').length === cabecera.split(';').length));

            // Anular un pago interno no anula la factura que respaldó la compra.
            const { rows: [pagoAnulado] } = await pool.query(`INSERT INTO movimientos
                (caja_id, usuario_id, tipo, categoria_contable, monto, metodo_pago,
                 tipo_comprobante, estado, regimen_tributario, iva_porcentaje, iva_monto)
                VALUES ($1, $2, 'egreso', 'compra_insumo', 10, 'efectivo',
                    'recibo', 'anulado', 'regimen_general', 13, 1.3) RETURNING id`, [caja.id, usuario.id]);
            await pool.query(`INSERT INTO movimientos_insumos
                (insumo_id, movimiento_id, tipo, cantidad, costo_unitario, monto_total_compra,
                 proveedor_nombre, proveedor_nit, nro_factura_compra, nro_autorizacion_cuf,
                 con_factura, fecha_factura)
                VALUES ($1, $2, 'compra', 1, 10, 10, 'Proveedor Real', '1234567',
                    '202', 'CUF-202', 1, $3)`, [insumo.id, pagoAnulado.id, fecha]);
            const trasAnulacion = await reportes.obtenerComprasFacturadasRCV({ desde: fecha, hasta: fecha });
            assert.equal(trasAnulacion.find((c) => c.nro_factura === '202')?.importe_total_compra, 10);
        });
    });
});
