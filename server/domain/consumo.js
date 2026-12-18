/**
 * Cálculo de líneas de venta y consumo de inventario, sin acceso a datos.
 * El repositorio carga las filas y conserva las validaciones y escrituras SQL.
 */

const { validarCantidadBase, validarCostoInsumo, sumarCantidades } = require('./costos');
const { bolivianosACentavos, centavosABolivianos, sumarCentavos, proporcionRedondeadaCentavos } = require('../../lib/dinero');

// Cantidades a 4 y CPP a 6. Solo se convierten a enteros valores ya validados.
const UNIDAD = 10_000n;
const MILLON = 1_000_000n;
const ESCALA_CONSUMO = UNIDAD * UNIDAD;
function escalar(valor, decimales) {
    const [entero, fraccion = ''] = String(valor).split('.');
    return BigInt(entero + fraccion.padEnd(decimales, '0'));
}
const cantidad4 = (valor) => escalar(validarCantidadBase(valor, 'La cantidad', 0), 4);
const costo6 = (valor) => escalar(validarCostoInsumo(valor), 6);
const cantidadExactaConsumo = (insumo) =>
    insumo?.cantidadExacta ?? cantidad4(insumo?.cantidadTotalRequerida ?? 0) * ESCALA_CONSUMO;

function redondearA4(producto, divisor) {
    const magnitud = producto < 0n ? -producto : producto;
    const entero = (magnitud + divisor / 2n) / divisor;
    const valor = Number(entero) / 10000;
    if (!Number.isSafeInteger(Number(entero)) || escalar(valor, 4) !== entero) {
        throw new RangeError('El resultado pierde precisión a cuatro decimales.');
    }
    return producto < 0n && entero !== 0n ? -valor : valor;
}

// Tres factores de escala 4: cantidad de venta, componente e ingrediente.
// Se conserva el producto completo hasta reunir todo el ticket por insumo.
function finalizarConsumos(consumos) {
    const resultado = {};
    for (const [id, { cantidadExacta, ...insumo }] of Object.entries(consumos)) {
        const exacta = cantidadExacta ?? cantidadExactaConsumo(insumo);
        const cantidadTotalRequerida = redondearA4(exacta, ESCALA_CONSUMO);
        if (exacta > 0n && cantidadTotalRequerida === 0) {
            throw new RangeError(`El consumo de ${insumo.nombre} queda en cero a cuatro decimales.`);
        }
        resultado[id] = { ...insumo, cantidadTotalRequerida };
    }
    return resultado;
}

// Diferencia entre acumulados redondeados. Incluso con ingredientes compartidos,
// la suma de las líneas coincide con la única salida de Kardex del ticket.
function consumoPorDetalle(antes, despues) {
    const insumos = {};
    for (const [id, insumo] of Object.entries(despues)) {
        if (antes[id] === insumo) continue;
        const inicio = redondearA4(cantidadExactaConsumo(antes[id]), ESCALA_CONSUMO);
        const fin = redondearA4(cantidadExactaConsumo(insumo), ESCALA_CONSUMO);
        insumos[id] = sumarCantidades(fin, -inicio);
    }
    return insumos;
}

function agruparItemsVenta(items) {
    const mapaItemsAgrupados = new Map();
    for (const item of items) {
        if (!item || item.productoId === undefined || item.productoId === null) {
            throw new Error('Cada ítem debe especificar un productoId válido.');
        }
        const prodId = Number(item.productoId);
        if (!Number.isFinite(prodId) || prodId <= 0) {
            throw new Error('ID de producto inválido.');
        }
        const cant = validarCantidadBase(item.cantidad, `La cantidad del producto ID ${prodId}`);
        const modsNormalizados = Array.isArray(item.modificadores)
            ? item.modificadores
                .map((m) => (typeof m === 'object' && m !== null ? Number(m.id || m.opcionId) : Number(m)))
                .filter((id) => Number.isFinite(id) && id > 0)
                .sort((a, b) => a - b)
            : [];
        const claveAgrupacion = `${prodId}__${modsNormalizados.join('_')}`;
        if (!mapaItemsAgrupados.has(claveAgrupacion)) {
            mapaItemsAgrupados.set(claveAgrupacion, {
                productoId: prodId,
                modificadoresIds: modsNormalizados,
                cantidadTotal: 0
            });
        }
        const agrupado = mapaItemsAgrupados.get(claveAgrupacion);
        agrupado.cantidadTotal = sumarCantidades(agrupado.cantidadTotal, cant);
    }
    return mapaItemsAgrupados;
}

