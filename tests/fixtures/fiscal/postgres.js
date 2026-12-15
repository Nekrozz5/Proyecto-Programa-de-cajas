const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { conBasesPostgres, contextoOperativo } = require('../../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../../database/migraciones-tenant');
const { ejecutarConContextoTenant } = require('../../../server/repositories/db');
const { registrarVentaCompleta, anularMovimientoConPermiso } = require('../../../server/repositories/ventas.repo');
const { procesarSolicitudFiscal, anularFacturaFiscal } = require('../../../server/fiscal/emision');
const { bloquearRed, dobleHttp, cuenta, emitir, consulta, exito } = require('./http');

const nit = 'NIT-PRUEBA-A';
const documento = {
    estado: 'EMITIDA', cuf: 'CUF-PRUEBA', numero_factura: '701', fecha_emision: '2026-01-04T12:00:00Z',
    nit_emisor: nit, sucursal: 0, punto_venta: 2, monto_total: '10.00', iva_monto: '1.30',
    url_publica: 'https://example.invalid/701'
};
const cuentaOk = [cuenta, exito({ nit })];
const emisionOk = [cuentaOk, [emitir, exito({ cuf: documento.cuf }, 201)], [consulta, exito(documento)]];

function casoFiscal(nombre, opciones, probar) {
    test(nombre, { skip: !process.env.POSTGRES_TEST_URL && 'Se requiere POSTGRES_TEST_URL' }, async (t) => {
        bloquearRed(t);
        const entorno = {
            FACTURABO_TENANTS_JSON: '{}', FACTURABO_SANDBOX_API_KEY: '',
            FACTURABO_MOCK_LOCAL_ENABLED: opciones.mock ? '1' : '0', TENANT_HOST_SUFFIX: 'localhost'
        };
        for (const [clave, valor] of Object.entries(entorno)) {
            const previo = process.env[clave];
            process.env[clave] = valor;
            t.after(() => {
                if (previo === undefined) delete process.env[clave];
                else process.env[clave] = previo;
            });
        }
        await conBasesPostgres(opciones.dosNegocios ? ['a', 'b'] : ['a'], async ({ a, b }) => {
            // Solo se lee el hostname para la excepción mock. Los pools usan las bases del fixture.
            if (opciones.mock) process.env.CONTROL_DATABASE_URL = 'postgresql://localhost/solo_prueba';
            const negocio = await preparar(t, a, 'a', opciones);
            const otro = b && await preparar(t, b, 'b', { nit: 'NIT-PRUEBA-B' });
            await probar(t, negocio, otro);
        });
    });
}

