const { getQuery, allQuery, runQuery, enTransaccion, redondear2 } = require('../repositories/db');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { crearFacturaBo } = require('./facturabo.adapter');
const { confirmarFacturaEmitida } = require('../repositories/ventas.repo');
const { randomUUID } = require('node:crypto');

function credencialesTenant() {
    const { tenantId, tenant } = exigirContextoTenant();
    let mapa;
    try { mapa = JSON.parse(process.env.FACTURABO_TENANTS_JSON || '{}'); }
    catch { throw new Error('Configuración de credenciales fiscales inválida.'); }
    const entrada = mapa[tenantId] || (tenant?.slug === 'cafeteria' && process.env.FACTURABO_SANDBOX_API_KEY &&
        permiteMockLocal({ entorno: 'sandbox' })
        ? { apiKey: process.env.FACTURABO_SANDBOX_API_KEY, entorno: 'sandbox' }
        : null);
    if (!entrada || !entrada.apiKey || !['sandbox', 'produccion'].includes(entrada.entorno)) return null;
    if (entrada.entorno === 'produccion' && entrada.pilotoValidado !== true) return null;
    return entrada;
}

function permiteMockLocal(credenciales) {
    if (process.env.FACTURABO_MOCK_LOCAL_ENABLED !== '1' || credenciales.entorno !== 'sandbox' ||
        String(process.env.TENANT_HOST_SUFFIX || '').toLowerCase() !== 'localhost') return false;
    try {
        const host = new URL(process.env.CONTROL_DATABASE_URL).hostname.toLowerCase();
        return host === 'localhost' || host === '127.0.0.1';
    } catch { return false; }
}

function construirFactura(venta, lineas, config) {
    if (!['NIT', 'CI'].includes(venta.cliente_tipo_documento)) {
        throw new Error('La identificación excepcional exige validación escrita del proveedor y SIAT piloto.');
    }
    const documento = String(venta.cliente_nit_ci || '').trim();
    if (!documento || ['0', '99001', 'S/N'].includes(documento.toUpperCase())) {
        throw new Error('El comprador requiere un NIT o CI real.');
    }
    if (!lineas.length || lineas.some((linea) => !linea.codigo_sin || !linea.unidad_medida_sin || !linea.codigo_producto_fiscal
        || !Number.isFinite(Number(linea.cantidad)) || Number(linea.cantidad) <= 0
        || Math.abs(Number(linea.cantidad) - redondear2(Number(linea.cantidad))) > 0.00001
        || Math.abs(Number(linea.subtotal) - redondear2(Number(linea.cantidad) * Number(linea.precio_unitario))) > 0.01)) {
        throw new Error('Configure código de producto, código SIN y unidad SIN de cada producto vendido.');
    }
    if (!['efectivo', 'qr'].includes(venta.metodo_pago)) {
        throw new Error('El método de pago fiscal de esta venta requiere homologación con el proveedor.');
    }
    const suma = redondear2(lineas.reduce((total, linea) => total + Number(linea.subtotal), 0) - Number(venta.descuento_total || 0));
    if (Math.abs(suma - Number(venta.monto)) > 0.01) {
        throw new Error('El detalle fiscal no concilia con el total de la venta.');
    }
    return {
        emisor: { sucursal: config.sucursal_fiscal, punto_venta: config.punto_venta_fiscal,
            actividad_economica: config.actividad_economica_sin },
        cliente: { tipo_documento: venta.cliente_tipo_documento === 'CI' ? 1 : 5,
            numero_documento: documento, razon_social: venta.cliente_razon_social || documento,
            ...(venta.cliente_complemento ? { complemento: venta.cliente_complemento } : {}),
            ...(venta.cliente_correo ? { correo: venta.cliente_correo } : {}) },
        metodo_pago: venta.metodo_pago === 'efectivo' ? 1 : 7,
        descuento_adicional: Number(venta.descuento_total || 0),
        items: lineas.map((linea) => ({
            codigo_producto: linea.codigo_producto_fiscal,
            codigo_sin: linea.codigo_sin,
            descripcion: linea.nombre,
            cantidad: Number(linea.cantidad),
            unidad_medida: linea.unidad_medida_sin,
            precio_unitario: Number(linea.precio_unitario)
        }))
    };
}

