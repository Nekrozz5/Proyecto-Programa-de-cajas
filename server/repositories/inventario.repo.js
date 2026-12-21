/**
 * server/repositories/inventario.repo.js
 * Repositorio para la gestión de compras, mermas, control de stock y auditoría de insumos.
 * Cumple con NIC 2 (Costo Promedio Ponderado - CPP) y auditoría de integridad matemática.
 */

const {
    runQuery,
    getQuery,
    allQuery,
    enTransaccion,
    redondear2,
    numeroNoNegativo
} = require('./db');
const {
    recalcularCostoProductoPorReceta
} = require('./catalogo.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { sedeOperacion, exigirSedeUnica, denegar } = require('./sucursales.repo');
const { crearInsumoEnTransaccion } = require('./crear-insumo');
const { sincronizarAvisoStock } = require('./avisos.repo');
const { validarFormatoFechaYYYYMMDD } = require('../domain/fechas');
const { TIPOS_KARDEX } = require('../../lib/kardex');
const { bolivianosACentavos, centavosABolivianos } = require('../../lib/dinero');
const {
    validarCantidadBase, validarCostoInsumo, validarEnvases, sumarCantidades,
    calcularCantidadBase, calcularFactorBase, calcularCostoPromedioPonderado,
    valorarCantidad, valorarReversoCompra
} = require('../domain/costos');

const horaLocal = (columna) => `(${columna} AT TIME ZONE 'America/La_Paz')`;
const fechaLocal = (columna) => `${horaLocal(columna)}::date`;
const fechaHoraLocal = (columna) => `TO_CHAR(${horaLocal(columna)}, 'YYYY-MM-DD HH24:MI:SS')`;

async function crearInsumo(nombre, unidadMedida, stockInicial = 0, costoPorUnidad = 0, stockSeguridad = 0, tiempoEntregaDias = 1, fechaVencimiento = null, proveedor = null, usuarioId = null) {
    await exigirSedeUnica();
    return enTransaccion(() => crearInsumoEnTransaccion(exigirContextoTenant().client, {
        nombre, unidadMedida, stockInicial, costoPorUnidad, stockSeguridad,
        tiempoEntregaDias, fechaVencimiento, proveedor, usuarioId
    }));
}

async function obtenerInsumos() {
    await sedeOperacion(undefined, true);
    return await allQuery(`SELECT * FROM insumos WHERE activo = 1 ORDER BY nombre`);
}

async function recalcularCostosPorInsumo(insumoId) {
    // En el ensayo las recetas se valoran al cotizar con el CPP de la sede.
    if ((await sedeOperacion(undefined, true))?.operativa) return;
    const productos = await allQuery(
        'SELECT producto_id FROM recetas WHERE insumo_id = $1 ORDER BY producto_id', [insumoId]
    );
    for (const producto of productos) await recalcularCostoProductoPorReceta(producto.producto_id);
}

async function obtenerPresentacionesStock() {
    await sedeOperacion(undefined, true);
    return allQuery(`SELECT p.id, p.insumo_id, p.nombre, p.cantidad_base
                     FROM presentaciones_stock p
                     JOIN insumos i ON i.id = p.insumo_id AND i.activo = 1
                     WHERE p.activo = 1 ORDER BY i.nombre, p.nombre`);
}

// El saldo existente puede incluir déficits de sincronización offline.
function leerSaldo(valor, campo) {
    return validarCantidadBase(valor, campo, -Infinity);
}

// Leer los decimales antes del parser Number de db.js. Normalizar también la
// notación exponencial de costos pequeños si la columna es de punto flotante.
async function bloquearInsumo(insumoId) {
    const insumo = await getQuery(
        `SELECT id, nombre, unidad_medida, fecha_vencimiento, stock_seguridad, tiempo_entrega_dias,
                stock_actual::text AS stock_actual, costo_por_unidad::text::numeric::text AS costo_por_unidad
         FROM insumos WHERE id = $1 AND activo = 1 FOR NO KEY UPDATE`, [insumoId]
    );
    if (!insumo) throw new Error('Insumo no encontrado.');
    insumo.stock_actual = leerSaldo(insumo.stock_actual, 'El stock actual');
    insumo.costo_por_unidad = validarCostoInsumo(insumo.costo_por_unidad);
    return insumo;
}

// Se ejecuta dentro de la transacción de compra o merma. El saldo siempre queda en unidad base.
async function resolverCantidadBase(insumoId, cantidadBase, presentacion = null) {
    if (!presentacion) {
        const cantidad = validarCantidadBase(cantidadBase, 'La cantidad en unidad base');
        return { cantidad, presentacionId: null, cantidadPresentaciones: null, factorBase: null, nombrePresentacion: null };
    }

    const envases = validarEnvases(presentacion.cantidadPresentaciones);
    if (presentacion.presentacionId && presentacion.nuevaPresentacion) {
        throw new Error('Selecciona una presentación existente o crea una nueva, no ambas.');
    }

    let fila;
    if (presentacion.presentacionId) {
        fila = await getQuery(
            `SELECT id, nombre, cantidad_base::text AS cantidad_base FROM presentaciones_stock
             WHERE id = $1 AND insumo_id = $2 AND activo = 1 FOR SHARE`,
            [presentacion.presentacionId, insumoId]
        );
        if (!fila) {
            throw Object.assign(new Error('La presentación no pertenece al insumo seleccionado o está inactiva.'), { status: 409 });
        }
    } else if (presentacion.nuevaPresentacion) {
        await exigirSedeUnica();
        const nombre = String(presentacion.nuevaPresentacion.nombre || '').trim();
        if (!nombre || nombre.length > 100) throw new Error('Indica un nombre de presentación de hasta 100 caracteres.');
        const factorNominal = validarCantidadBase(presentacion.nuevaPresentacion.cantidadBase, 'El contenido nominal del envase');
        fila = await getQuery(
            `INSERT INTO presentaciones_stock (insumo_id, nombre, cantidad_base)
             VALUES ($1, $2, $3) RETURNING id, nombre, cantidad_base::text AS cantidad_base`,
            [insumoId, nombre, factorNominal]
        );
    } else {
        throw new Error('Selecciona o crea una presentación.');
    }

    const nominal = validarCantidadBase(fila.cantidad_base, 'El contenido nominal');
    const real = presentacion.cantidadBaseReal;
    const cantidad = real == null || real === ''
        ? calcularCantidadBase(envases, nominal)
        : validarCantidadBase(real, 'La cantidad base real');
    const factorBase = calcularFactorBase(cantidad, envases);
    return {
        cantidad, presentacionId: fila.id, cantidadPresentaciones: envases,
        factorBase, nombrePresentacion: fila.nombre
    };
}

// Compra de insumo con Costo Promedio Ponderado (CPP) y actualización en cascada de recetas
async function registrarCompraInsumo(insumoId, cantidadComprada, costoTotalCompra, motivo = 'Compra a proveedor', distribuidora = null, datosFiscales = {}, fechaVencimiento = null, presentacion = null) {
    const sede = await sedeOperacion(datosFiscales?.usuarioId ?? null, true);
    if (sede?.operativa && (datosFiscales.conFactura || datosFiscales.nroFacturaCompra)) throw denegar();
    const costoValidado = centavosABolivianos(bolivianosACentavos(costoTotalCompra));
    const fechaDeclarada = validarFormatoFechaYYYYMMDD(fechaVencimiento);

    return await enTransaccion(async () => {
        const insumo = await bloquearInsumo(insumoId);
        const entrada = await resolverCantidadBase(insumoId, cantidadComprada, presentacion);
        const cantValidada = entrada.cantidad;
        const cppAnterior = insumo.costo_por_unidad;
        const {
            stockAnterior, nuevoStock, costoUnitarioCompra: costoUnitCompra, costoPromedioResultante: cppResultante
        } = calcularCostoPromedioPonderado({
            stockActual: insumo.stock_actual, costoActual: cppAnterior,
            cantidadComprada: cantValidada, costoTotalCompra: costoValidado, decimales: 6
        });
        let fechaActual = null;
        try {
            fechaActual = validarFormatoFechaYYYYMMDD(insumo.fecha_vencimiento);
        } catch {
            // Una fecha histórica mal formada no debe bloquear la compra.
        }
        const fechaResultante = !fechaDeclarada ? fechaActual
            : (stockAnterior <= 0 || !fechaActual ? fechaDeclarada : (fechaActual < fechaDeclarada ? fechaActual : fechaDeclarada));

        await runQuery(
            `UPDATE insumos SET stock_actual = $1, costo_por_unidad = $2, fecha_vencimiento = $3 WHERE id = $4`,
            [nuevoStock, cppResultante, fechaResultante, insumoId]
        );

        const provNombre = distribuidora && String(distribuidora).trim() !== ''
            ? String(distribuidora).trim()
            : (datosFiscales?.proveedorNombre ? String(datosFiscales.proveedorNombre).trim() : null);
        const provNit = datosFiscales?.proveedorNit ? String(datosFiscales.proveedorNit).trim() : null;
        const nroFac = datosFiscales?.nroFacturaCompra ? String(datosFiscales.nroFacturaCompra).trim() : null;
        const conFac = datosFiscales?.conFactura || nroFac ? 1 : 0;
        const nroAutCuf = conFac && (datosFiscales?.nroAutorizacionCuf || datosFiscales?.cufAutorizacion)
            ? String(datosFiscales.nroAutorizacionCuf || datosFiscales.cufAutorizacion).trim()
            : '';
        const codControl = conFac && datosFiscales?.codigoControl
            ? String(datosFiscales.codigoControl).trim()
            : '0';
        const usuarioId = datosFiscales?.usuarioId ? Number(datosFiscales.usuarioId) : null;
        const fechaFactura = conFac && datosFiscales?.fechaFactura
            ? validarFormatoFechaYYYYMMDD(datosFiscales.fechaFactura)
            : null;
        const proveedorId = conFac && provNombre
            ? (await runQuery(
                `INSERT INTO proveedores (nit, nombre) VALUES ($1, $2) RETURNING id`,
                [provNit, provNombre]
            )).lastID
            : null;
        const datosFiscalesPendientes = Boolean(conFac && (!fechaFactura || !provNombre || !provNit || !nroFac || !nroAutCuf || nroAutCuf === '0'));

        let motivoFinal = provNombre
            ? `Compra a distribuidora: ${provNombre}`
            : (motivo || 'Compra a proveedor');
        if (nroFac) {
            motivoFinal += ` [Fact. #${nroFac}${provNit ? ` | NIT: ${provNit}` : ''}]`;
        }

        const compra = await runQuery(
            `INSERT INTO movimientos_insumos (
                insumo_id, tipo, cantidad, stock_resultante, costo_unitario, costo_promedio_resultante, motivo,
                proveedor_nombre, proveedor_nit, nro_factura_compra, con_factura, nro_autorizacion_cuf, codigo_control, monto_total_compra, usuario_id,
                stock_antes, cpp_antes, presentacion_id, cantidad_presentaciones,
                factor_base_snapshot, nombre_presentacion_snapshot,
                proveedor_id, fecha_factura, datos_fiscales_pendientes
             )
             VALUES ($1, 'compra', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
             RETURNING id`,
            [
                insumoId,
                cantValidada,
                nuevoStock,
                costoUnitCompra,
                cppResultante,
                motivoFinal,
                provNombre,
                provNit,
                nroFac,
                conFac,
                nroAutCuf,
                codControl,
                costoValidado,
                usuarioId,
                stockAnterior,
                cppAnterior,
                entrada.presentacionId,
                entrada.cantidadPresentaciones,
                entrada.factorBase,
                entrada.nombrePresentacion,
                proveedorId,
                fechaFactura,
                datosFiscalesPendientes
            ]
        );

        await recalcularCostosPorInsumo(insumoId);
        if (!sede?.operativa) await sincronizarAvisoStock(insumoId, 'reposicion');

        return {
            compraId: compra.lastID,
            insumoId: Number(insumoId),
            nuevoStock,
            nuevoCostoUnitario: cppResultante,
            cantidadBase: cantValidada
        };
    });
}

async function corregirCompraInsumo({ insumoId, compraId, cantidadNueva, costoNuevo, motivo, usuarioId = null } = {}) {
    const sede = await sedeOperacion(usuarioId, true);
    const id = Number(insumoId);
    const compra = Number(compraId);
    const motivoLimpio = String(motivo || '').trim();
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(compra) || compra <= 0) throw new Error('Insumo o compra inválidos.');
    if (motivoLimpio.length < 3) throw new Error('Debes indicar el motivo de la corrección (mínimo 3 caracteres).');
    const cantidadNuevaValidada = validarCantidadBase(cantidadNueva, 'La nueva cantidad');
    const costoNuevoValidado = centavosABolivianos(bolivianosACentavos(costoNuevo));

    return enTransaccion(async () => {
        const insumo = await bloquearInsumo(id);
        const original = await getQuery(
            `SELECT cantidad::text AS cantidad, stock_antes::text AS stock_antes, cpp_antes::text::numeric::text AS cpp_antes,
                    presentacion_id, nombre_presentacion_snapshot, cantidad_presentaciones::text AS cantidad_presentaciones,
                    proveedor_nombre, proveedor_nit, nro_factura_compra, tipo_compra
             FROM movimientos_insumos WHERE id = $1 AND insumo_id = $2 AND tipo = 'compra' FOR UPDATE`, [compra, id]
        );
        if (!original) throw new Error('La compra no existe para este insumo.');
        if (original.stock_antes == null || original.cpp_antes == null) throw new Error('Esta compra no tiene el snapshot de CPP requerido y no puede corregirse automáticamente.');

        const reemplazoPrevio = await getQuery("SELECT id FROM movimientos_insumos WHERE tipo = 'compra' AND movimiento_origen_id = $1 LIMIT 1", [compra]);
        if (reemplazoPrevio) throw new Error('Esta compra ya fue corregida; selecciona su reemplazo vigente en el Kardex.');
        const posterior = await getQuery(
            `SELECT id, tipo FROM movimientos_insumos
             WHERE insumo_id = $1 AND id > $2
               AND ((tipo = 'compra' AND movimiento_origen_id IS NULL)
                 OR tipo = 'produccion'
                 OR (tipo = 'ajuste' AND costo_promedio_resultante IS DISTINCT FROM cpp_antes))
             ORDER BY id ASC LIMIT 1`, [id, compra]
        );
        if (posterior?.tipo === 'produccion') throw new Error('No se puede corregir la compra porque hay una producción posterior.');
        if (posterior) throw new Error('No se puede corregir: existe una compra o ajuste de costo posterior. Corrige el costo manualmente con un ajuste motivado.');

        const cantidadOriginal = validarCantidadBase(original.cantidad, 'La cantidad original');
        const stockActual = insumo.stock_actual;
        const deltaCantidad = sumarCantidades(cantidadNuevaValidada, -cantidadOriginal);
        if (deltaCantidad < 0 && stockActual < -deltaCantidad) {
            throw new Error(`Stock insuficiente para reducir la compra: se necesitan ${-deltaCantidad} y quedan ${stockActual}.`);
        }
        const stockFinal = sumarCantidades(stockActual, deltaCantidad);
        if (stockFinal < 0) throw new Error('La corrección dejaría el stock en negativo.');

        // La foto previa determina el promedio. Las salidas posteriores ya están en el saldo actual.
        const cppAntes = validarCostoInsumo(original.cpp_antes);
        const {
            stockAnterior: stockAntes, costoPromedioResultante: cppFinal, costoUnitarioCompra: costoUnitarioNuevo
        } = calcularCostoPromedioPonderado({
            stockActual: original.stock_antes, costoActual: cppAntes,
            cantidadComprada: cantidadNuevaValidada, costoTotalCompra: costoNuevoValidado, decimales: 6
        });
        const cppProvisional = insumo.costo_por_unidad;
        const stockIntermedio = sumarCantidades(stockActual, cantidadNuevaValidada);
        const montoReverso = valorarReversoCompra(cantidadOriginal, cantidadNuevaValidada, costoNuevoValidado);
        const usuario = usuarioId ? Number(usuarioId) : null;
        const envases = original.presentacion_id ? validarEnvases(original.cantidad_presentaciones) : null;
        const factor = envases ? calcularFactorBase(cantidadNuevaValidada, envases) : null;

        const reemplazo = await getQuery(
            `INSERT INTO movimientos_insumos (
                insumo_id, usuario_id, tipo, cantidad, stock_resultante, costo_unitario,
                costo_promedio_resultante, motivo, proveedor_nombre, proveedor_nit,
                nro_factura_compra, con_factura, nro_autorizacion_cuf, codigo_control,
                tipo_compra, monto_total_compra, stock_antes, cpp_antes,
                presentacion_id, cantidad_presentaciones, factor_base_snapshot,
                nombre_presentacion_snapshot, movimiento_origen_id
             ) VALUES ($1,$2,'compra',$3,$4,$5,$6,$7,$8,$9,$10,0,'','0',$11,$12,$13,$14,$15,$16,$17,$18,$19)
             RETURNING id`,
            [id, usuario, cantidadNuevaValidada, stockIntermedio, costoUnitarioNuevo, cppProvisional,
                `Corrección interna de compra #${compra}: ${motivoLimpio}`, original.proveedor_nombre,
                original.proveedor_nit, original.nro_factura_compra, original.tipo_compra,
                costoNuevoValidado, stockAntes, cppAntes, original.presentacion_id, envases, factor,
                original.nombre_presentacion_snapshot, compra]
        );
        await runQuery(
            `INSERT INTO movimientos_insumos (
                insumo_id, usuario_id, tipo, cantidad, stock_resultante, costo_unitario,
                costo_promedio_resultante, monto_total_compra, motivo, movimiento_origen_id
             ) VALUES ($1,$2,'reverso_compra',$3,$4,$5,$6,$7,$8,$9)`,
            [id, usuario, -cantidadOriginal, stockFinal, costoUnitarioNuevo, cppFinal,
                montoReverso, `Reverso de compra reemplazada #${compra}: ${motivoLimpio}`, reemplazo.id]
        );
        await runQuery('UPDATE insumos SET stock_actual = $1, costo_por_unidad = $2 WHERE id = $3', [stockFinal, cppFinal, id]);

        await recalcularCostosPorInsumo(id);
        if (!sede?.operativa) await sincronizarAvisoStock(id, 'correccion');
        return { insumoId: id, compraOriginalId: compra, compraReemplazoId: reemplazo.id, stockFinal, cppFinal };
    });
}