async function preparar(t, pool, slug, opciones) {
    await ejecutarMigracionesEnPool(pool);
    const contexto = contextoOperativo(pool, slug);
    const ejecutar = (fn) => ejecutarConContextoTenant(contexto, fn);
    const apiKey = randomUUID();
    if (!opciones.sinClave) {
        const mapa = JSON.parse(process.env.FACTURABO_TENANTS_JSON);
        mapa[contexto.tenantId] = { apiKey, entorno: 'sandbox' };
        process.env.FACTURABO_TENANTS_JSON = JSON.stringify(mapa);
    }
    const emisor = opciones.nit || nit;
    await pool.query(`INSERT INTO configuracion_negocio
        (id, regimen_tributario, emite_factura, nit_negocio, proveedor_fiscal, proveedor_fiscal_habilitado,
         modalidad_fiscal_autorizada, actividad_economica_sin, sucursal_fiscal, punto_venta_fiscal)
        VALUES (1, 'regimen_general', $1, $2, 'facturabo', $3, true, $4, 0, 2)`,
    [opciones.recibo ? 0 : 1, emisor, !opciones.deshabilitado, opciones.incompleta ? null : 'ACT-PRUEBA']);
    const { rows: [usuario] } = await pool.query(`INSERT INTO usuarios
        (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
        VALUES ($1, 'Prueba fiscal', 'prueba', $2, 'admin') RETURNING id`, [contexto.tenantId, randomUUID()]);
    const { rows: [estacion] } = await pool.query("INSERT INTO cajas_fisicas (nombre) VALUES ('Prueba') RETURNING id");
    const { rows: [caja] } = await pool.query(`INSERT INTO cajas
        (usuario_id, caja_fisica_id, monto_inicial) VALUES ($1, $2, 0) RETURNING id`, [usuario.id, estacion.id]);
    const { rows: [producto] } = await pool.query(`INSERT INTO productos
        (nombre, precio, costo, tipo_inventario, codigo_producto_fiscal, codigo_sin, unidad_medida_sin)
        VALUES ('Servicio sintético', 10, 0, 'libre', 'PR-1', 101, 41) RETURNING id`);
    const claveVenta = randomUUID();
    const { movimientoId } = await ejecutar(() => registrarVentaCompleta({
        cajaId: caja.id, usuarioId: usuario.id, items: [{ productoId: producto.id, cantidad: 1 }],
        metodoPago: opciones.mixto ? 'mixto' : 'efectivo', montoRecibido: opciones.mixto ? 4 : 10,
        opcionesExtra: {
            claveVenta, tipoComprobante: opciones.recibo ? 'recibo' : 'factura',
            clienteTipoDocumento: 'CI', clienteNitCi: 'CI-PRUEBA',
            ...(opciones.mixto && { montoEfectivo: 4, montoQr: 6 }), ...opciones.comprador
        }
    }));
    const { rows: [solicitud] } = await pool.query('SELECT id, idempotencia FROM solicitudes_fiscales');
    const clave = solicitud?.idempotencia;
    if (!opciones.recibo) {
        assert.ok(clave);
        assert.notEqual(clave, claveVenta);
    }

    async function verificar(estado, intentos = [], estadoVenta = 'completado') {
        const { rows: ventas } = await pool.query(`SELECT id, clave_venta, estado, fiscal_ambito, nro_factura,
            cuf_autorizacion FROM movimientos`);
        const confirmada = ['emitida', 'anulada'].includes(estado);
        const identidad = confirmada
            ? { fiscal_ambito: emisor + ':0:2', nro_factura: '701', cuf_autorizacion: 'CUF-PRUEBA' }
            : { fiscal_ambito: null, nro_factura: null, cuf_autorizacion: '' };
        assert.deepEqual(ventas, [{ id: movimientoId, clave_venta: claveVenta, estado: estadoVenta, ...identidad }]);
        const { rows } = await pool.query('SELECT * FROM solicitudes_fiscales');
        assert.equal(rows.length, estado === 'sin_facturacion' ? 0 : 1);
        if (rows.length) {
            assert.equal(rows[0].id, solicitud.id);
            assert.equal(rows[0].movimiento_id, movimientoId);
            assert.equal(rows[0].estado, estado);
            assert.equal(rows[0].idempotencia, clave);
            assert.equal(rows[0].bloqueo_hasta, null);
        }
        const { rows: registrados } = await pool.query(`SELECT solicitud_id, operacion, idempotencia, resultado,
            codigo_http, terminado_en IS NOT NULL AS terminado FROM intentos_fiscales ORDER BY id`);
        assert.deepEqual(registrados, intentos.map(([resultado, codigo_http]) => ({
            solicitud_id: solicitud.id, operacion: 'emitir', idempotencia: clave, resultado, codigo_http, terminado: true
        })));
        const auditoria = await pool.query("SELECT id FROM eventos_auditoria WHERE evento = 'confirmacion_fiscal'");
        assert.equal(auditoria.rowCount, confirmada ? 1 : 0);
        return rows[0];
    }

    function simular(pasos) {
        const { fetchImpl, llamadas } = dobleHttp(t, apiKey, pasos);
        t.after(() => {
            for (const [i, [ruta]] of pasos.entries()) {
                if (ruta === emitir) assert.equal(llamadas[i]?.headers['X-Idempotency-Key'], clave);
            }
        });
        return {
            llamadas,
            procesar: () => ejecutar(() => procesarSolicitudFiscal(movimientoId, { fetchImpl })),
            anular: (motivo) => ejecutar(() => anularFacturaFiscal(movimientoId, motivo, { fetchImpl }))
        };
    }
    return {
        pool, clave, movimientoId, verificar, simular,
        anularVenta: () => ejecutar(() => anularMovimientoConPermiso(usuario.id, movimientoId, 'Prueba interna'))
    };
}

module.exports = { casoFiscal, nit, documento, cuentaOk, emisionOk };