async function obtenerSolicitud(movimientoId) {
    return getQuery(`SELECT s.*, m.monto, m.iva_monto, m.iva_modo, m.estado AS estado_venta,
        m.metodo_pago, m.descuento_total, m.cliente_tipo_documento, m.cliente_nit_ci,
        m.cliente_razon_social, m.cliente_complemento, m.cliente_correo
        FROM solicitudes_fiscales s JOIN movimientos m ON m.id = s.movimiento_id
        WHERE s.movimiento_id = $1`, [movimientoId]);
}

async function registrarResultado(solicitudId, intentoId, estado, detalle, http = null) {
    await enTransaccion(async () => {
        await runQuery(`UPDATE solicitudes_fiscales SET estado = $2, ultimo_error = $3,
            bloqueo_hasta = NULL, actualizado_en = now() WHERE id = $1`, [solicitudId, estado, detalle]);
        await runQuery(`UPDATE intentos_fiscales SET resultado = $2, detalle = $3,
            codigo_http = $4, terminado_en = now() WHERE id = $1`,
        [intentoId, estado === 'rechazada' ? 'rechazado' : 'incierto', detalle, http]);
    });
}

async function procesarSolicitudFiscal(movimientoId) {
    const config = await getQuery('SELECT * FROM configuracion_negocio WHERE id = 1');
    if (!config || Number(config.emite_factura) !== 1 || config.regimen_tributario !== 'regimen_general') {
        return { estado: 'sin_facturacion' };
    }
    const solicitud = await obtenerSolicitud(movimientoId);
    if (!solicitud) throw new Error('Solicitud fiscal inexistente.');
    if (['emitida', 'anulada', 'simulada', 'simulada_anulada'].includes(solicitud.estado)) {
        return { estado: solicitud.estado, urlComprobante: solicitud.url_comprobante || null };
    }
    if (solicitud.proveedor === 'historico') return { estado: 'pendiente', motivo: 'Requiere conciliación histórica.' };
    if (solicitud.estado_venta !== 'completado') return { estado: solicitud.estado, motivo: 'Venta interna anulada.' };
    if (!config.proveedor_fiscal_habilitado || !config.modalidad_fiscal_autorizada || config.proveedor_fiscal !== 'facturabo') {
        return { estado: 'pendiente', motivo: 'Proveedor fiscal sin habilitación.' };
    }
    const credenciales = credencialesTenant();
    if (!credenciales) return { estado: 'pendiente', motivo: 'Falta clave propia o validación piloto del negocio.' };
    if (!config.nit_negocio || !config.actividad_economica_sin) {
        return { estado: 'pendiente', motivo: 'Configuración fiscal incompleta.' };
    }
    if (solicitud.iva_modo !== 'incluido' || config.iva_modo !== 'incluido') {
        return { estado: 'pendiente', motivo: 'IVA separado requiere vigencia reglamentaria y contrato homologado.' };
    }

    const lineas = await allQuery(`SELECT d.cantidad, d.precio_unitario, d.subtotal, p.nombre,
        p.codigo_producto_fiscal, p.codigo_sin, p.unidad_medida_sin
        FROM detalle_movimientos d JOIN productos p ON p.id = d.producto_id
        WHERE d.movimiento_id = $1 ORDER BY d.id`, [movimientoId]);
    let factura;
    try { factura = construirFactura(solicitud, lineas, config); }
    catch (error) { return { estado: 'pendiente', motivo: error.message }; }

    const proveedor = crearFacturaBo(credenciales);
    const cuenta = await proveedor.cuenta().catch(() => null);
    const nitCuenta = String(cuenta?.datos?.nit || cuenta?.datos?.nit_empresa || '').trim();
    if (!cuenta?.ok || !nitCuenta || nitCuenta !== String(config.nit_negocio).trim()) {
        return { estado: 'pendiente', motivo: 'La cuenta del proveedor no confirmó el NIT del negocio.' };
    }
    const simulacion = cuenta.datos.entorno === 'mock' && cuenta.datos.es_prueba === true && permiteMockLocal(credenciales);
    if ((cuenta.datos.entorno === 'mock' && !simulacion) ||
        (credenciales.entorno === 'produccion' && cuenta.datos.es_prueba)) {
        return { estado: 'pendiente', motivo: 'La cuenta del proveedor no está conectada al SIAT piloto o real.' };
    }

    const intento = await enTransaccion(async () => {
        const reclamo = await getQuery(`UPDATE solicitudes_fiscales SET estado = 'incierta',
            bloqueo_hasta = now() + interval '60 seconds', ultimo_intento = now(), actualizado_en = now()
            WHERE id = $1 AND estado IN ('pendiente', 'incierta', 'rechazada')
              AND (bloqueo_hasta IS NULL OR bloqueo_hasta < now())
            RETURNING id, estado, idempotencia, cuf, ultimo_intento`, [solicitud.id]);
        if (!reclamo) return null;
        const creado = await getQuery(`INSERT INTO intentos_fiscales
            (solicitud_id, operacion, idempotencia, resultado)
            VALUES ($1, 'emitir', $2, 'iniciado') RETURNING id`, [solicitud.id, solicitud.idempotencia]);
        return creado.id;
    });
    if (!intento) return { estado: 'incierta', motivo: 'Otra emisión está en curso.' };

    // Un timeout previo puede haber emitido la factura. Consultar antes de repetir.
    if (solicitud.estado === 'incierta' || solicitud.estado === 'rechazada') {
        if (solicitud.cuf) {
            const consultaCuf = await proveedor.consultar(solicitud.cuf).catch(() => null);
            if (consultaCuf?.ok) return simulacion
                ? guardarSimulacion(solicitud, intento, consultaCuf)
                : guardarEmision(solicitud, intento, consultaCuf, nitCuenta);
        }
        const historial = await proveedor.historial().catch(() => null);
        const lista = Array.isArray(historial?.datos) ? historial.datos : historial?.datos?.facturas || [];
        const encontrada = lista.find((item) => item.idempotency_key === solicitud.idempotencia ||
            item.idempotencia === solicitud.idempotencia);
        if (encontrada?.cuf) {
            const consulta = await proveedor.consultar(encontrada.cuf).catch(() => null);
            if (consulta?.ok) return simulacion
                ? guardarSimulacion(solicitud, intento, consulta)
                : guardarEmision(solicitud, intento, consulta, nitCuenta);
        }
        if (!historial?.ok || Date.now() - new Date(solicitud.ultimo_intento).getTime() > 29 * 86400000) {
            await registrarResultado(solicitud.id, intento, 'incierta', 'Conciliación requerida antes de reemitir.');
            return { estado: 'incierta', motivo: 'Conciliación requerida antes de reemitir.' };
        }
    }

    let respuesta;
    try { respuesta = await proveedor.emitir(factura, solicitud.idempotencia); }
    catch { respuesta = null; }
    if (!respuesta || respuesta.http === 409 || respuesta.http >= 500) {
        await registrarResultado(solicitud.id, intento, 'incierta', 'Resultado externo incierto; consultar antes de reintentar.', respuesta?.http);
        return { estado: 'incierta' };
    }
    if (!respuesta.ok) {
        await registrarResultado(solicitud.id, intento, 'rechazada', respuesta.error, respuesta.http);
        return { estado: 'rechazada', motivo: respuesta.error };
    }
    const detalle = await proveedor.consultar(respuesta.datos?.cuf).catch(() => null);
    const completa = detalle?.ok ? { ...respuesta, datos: { ...respuesta.datos, ...detalle.datos } } : respuesta;
    return simulacion
        ? guardarSimulacion(solicitud, intento, completa)
        : guardarEmision(solicitud, intento, completa, nitCuenta);
}