// Registrar merma o desperdicio físico (leche cortada, recorte de madera dañado, etc.)
async function registrarMermaInsumo(insumoId, cantidadPerdida, motivo, usuarioId = null, presentacion = null) {
    const sede = await sedeOperacion(usuarioId, true);
    if (!motivo || String(motivo).trim() === '') {
        throw new Error('Debes especificar el motivo de la merma (ej. Leche derramada, corte defectuoso).');
    }

    return await enTransaccion(async () => {
        const insumo = await bloquearInsumo(insumoId);
        const salida = await resolverCantidadBase(insumoId, cantidadPerdida, presentacion);
        const cantValidada = salida.cantidad;
        const nuevoStock = sumarCantidades(insumo.stock_actual, -cantValidada);
        const costoCpp = insumo.costo_por_unidad;
        const costoPerdida = valorarCantidad(cantValidada, costoCpp);

        const r = await runQuery(
            'UPDATE insumos SET stock_actual = $1 WHERE id = $2 AND stock_actual >= $3',
            [nuevoStock, insumoId, cantValidada]
        );
        if (r.changes === 0) {
            throw new Error(`Stock insuficiente para descontar ${cantValidada} ${insumo.unidad_medida} de ${insumo.nombre}. Stock actual: ${insumo.stock_actual}`);
        }

        await runQuery(
            `INSERT INTO movimientos_insumos (
                insumo_id, usuario_id, tipo, cantidad, stock_resultante,
                costo_unitario, costo_promedio_resultante, monto_total_compra, motivo,
                presentacion_id, cantidad_presentaciones, factor_base_snapshot, nombre_presentacion_snapshot
             )
             VALUES ($1, $2, 'merma', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
                insumoId,
                usuarioId ? Number(usuarioId) : null,
                cantValidada,
                nuevoStock,
                costoCpp,
                costoCpp,
                costoPerdida,
                String(motivo).trim(),
                salida.presentacionId,
                salida.cantidadPresentaciones,
                salida.factorBase,
                salida.nombrePresentacion
            ]
        );

        if (!sede?.operativa) await sincronizarAvisoStock(insumoId, 'merma');
        return {
            insumoId: Number(insumoId),
            stockRestante: nuevoStock,
            costoUnitario: costoCpp,
            costoPerdida,
            cantidadBase: cantValidada
        };
    });
}

async function ajustarStockPorConteo(insumoId, { presentacionId = null, envasesCerrados = 0, sueltosBase = 0, motivo } = {}, usuarioId = null) {
    const sede = await sedeOperacion(usuarioId, true);
    const motivoLimpio = String(motivo || '').trim();
    if (motivoLimpio.length < 3) throw new Error('El conteo requiere un motivo de al menos 3 caracteres.');
    const envases = validarEnvases(envasesCerrados, true);
    const sueltos = validarCantidadBase(sueltosBase, 'La cantidad suelta', 0);
    if (envases > 0 && !presentacionId) throw new Error('Selecciona una presentación para contar envases cerrados.');

    return enTransaccion(async () => {
        const insumo = await bloquearInsumo(insumoId);
        let presentacion = null;
        if (presentacionId) {
            presentacion = await getQuery(
                'SELECT id, nombre, cantidad_base::text AS cantidad_base FROM presentaciones_stock WHERE id = $1 AND insumo_id = $2 AND activo = 1 FOR SHARE',
                [presentacionId, insumoId]
            );
            if (!presentacion) throw new Error('La presentación no pertenece al insumo seleccionado o está inactiva.');
        }
        const factor = presentacion ? validarCantidadBase(presentacion.cantidad_base, 'El contenido nominal') : 0;
        const conteoBase = calcularCantidadBase(envases, factor, sueltos);
        const stockAnterior = insumo.stock_actual;
        const delta = sumarCantidades(conteoBase, -stockAnterior);
        if (delta === 0) return { insumoId: Number(insumoId), stockAnterior, conteoBase, diferencia: 0, sinCambio: true };

        const actualizado = await runQuery(
            'UPDATE insumos SET stock_actual = $1 WHERE id = $2 AND stock_actual = $3',
            [conteoBase, insumoId, stockAnterior]
        );
        if (actualizado.changes !== 1) throw new Error('El stock cambió durante el conteo; vuelve a intentarlo.');
        const cpp = insumo.costo_por_unidad;
        const ajuste = await runQuery(
            `INSERT INTO movimientos_insumos (
                insumo_id, usuario_id, tipo, cantidad, stock_resultante,
                costo_unitario, costo_promedio_resultante, monto_total_compra, motivo,
                presentacion_id, nombre_presentacion_snapshot, conteo_envases_cerrados,
                conteo_sueltos_base, conteo_factor_base_snapshot
             ) VALUES ($1, $2, 'ajuste', $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING id`,
            [insumoId, usuarioId ? Number(usuarioId) : null, delta, conteoBase, cpp,
                valorarCantidad(delta, cpp), motivoLimpio, presentacion?.id || null,
                presentacion?.nombre || null, envases, sueltos,
                presentacion ? factor : null]
        );
        if (!sede?.operativa) await sincronizarAvisoStock(insumoId, 'correccion');
        return { insumoId: Number(insumoId), stockAnterior, conteoBase, diferencia: delta, sinCambio: false, ajusteId: String(ajuste.lastID) };
    });
}

// Consulta de control de integridad para Insumos: verifica que el saldo del Kardex de insumos coincida con insumos.stock_actual
async function verificarIntegridadKardexInsumos() {
    await sedeOperacion(undefined, true);
    // Los ajustes, reversos y movimientos de producción ya llevan signo.
    const filas = await allQuery(
        `SELECT i.id as insumo_id,
                i.nombre,
                i.unidad_medida,
                ROUND(COALESCE(i.stock_actual::text::numeric, 0), 4)::text as stock_insumo,
                ROUND(COALESCE((
                    SELECT SUM(CASE
                        WHEN mi.tipo IN ('inventario_inicial', 'compra', 'reingreso_anulacion', 'reingreso_devolucion',
                                         'reverso_compra', 'ajuste', 'produccion', 'consumo_produccion')
                            THEN mi.cantidad::text::numeric
                        WHEN mi.tipo IN ('consumo_venta', 'merma') THEN -mi.cantidad::text::numeric
                        ELSE 0
                    END)
                    FROM movimientos_insumos mi
                    WHERE mi.insumo_id = i.id
                ), 0), 4)::text as saldo_calculado_kardex,
                (
                    SELECT ROUND(mi2.stock_resultante::text::numeric, 4)::text
                    FROM movimientos_insumos mi2
                    WHERE mi2.insumo_id = i.id
                    ORDER BY mi2.id DESC
                    LIMIT 1
                ) as ultimo_stock_resultante,
                (
                    SELECT COUNT(*)
                    FROM movimientos_insumos mi3
                    WHERE mi3.insumo_id = i.id
                ) as cantidad_movimientos
         FROM insumos i
         WHERE i.activo = 1
         ORDER BY i.id ASC`
    );

    const detalles = filas.map((f) => {
        const stockIns = leerSaldo(f.stock_insumo, 'El stock actual');
        const saldoCalc = leerSaldo(f.saldo_calculado_kardex, 'El saldo del Kardex');
        const ultResult = leerSaldo(f.ultimo_stock_resultante ?? 0, 'El último saldo');
        const difCalculado = sumarCantidades(stockIns, -saldoCalc);
        const cuadra = difCalculado === 0 && stockIns === ultResult;
        return {
            insumoId: f.insumo_id,
            nombre: f.nombre,
            unidadMedida: f.unidad_medida,
            stockInsumo: stockIns,
            saldoCalculadoKardex: saldoCalc,
            ultimoStockResultante: ultResult,
            cantidadMovimientos: Number(f.cantidad_movimientos || 0),
            diferencia: difCalculado,
            cuadra
        };
    });

    const descuadres = detalles.filter((d) => !d.cuadra);
    return {
        integridadOk: descuadres.length === 0,
        totalInsumos: detalles.length,
        totalDescuadres: descuadres.length,
        descuadres,
        detalles
    };
}

// Obtiene el Kardex cronológico del inventario físico, cuya fuente única son los insumos.
async function obtenerKardexDetallado({ insumoId, tipo, desde, hasta, antesDeId, limite = 200 } = {}) {
    await sedeOperacion(undefined, true);
    const condIns = [];
    const paramsIns = [];
    const parametro = valor => `$${paramsIns.push(valor)}`;
    for (const [valor, condicion] of [[insumoId, 'mi.insumo_id ='], [antesDeId, 'mi.id <']]) {
        if (valor == null || valor === '') continue;
        if (!Number.isSafeInteger(Number(valor)) || Number(valor) <= 0) throw new Error('Identificador de Kardex inválido.');
        condIns.push(`${condicion} ${parametro(Number(valor))}`);
    }
    if (tipo) {
        if (typeof tipo !== 'string' || !Object.hasOwn(TIPOS_KARDEX, tipo)) throw new Error('Tipo de movimiento inválido.');
        condIns.push(`mi.tipo = ${parametro(tipo === 'reemplazo_compra' ? 'compra' : tipo)}`);
        if (tipo === 'compra') condIns.push('mi.movimiento_origen_id IS NULL');
        if (tipo === 'reemplazo_compra') condIns.push('mi.movimiento_origen_id IS NOT NULL');
    }
    const inicio = validarFormatoFechaYYYYMMDD(desde);
    const fin = validarFormatoFechaYYYYMMDD(hasta);
    if (inicio && fin && inicio > fin) throw new Error('El intervalo de fechas es inválido.');
    if (inicio) condIns.push(`mi.fecha_hora >= (${parametro(inicio)}::date::timestamp AT TIME ZONE 'America/La_Paz')`);
    if (fin) condIns.push(`mi.fecha_hora < ((${parametro(fin)}::date + 1)::timestamp AT TIME ZONE 'America/La_Paz')`);
    const whereIns = condIns.length > 0 ? `WHERE ${condIns.join(' AND ')}` : '';

    const lim = Math.round(Math.min(2000, Math.max(10, Number(limite) || 200)));

    const kardexInsumos = await allQuery(
            `SELECT mi.id,
                    mi.insumo_id,
                    i.nombre as item_nombre,
                    i.unidad_medida,
                    mi.movimiento_id,
                    COALESCE(u.nombre, 'Sistema') as operador,
                    mi.tipo,
                    mi.movimiento_origen_id,
                    ${fechaHoraLocal('mi.fecha_hora')} as fecha_hora,
                    TO_CHAR(mi.fecha_factura, 'YYYY-MM-DD') as fecha_factura,
                    mi.cantidad,
                    mi.cantidad_presentaciones,
                    mi.factor_base_snapshot,
                    mi.nombre_presentacion_snapshot,
                    mi.conteo_envases_cerrados,
                    mi.conteo_sueltos_base,
                    mi.conteo_factor_base_snapshot,
                    mi.stock_resultante,
                    mi.costo_unitario,
                    COALESCE(mi.costo_promedio_resultante, mi.costo_unitario, i.costo_por_unidad, 0) as costo_promedio_resultante,
                    COALESCE(mi.monto_total_compra, ROUND(mi.cantidad::text::numeric * mi.costo_unitario::text::numeric, 2)) as monto_total,
                    COALESCE(mi.proveedor_nombre, '') as proveedor_nombre,
                    COALESCE(mi.nro_factura_compra, '') as nro_factura_compra,
                    COALESCE(mi.nro_autorizacion_cuf, '') as nro_autorizacion_cuf,
                    COALESCE(mi.codigo_control, '0') as codigo_control,
                    COALESCE(mi.con_factura, 0) as con_factura,
                    mi.motivo
             FROM movimientos_insumos mi
             INNER JOIN insumos i ON mi.insumo_id = i.id
             LEFT JOIN usuarios u ON mi.usuario_id = u.id
             ${whereIns}
             ORDER BY mi.id DESC
             LIMIT $${paramsIns.length + 1}`,
            [...paramsIns, lim + 1]
        );
    const hayMas = kardexInsumos.length > lim;
    if (hayMas) kardexInsumos.pop();

    // El Kardex también se consulta durante actualizaciones desde versiones
    // anteriores a v24. Resolver en bloque solo los lotes presentes en la página.
    const produccion = kardexInsumos.filter(m => m.tipo === 'produccion' || m.tipo === 'consumo_produccion');
    if (produccion.length) {
        const entrada = m => m.movimiento_origen_id ?? m.id;
        const lotes = await allQuery('SELECT entrada_id, clave FROM elaboraciones WHERE entrada_id = ANY($1::bigint[])',
            [produccion.map(entrada)]);
        const claves = new Map(lotes.map(lote => [lote.entrada_id, lote.clave]));
        for (const fila of produccion) fila.elaboracion_id = claves.get(entrada(fila));
    }
    return { kardexInsumos, hayMas };
}

async function obtenerPrediccionComprasInsumos(diasAnalisis = 30, diasCobertura = 7) {
    const insumos = await obtenerInsumos();
    const reporte = [];

    for (const ins of insumos) {
        const consumo = await getQuery(
            `SELECT COALESCE(SUM(
                CASE
                    WHEN tipo IN ('consumo_venta', 'merma') THEN cantidad
                    WHEN tipo = 'consumo_produccion' THEN -cantidad
                    WHEN tipo IN ('reingreso_anulacion', 'reingreso_devolucion') THEN -cantidad
                    ELSE 0
                END
             ), 0) as total_consumido
             FROM movimientos_insumos
             WHERE insumo_id = $1
               AND tipo IN ('consumo_venta', 'merma', 'consumo_produccion', 'reingreso_anulacion', 'reingreso_devolucion')
               AND ${fechaLocal('fecha_hora')} >= (${fechaLocal('CURRENT_TIMESTAMP')} + $2::interval)::date`,
            [ins.id, `-${diasAnalisis} days`]
        );

        const totalConsumidoNeto = Math.max(0, Number(consumo.total_consumido || 0));
        const promedioDiario = totalConsumidoNeto / Math.max(1, diasAnalisis);
        const puntoReorden = (promedioDiario * ins.tiempo_entrega_dias) + ins.stock_seguridad;
        const stockObjetivo = (promedioDiario * diasCobertura) + ins.stock_seguridad;
        const cantidadSugeridaCompra = Math.max(0, stockObjetivo - ins.stock_actual);

        let estadoAlerta = 'OK';
        if (ins.stock_actual <= ins.stock_seguridad) {
            estadoAlerta = 'CRÍTICO (Bajo Stock de Seguridad)';
        } else if (ins.stock_actual <= puntoReorden) {
            estadoAlerta = 'COMPRAR AHORA (En Punto de Reorden)';
        }

        reporte.push({
            insumoId: ins.id,
            nombre: ins.nombre,
            unidad: ins.unidad_medida,
            stockActual: ins.stock_actual,
            consumoTotalPeriodo: Number(totalConsumidoNeto.toFixed(3)),
            consumoPromedioDiario: Number(promedioDiario.toFixed(3)),
            puntoReordenROP: Number(puntoReorden.toFixed(3)),
            cantidadSugeridaCompra: redondear2(cantidadSugeridaCompra),
            costoEstimadoCompra: redondear2(cantidadSugeridaCompra * ins.costo_por_unidad),
            estadoAlerta,
            fechaVencimiento: ins.fecha_vencimiento
        });
    }

    return reporte;
}

/**
 * Actualiza los datos de un insumo (nombre, unidad_medida, stock_seguridad, tiempo_entrega_dias).
 * Si se indica ajuste de stock o costo para calibración, registra el movimiento en movimientos_insumos
 * con tipo 'ajuste' y recalcula en cascada el costo de recetas y combos vinculados.
 */
async function actualizarInsumo(insumoId, datos = {}, usuarioId = null) {
    await exigirSedeUnica();
    const id = Number(insumoId);
    if (!Number.isFinite(id) || id <= 0) {
        throw new Error('ID de insumo inválido.');
    }

    return await enTransaccion(async () => {
        const insumoActual = await bloquearInsumo(id);

        const nombreFinal = datos.nombre !== undefined ? String(datos.nombre).trim() : insumoActual.nombre;
        if (!nombreFinal) {
            throw new Error('El nombre del insumo no puede estar vacío.');
        }

        const unidadFinal = datos.unidad_medida !== undefined
            ? String(datos.unidad_medida).trim().toLowerCase()
            : (datos.unidadMedida !== undefined ? String(datos.unidadMedida).trim().toLowerCase() : insumoActual.unidad_medida);
        if (!unidadFinal) {
            throw new Error('La unidad de medida no puede estar vacía.');
        }

        const stockSeguridadInput = datos.stock_seguridad !== undefined ? datos.stock_seguridad : datos.stockSeguridad;
        const stockSeguridadFinal = stockSeguridadInput !== undefined
            ? validarCantidadBase(stockSeguridadInput, 'El stock de seguridad', 0)
            : Number(insumoActual.stock_seguridad || 0);

        const tiempoEntregaInput = datos.tiempo_entrega_dias !== undefined ? datos.tiempo_entrega_dias : datos.tiempoEntregaDias;
        const tiempoEntregaFinal = tiempoEntregaInput !== undefined
            ? numeroNoNegativo(tiempoEntregaInput, 'El tiempo de entrega en días')
            : Number(insumoActual.tiempo_entrega_dias || 1);

        const fechaVencimientoFinal = datos.fecha_vencimiento !== undefined
            ? validarFormatoFechaYYYYMMDD(datos.fecha_vencimiento)
            : (datos.fechaVencimiento !== undefined
                ? validarFormatoFechaYYYYMMDD(datos.fechaVencimiento)
                : insumoActual.fecha_vencimiento);

        // Calibración o ajuste de stock / costo inicial
        const stockAjusteInput = datos.stock_actual !== undefined
            ? datos.stock_actual
            : (datos.stockActual !== undefined
                ? datos.stockActual
                : (datos.nuevoStock !== undefined ? datos.nuevoStock : (datos.ajusteStock !== undefined ? datos.ajusteStock : undefined)));

        const costoAjusteInput = datos.costo_por_unidad !== undefined
            ? datos.costo_por_unidad
            : (datos.costoPorUnidad !== undefined
                ? datos.costoPorUnidad
                : (datos.nuevoCosto !== undefined ? datos.nuevoCosto : (datos.ajusteCosto !== undefined ? datos.ajusteCosto : undefined)));

        const nuevoStock = stockAjusteInput !== undefined
            ? leerSaldo(stockAjusteInput, 'El stock del insumo')
            : insumoActual.stock_actual;
        const nuevoCosto = costoAjusteInput !== undefined
            ? validarCostoInsumo(costoAjusteInput)
            : insumoActual.costo_por_unidad;

        if (nuevoStock !== insumoActual.stock_actual || nuevoCosto !== insumoActual.costo_por_unidad) {
            if (stockAjusteInput !== undefined && nuevoStock < 0) throw new Error('El stock del insumo no admite negativos.');
            const diferenciaStock = sumarCantidades(nuevoStock, -insumoActual.stock_actual);
            const motivoAjuste = datos.motivo || datos.motivoAjuste || `Ajuste de calibración (Stock: ${insumoActual.stock_actual} -> ${nuevoStock}, Costo: ${insumoActual.costo_por_unidad} -> ${nuevoCosto})`;

            await runQuery(
                `UPDATE insumos
                 SET nombre = $1, unidad_medida = $2, stock_actual = $3, costo_por_unidad = $4, stock_seguridad = $5, tiempo_entrega_dias = $6, fecha_vencimiento = $7
                 WHERE id = $8`,
                [nombreFinal, unidadFinal, nuevoStock, nuevoCosto, stockSeguridadFinal, tiempoEntregaFinal, fechaVencimientoFinal ? String(fechaVencimientoFinal).trim() : null, id]
            );

            await runQuery(
                `INSERT INTO movimientos_insumos (
                    insumo_id, usuario_id, tipo, cantidad, stock_resultante,
                    costo_unitario, costo_promedio_resultante, monto_total_compra, motivo
                 )
                 VALUES ($1, $2, 'ajuste', $3, $4, $5, $6, $7, $8)`,
                [
                    id,
                    usuarioId ? Number(usuarioId) : null,
                    diferenciaStock,
                    nuevoStock,
                    nuevoCosto,
                    nuevoCosto,
                    valorarCantidad(nuevoStock, nuevoCosto),
                    motivoAjuste
                ]
            );

            await recalcularCostosPorInsumo(id);
        } else {
            await runQuery(
                `UPDATE insumos
                 SET nombre = $1, unidad_medida = $2, stock_seguridad = $3, tiempo_entrega_dias = $4, fecha_vencimiento = $5
                 WHERE id = $6`,
                [nombreFinal, unidadFinal, stockSeguridadFinal, tiempoEntregaFinal, fechaVencimientoFinal ? String(fechaVencimientoFinal).trim() : null, id]
            );
        }

        if (nuevoStock !== insumoActual.stock_actual) {
            await sincronizarAvisoStock(id, 'correccion');
        } else if (stockSeguridadFinal !== Number(insumoActual.stock_seguridad ?? 0)) {
            await sincronizarAvisoStock(id, 'minimo');
        }
        return await getQuery(`SELECT * FROM insumos WHERE id = $1`, [id]);
    });
}

/**
 * Da de baja lógica a un insumo o material (activo = 0).
 * Requiere justificativo obligatorio y valida que no esté amarrado a recetas o modificadores activos.
 * Si tenía stock físico restante, registra el movimiento de ajuste para mantener balanceado el Kardex.
 */
async function eliminarInsumo(insumoId, motivo, adminId) {
    await exigirSedeUnica();
    const id = Number(insumoId);
    if (!id || isNaN(id)) throw new Error('ID de insumo inválido.');

    const motivoLimpio = motivo ? String(motivo).trim() : '';
    if (!motivoLimpio || motivoLimpio.length < 3) {
        throw new Error('Es obligatorio justificar el motivo de eliminación del insumo (mínimo 3 caracteres).');
    }

    return await enTransaccion(async () => {
        const insumo = await getQuery(`SELECT * FROM insumos WHERE id = $1 AND activo = 1 FOR NO KEY UPDATE`, [id]);
        if (!insumo) throw new Error('El material o insumo no existe o ya fue eliminado.');

        // 1. Validar que no esté amarrado a recetas de productos activos
        const recetasQueLoUsan = await allQuery(
            `SELECT p.nombre 
             FROM recetas r
             JOIN productos p ON r.producto_id = p.id
             WHERE r.insumo_id = $1 AND p.activo = 1`,
            [id]
        );
        if (recetasQueLoUsan.length > 0) {
            const nombres = recetasQueLoUsan.map((r) => `"${r.nombre}"`).join(', ');
            throw new Error(`No se puede eliminar el insumo "${insumo.nombre}" porque se utiliza en la receta activa de: ${nombres}. Quítalo o edita esas recetas antes de darlo de baja.`);
        }

        // 2. Validar que no esté amarrado a modificadores activos
        const modificadoresQueLoUsan = await allQuery(
            `SELECT DISTINCT g.nombre as grupo_nombre, o.nombre as opcion_nombre
             FROM modificadores_opciones o
             JOIN grupos_modificadores g ON o.grupo_id = g.id
             WHERE (o.insumo_id = $1 OR o.insumo_reemplazado_id = $2) AND o.activo = 1 AND g.activo = 1`,
            [id, id]
        );
        if (modificadoresQueLoUsan.length > 0) {
            const nombres = modificadoresQueLoUsan.map((m) => `"${m.opcion_nombre}" (${m.grupo_nombre})`).join(', ');
            throw new Error(`No se puede eliminar el insumo "${insumo.nombre}" porque está asignado al modificador activo: ${nombres}.`);
        }

        // 3. Si tenía stock remanente, registrar ajuste de salida en el Kardex
        const stockActual = Number(insumo.stock_actual || 0);
        if (stockActual > 0) {
            await runQuery(
                `INSERT INTO movimientos_insumos (
                    insumo_id, usuario_id, tipo, cantidad, stock_resultante,
                    costo_unitario, costo_promedio_resultante, monto_total_compra, motivo
                 ) VALUES ($1, $2, 'ajuste', $3, 0, $4, 0, 0, $5)`,
                [
                    id,
                    adminId ? Number(adminId) : null,
                    -stockActual,
                    Number(insumo.costo_por_unidad || 0),
                    `Baja / Eliminación justificada: ${motivoLimpio}`
                ]
            );
        }

        // 4. Baja lógica
        await runQuery(
            `UPDATE insumos SET activo = 0, stock_actual = 0 WHERE id = $1`,
            [id]
        );
        await sincronizarAvisoStock(id, 'baja');

        return { id, nombre: insumo.nombre, eliminado: true, motivo: motivoLimpio };
    });
}

module.exports = {
    crearInsumo,
    actualizarInsumo,
    eliminarInsumo,
    obtenerInsumos,
    obtenerPresentacionesStock,
    recalcularCostosPorInsumo,
    registrarCompraInsumo,
    corregirCompraInsumo,
    registrarMermaInsumo,
    ajustarStockPorConteo,
    verificarIntegridadKardexInsumos,
    obtenerKardexDetallado,
    obtenerPrediccionComprasInsumos,
    validarFormatoFechaYYYYMMDD
};
