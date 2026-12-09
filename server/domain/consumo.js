/**
 * Cálculo de líneas de venta y consumo de inventario, sin acceso a datos.
 * El repositorio carga las filas y conserva las validaciones y escrituras SQL.
 */

const { redondear2 } = require('./costos');

function numeroPositivo(valor, nombreCampo = 'El valor') {
    if (valor === null || valor === undefined || valor === '' || typeof valor === 'boolean') {
        throw new Error(`${nombreCampo} debe ser un número finito mayor a 0.`);
    }
    const num = Number(valor);
    if (!Number.isFinite(num) || num <= 0) throw new Error(`${nombreCampo} debe ser un número finito mayor a 0.`);
    return num;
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
        const cant = numeroPositivo(item.cantidad, `La cantidad del producto ID ${prodId}`);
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
        agrupado.cantidadTotal = Number((agrupado.cantidadTotal + cant).toFixed(4));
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
    const { cantidadTotal } = itemAgrupado;
    const consumoAcumuladoInsumos = Object.fromEntries(Object.entries(acumulado.consumoAcumuladoInsumos || {}).map(([id, req]) => [id, { ...req }]));
    if (!['libre', 'receta', 'combo'].includes(prod.tipo_inventario)) {
        throw new Error(`Tipo de inventario no admitido: ${prod.tipo_inventario || 'sin definir'}.`);
    }

    const mapaInsumosPorUnidad = new Map();
    for (const ing of recetaBase) {
        mapaInsumosPorUnidad.set(ing.insumo_id, {
            insumoId: ing.insumo_id,
            cantidad: ing.cantidad_requerida,
            nombre: ing.nombre,
            unidad: ing.unidad_medida,
            costoUnitario: Number(ing.costo_por_unidad || 0)
        });
    }

    let precioUnitario = redondear2(prod.precio);
    let costoUnitario = Number(prod.costo || 0);
    const modificadoresDetalle = [];
    const textoModificadores = [];

    for (const modOp of opcionesModificadores) {
        const recargo = redondear2(modOp.precio_adicional || 0);
        precioUnitario = redondear2(precioUnitario + recargo);
        textoModificadores.push(recargo > 0 ? `${modOp.nombre} (+Bs ${recargo.toFixed(2)})` : modOp.nombre);

        let costoDelta = 0;
        if (modOp.insumo_id) {
            const cantMod = Number(modOp.cantidad_insumo || 0);
            const costoInsumoMod = Number(modOp.insumo_costo || 0);
            if (modOp.insumo_reemplazado_id) {
                const estabaEnReceta = mapaInsumosPorUnidad.has(modOp.insumo_reemplazado_id);
                const cantReemplazada = estabaEnReceta
                    ? mapaInsumosPorUnidad.get(modOp.insumo_reemplazado_id).cantidad
                    : cantMod;
                const costoReemplazado = estabaEnReceta ? Number(modOp.insumo_reemplazado_costo || 0) : 0;
                if (estabaEnReceta) mapaInsumosPorUnidad.delete(modOp.insumo_reemplazado_id);

                const cantEfectiva = cantMod > 0 ? cantMod : cantReemplazada;
                const actual = mapaInsumosPorUnidad.get(modOp.insumo_id);
                if (actual) {
                    actual.cantidad = Number((actual.cantidad + cantEfectiva).toFixed(4));
                } else {
                    mapaInsumosPorUnidad.set(modOp.insumo_id, {
                        insumoId: modOp.insumo_id,
                        cantidad: cantEfectiva,
                        nombre: modOp.insumo_nombre,
                        unidad: modOp.insumo_unidad,
                        costoUnitario: costoInsumoMod
                    });
                }
                costoDelta = Number((cantEfectiva * costoInsumoMod - cantReemplazada * costoReemplazado).toFixed(4));
            } else {
                const actual = mapaInsumosPorUnidad.get(modOp.insumo_id);
                if (actual) {
                    actual.cantidad = Number((actual.cantidad + cantMod).toFixed(4));
                } else {
                    mapaInsumosPorUnidad.set(modOp.insumo_id, {
                        insumoId: modOp.insumo_id,
                        cantidad: cantMod,
                        nombre: modOp.insumo_nombre,
                        unidad: modOp.insumo_unidad,
                        costoUnitario: costoInsumoMod
                    });
                }
                costoDelta = Number((cantMod * costoInsumoMod).toFixed(4));
            }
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
    if (prod.tipo_inventario === 'combo') {
        let costoCalculadoCombo = 0;
        for (const comp of componentesCombo) {
            const cantTotalComp = Number((comp.cantidad * cantidadTotal).toFixed(4));
            componentesDetalleCombo.push({
                componenteProductoId: comp.componente_producto_id,
                cantidadUnitaria: comp.cantidad,
                cantidadTotal: cantTotalComp,
                costoUnitario: Number(comp.componente_costo || 0)
            });
            costoCalculadoCombo += comp.cantidad * Number(comp.componente_costo || 0);

            if (!['libre', 'receta'].includes(comp.componente_tipo)) {
                throw new Error(`Tipo de inventario no admitido para el componente "${comp.componente_nombre || 'sin nombre'}".`);
            }
            if (comp.componente_tipo === 'receta') {
                for (const ing of recetasComponentes.get(comp.componente_producto_id) || []) {
                    const cantInsumoTotal = Number((ing.cantidad_requerida * cantTotalComp).toFixed(4));
                    if (!consumoAcumuladoInsumos[ing.insumo_id]) {
                        consumoAcumuladoInsumos[ing.insumo_id] = {
                            insumoId: ing.insumo_id,
                            nombre: ing.nombre,
                            unidad: ing.unidad_medida,
                            costoUnitario: Number(ing.costo_por_unidad || 0),
                            cantidadTotalRequerida: 0
                        };
                    }
                    consumoAcumuladoInsumos[ing.insumo_id].cantidadTotalRequerida = Number(
                        (consumoAcumuladoInsumos[ing.insumo_id].cantidadTotalRequerida + cantInsumoTotal).toFixed(4)
                    );
                }
            }
        }
        costoUnitario = redondear2(costoCalculadoCombo);
    }

    if (prod.tipo_inventario === 'receta') {
        let costoCalculado = 0;
        for (const ins of mapaInsumosPorUnidad.values()) costoCalculado += ins.cantidad * ins.costoUnitario;
        costoUnitario = redondear2(costoCalculado);
    }

    for (const ins of mapaInsumosPorUnidad.values()) {
        const requeridoTotalItem = Number((ins.cantidad * cantidadTotal).toFixed(4));
        if (!consumoAcumuladoInsumos[ins.insumoId]) {
            consumoAcumuladoInsumos[ins.insumoId] = {
                insumoId: ins.insumoId,
                nombre: ins.nombre,
                unidad: ins.unidad,
                costoUnitario: ins.costoUnitario,
                cantidadTotalRequerida: 0
            };
        }
        consumoAcumuladoInsumos[ins.insumoId].cantidadTotalRequerida = Number(
            (consumoAcumuladoInsumos[ins.insumoId].cantidadTotalRequerida + requeridoTotalItem).toFixed(4)
        );
    }

    const subtotalLinea = redondear2(cantidadTotal * precioUnitario);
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
        consumoAcumuladoInsumos
    };
}

module.exports = { agruparItemsVenta, validarVigenciaCombo, planificarLineaConsumo };