async function guardarSimulacion(solicitud, intentoId, respuesta) {
    const dato = respuesta.datos || {};
    const cuf = String(dato.cuf || '').trim();
    const numero = String(dato.numero_factura || '').trim();
    const monto = Number(dato.monto_total);
    if (dato.estado !== 'EMITIDA' || !cuf || !numero || !Number.isFinite(monto) ||
        Math.abs(monto - Number(solicitud.monto)) > 0.01) {
        await registrarResultado(solicitud.id, intentoId, 'incierta', 'Respuesta mock incompleta o importe distinto.', respuesta.http);
        return { estado: 'incierta', motivo: 'La simulación requiere conciliación.' };
    }
    const ivaDato = dato.iva_monto ?? dato.monto_iva;
    const iva = ivaDato == null ? null : Number(ivaDato);
    await enTransaccion(async () => {
        await runQuery(`UPDATE solicitudes_fiscales SET estado = 'simulada',
            estado_proveedor = 'EMITIDA_MOCK', proveedor_documento_id = $2,
            cuf = $3, numero_fiscal = $4, fecha_emision = $5,
            url_comprobante = $6, monto_proveedor = $7, iva_proveedor = $8,
            iva_diferencia = $9, ultimo_error = NULL, bloqueo_hasta = NULL,
            actualizado_en = now() WHERE id = $1`,
        [solicitud.id, dato.id == null ? null : String(dato.id), cuf, numero,
            dato.fecha_emision || null, dato.url_publica || dato.url_pdf || null,
            monto, Number.isFinite(iva) ? iva : null,
            Number.isFinite(iva) ? redondear2(iva - Number(solicitud.iva_monto)) : null]);
        await runQuery(`UPDATE intentos_fiscales SET resultado = 'confirmado', codigo_http = $2,
            detalle = 'Simulación mock; sin valor fiscal', terminado_en = now() WHERE id = $1`,
        [intentoId, respuesta.http]);
    });
    return { estado: 'simulada', numeroFiscal: numero, urlComprobante: dato.url_publica || dato.url_pdf || null,
        motivo: 'Documento de prueba del sandbox; no es factura fiscal.' };
}