function validarVigenciaCombo(prod, ahora) {
    if (prod.tipo_inventario !== 'combo') return;
    if (prod.fecha_inicio_vigencia) {
        const fInicio = new Date(prod.fecha_inicio_vigencia);
        if (!isNaN(fInicio.getTime()) && ahora < fInicio) {
            throw new Error(`La promoción "${prod.nombre}" aún no está vigente (inicia el ${fInicio.toLocaleString()}).`);
        }
    }
    if (prod.fecha_fin_vigencia) {
        const fFin = new Date(prod.fecha_fin_vigencia);
        if (!isNaN(fFin.getTime()) && ahora > fFin) {
            throw new Error(`La promoción "${prod.nombre}" ha finalizado (expiró el ${fFin.toLocaleString()}).`);
        }
    }
}

function planificarLineaConsumo({ itemAgrupado, prod, recetaBase = [], opcionesModificadores = [], componentesCombo = [], recetasComponentes = new Map() }, acumulado = {}) {
    const cantidadTotal = validarCantidadBase(itemAgrupado.cantidadTotal);
    const unidades = cantidad4(cantidadTotal);
    const consumos = { ...acumulado.consumoAcumuladoInsumos };

    function acumular(ins, componentes = UNIDAD) {
        const anterior = cantidadExactaConsumo(consumos[ins.insumoId]);
        consumos[ins.insumoId] = {
            insumoId: ins.insumoId, nombre: ins.nombre, unidad: ins.unidad,
            costoUnitario: ins.costoUnitario,
            cantidadExacta: anterior + cantidad4(ins.cantidad) * componentes * unidades
        };
    }
    if (!['libre', 'receta', 'combo'].includes(prod.tipo_inventario)) {
        throw new Error(`Tipo de inventario no admitido: ${prod.tipo_inventario || 'sin definir'}.`);
    }

    const mapaInsumosPorUnidad = new Map();
    for (const ing of recetaBase) {
        mapaInsumosPorUnidad.set(ing.insumo_id, {
            insumoId: ing.insumo_id,
            cantidad: validarCantidadBase(ing.cantidad_requerida),
            nombre: ing.nombre,
            unidad: ing.unidad_medida,
            costoUnitario: validarCostoInsumo(ing.costo_por_unidad)
        });
    }

    let precioCentavos = bolivianosACentavos(prod.precio);
    const modificadoresDetalle = [];
    const textoModificadores = [];

    for (const modOp of opcionesModificadores) {
        const adicional = bolivianosACentavos(modOp.precio_adicional ?? 0);
        const recargo = centavosABolivianos(adicional);
        precioCentavos = sumarCentavos(precioCentavos, adicional);
        textoModificadores.push(recargo > 0 ? `${modOp.nombre} (+Bs ${recargo.toFixed(2)})` : modOp.nombre);

        let costoDelta = 0;
        if (modOp.insumo_id) {
            const cantidad = validarCantidadBase(modOp.cantidad_insumo ?? 0, 'La cantidad del modificador', 0);
            const costo = validarCostoInsumo(modOp.insumo_costo);
            const retirado = mapaInsumosPorUnidad.get(modOp.insumo_reemplazado_id);
            if (retirado) mapaInsumosPorUnidad.delete(modOp.insumo_reemplazado_id);
            const efectiva = cantidad || retirado?.cantidad || 0;
            const anterior = mapaInsumosPorUnidad.get(modOp.insumo_id);
            mapaInsumosPorUnidad.set(modOp.insumo_id, {
                insumoId: modOp.insumo_id,
                cantidad: sumarCantidades(anterior?.cantidad ?? 0, efectiva),
                nombre: modOp.insumo_nombre,
                unidad: modOp.insumo_unidad,
                costoUnitario: costo
            });
            const costoRetirado = retirado ? cantidad4(retirado.cantidad) * costo6(retirado.costoUnitario) : 0n;
            costoDelta = redondearA4(cantidad4(efectiva) * costo6(costo) - costoRetirado, MILLON);
        }

        modificadoresDetalle.push({
            modificadorOpcionId: modOp.id,
            nombre: modOp.nombre,
            precioAdicional: recargo,
            costoAdicional: costoDelta,
            insumoId: modOp.insumo_id,
            cantidadInsumo: modOp.cantidad_insumo,
            insumoReemplazadoId: modOp.insumo_reemplazado_id
        });
    }

    const componentesDetalleCombo = [];
    // Escala 10 para una receta y 14 al multiplicarla por la cantidad del componente.
    let costoReceta = 0n;
    for (const ins of mapaInsumosPorUnidad.values()) {
        acumular(ins);
        costoReceta += cantidad4(ins.cantidad) * costo6(ins.costoUnitario);
    }

    let costoUnitario;
    if (prod.tipo_inventario === 'combo') {
        let costoCombo = costoReceta * UNIDAD;
        for (const comp of componentesCombo) {
            if (!['libre', 'receta'].includes(comp.componente_tipo)) {
                throw new Error(`Tipo de inventario no admitido para el componente "${comp.componente_nombre || 'sin nombre'}".`);
            }
            const cantidadUnitaria = validarCantidadBase(comp.cantidad);
            const componentes = cantidad4(cantidadUnitaria);
            let costoComponente = 0n;
            if (comp.componente_tipo === 'receta') {
                for (const ing of recetasComponentes.get(comp.componente_producto_id) || []) {
                    const ins = {
                        insumoId: ing.insumo_id, nombre: ing.nombre, unidad: ing.unidad_medida,
                        cantidad: validarCantidadBase(ing.cantidad_requerida),
                        costoUnitario: validarCostoInsumo(ing.costo_por_unidad)
                    };
                    acumular(ins, componentes);
                    costoComponente += cantidad4(ins.cantidad) * costo6(ins.costoUnitario);
                }
            } else {
                costoComponente = costo6(comp.componente_costo ?? 0) * UNIDAD;
            }
            costoCombo += componentes * costoComponente;
            componentesDetalleCombo.push({
                componenteProductoId: comp.componente_producto_id,
                cantidadUnitaria,
                cantidadTotal: redondearA4(componentes * unidades, UNIDAD),
                costoUnitario: redondearA4(costoComponente, MILLON)
            });
        }
        costoUnitario = redondearA4(costoCombo, MILLON * UNIDAD);
    } else {
        if (prod.tipo_inventario === 'libre') costoReceta += costo6(prod.costo ?? 0) * UNIDAD;
        costoUnitario = redondearA4(costoReceta, MILLON);
    }

    const precioUnitario = centavosABolivianos(precioCentavos);
    // El costo y su reparto no intervienen en el subtotal cobrado.
    const subtotalLinea = centavosABolivianos(proporcionRedondeadaCentavos(precioCentavos, Number(unidades), Number(UNIDAD)));
    return {
        lineaProcesada: {
            productoId: prod.id,
            nombre: prod.nombre,
            tipoInventario: prod.tipo_inventario,
            cantidad: cantidadTotal,
            precioUnitario,
            costoUnitario,
            subtotal: subtotalLinea,
            textoModificadores: textoModificadores.join(', '),
            modificadoresDetalle,
            componentesDetalleCombo,
            limiteMaximoActivo: Number(prod.limite_maximo_activo) === 1
        },
        consumoAcumuladoInsumos: acumulado.diferirRedondeo ? consumos : finalizarConsumos(consumos)
    };
}

module.exports = { agruparItemsVenta, validarVigenciaCombo, planificarLineaConsumo, finalizarConsumos, consumoPorDetalle };