async function guardarEmision(solicitud, intentoId, respuesta, nitCuenta) {
    const dato = respuesta.datos || {};
    const cuf = String(dato.cuf || '').trim();
    const numero = String(dato.numero_factura || '').trim();
    const fecha = dato.fecha_emision;
    const nit = String(dato.nit_emisor || dato.emisor?.nit || nitCuenta || '').trim();
    const sucursal = dato.emisor?.sucursal ?? dato.sucursal;
    const punto = dato.emisor?.punto_venta ?? dato.punto_venta;
    const ambito = nit && sucursal != null && punto != null ? `${nit}:${sucursal}:${punto}` : '';
    const monto = Number(dato.monto_total);
    const ivaDato = dato.iva_monto ?? dato.monto_iva ??
        (dato.monto_total_sujeto_iva != null ? redondear2(Number(dato.monto_total_sujeto_iva) * 0.13) : null);
    const iva = ivaDato == null ? null : Number(ivaDato);
    if (dato.estado !== 'EMITIDA' || !cuf || !numero || !ambito || !fecha ||
        !Number.isFinite(monto) || Math.abs(monto - Number(solicitud.monto)) > 0.01 ||
        (iva !== null && !Number.isFinite(iva))) {
        await enTransaccion(async () => {
            await runQuery(`UPDATE solicitudes_fiscales SET cuf = COALESCE(NULLIF($2, ''), cuf),
                numero_fiscal = COALESCE(NULLIF($3, ''), numero_fiscal),
                fiscal_ambito = COALESCE(NULLIF($4, ''), fiscal_ambito),
                estado_proveedor = $5, url_comprobante = COALESCE($6, url_comprobante),
                monto_proveedor = $7, iva_proveedor = $8, actualizado_en = now()
                WHERE id = $1`, [solicitud.id, cuf, numero, ambito, dato.estado || null,
                dato.url_publica || dato.url_pdf || null, Number.isFinite(monto) ? monto : null,
                Number.isFinite(iva) ? iva : null]);
        });
        await registrarResultado(solicitud.id, intentoId, 'incierta', 'Respuesta incompleta o importe distinto: requiere conciliación.', respuesta.http);
        return { estado: 'incierta' };
    }
    await enTransaccion(async () => {
        await confirmarFacturaEmitida(solicitud.movimiento_id,
            { fiscalAmbito: ambito, nroFactura: numero, cufAutorizacion: cuf });
        await runQuery(`UPDATE solicitudes_fiscales SET estado = 'emitida', proveedor_documento_id = $2,
            estado_proveedor = $3, cuf = $4, numero_fiscal = $5, fiscal_ambito = $6,
            fecha_emision = $7, url_comprobante = $8, monto_proveedor = $9,
            iva_proveedor = $10, iva_diferencia = $11, ultimo_error = NULL,
            bloqueo_hasta = NULL, actualizado_en = now() WHERE id = $1`,
        [solicitud.id, String(dato.id || ''), dato.estado, cuf, numero, ambito, fecha,
            dato.url_publica || dato.url_pdf || null, monto, iva,
            iva == null ? null : redondear2(iva - Number(solicitud.iva_monto))]);
        await runQuery(`UPDATE intentos_fiscales SET resultado = 'confirmado', codigo_http = $2,
            terminado_en = now() WHERE id = $1`, [intentoId, respuesta.http]);
    });
    return { estado: 'emitida', cuf, numeroFiscal: numero, urlComprobante: dato.url_publica || dato.url_pdf || null };
}

async function anularFacturaFiscal(movimientoId, motivo) {
    const codigo = Number(motivo);
    if (![1, 2, 3, 4].includes(codigo)) throw new Error('Motivo de anulación fiscal inválido.');
    const config = await getQuery('SELECT * FROM configuracion_negocio WHERE id = 1');
    const solicitud = await obtenerSolicitud(movimientoId);
    if (!solicitud || solicitud.estado !== 'emitida' || !solicitud.cuf) {
        throw new Error('Solo una factura fiscal emitida puede anularse.');
    }
    if (!config?.proveedor_fiscal_habilitado || config.proveedor_fiscal !== 'facturabo') {
        throw new Error('El proveedor fiscal no está habilitado.');
    }
    const credenciales = credencialesTenant();
    if (!credenciales) throw new Error('Falta la clave fiscal propia del negocio.');
    const proveedor = crearFacturaBo(credenciales);
    const ajuste = await enTransaccion(async () => {
        const existente = await getQuery(`SELECT * FROM ajustes_fiscales
            WHERE solicitud_id = $1 AND tipo = 'anulacion' AND estado IN ('pendiente', 'incierta', 'emitida')
            ORDER BY id DESC LIMIT 1 FOR UPDATE`, [solicitud.id]);
        if (existente) return existente;
        return getQuery(`INSERT INTO ajustes_fiscales (solicitud_id, tipo, idempotencia, motivo)
            VALUES ($1, 'anulacion', $2, $3) RETURNING *`, [solicitud.id, randomUUID(), String(codigo)]);
    });
    if (ajuste.estado === 'emitida') return { estado: 'anulada' };
    if (ajuste.estado === 'incierta') {
        const consulta = await proveedor.consultar(solicitud.cuf).catch(() => null);
        if (consulta?.ok && consulta.datos?.estado === 'ANULADA') {
            await enTransaccion(async () => {
                await runQuery(`UPDATE ajustes_fiscales SET estado = 'emitida', actualizado_en = now()
                    WHERE id = $1`, [ajuste.id]);
                await runQuery(`UPDATE solicitudes_fiscales SET estado = 'anulada', estado_proveedor = 'ANULADA',
                    actualizado_en = now() WHERE id = $1`, [solicitud.id]);
            });
            return { estado: 'anulada' };
        }
        return { estado: 'incierta', motivo: 'La anulación requiere conciliación con el proveedor.' };
    }
    const reclamo = await enTransaccion(() => getQuery(`UPDATE ajustes_fiscales
        SET estado = 'incierta', actualizado_en = now()
        WHERE id = $1 AND estado = 'pendiente' RETURNING id`, [ajuste.id]));
    if (!reclamo) return { estado: 'incierta', motivo: 'Otra anulación está en curso.' };
    const respuesta = await proveedor.anular(solicitud.cuf, codigo, ajuste.idempotencia).catch(() => null);
    if (!respuesta?.ok) return { estado: 'incierta', motivo: 'Consultar la anulación antes de reintentar.' };
    const consulta = await proveedor.consultar(solicitud.cuf).catch(() => null);
    if (!consulta?.ok || consulta.datos?.estado !== 'ANULADA') {
        return { estado: 'incierta', motivo: 'Anulación enviada; confirmación pendiente.' };
    }
    await enTransaccion(async () => {
        await runQuery(`UPDATE ajustes_fiscales SET estado = 'emitida', actualizado_en = now()
            WHERE id = $1`, [ajuste.id]);
        await runQuery(`UPDATE solicitudes_fiscales SET estado = 'anulada', estado_proveedor = 'ANULADA',
            actualizado_en = now() WHERE id = $1`, [solicitud.id]);
    });
    return { estado: 'anulada' };
}

module.exports = { procesarSolicitudFiscal, anularFacturaFiscal, construirFactura };
