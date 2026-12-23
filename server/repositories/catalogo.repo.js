/**
 * server/repositories/catalogo.repo.js
 * Repositorio para la gestión del catálogo de productos, categorías, recetas (BOM),
 * grupos de modificadores y combos/promociones.
 */

const {
    runQuery,
    getQuery,
    allQuery,
    enTransaccion,
    redondear2,
    numeroPositivo,
    numeroNoNegativo
} = require('./db');
const { obtenerUsuarioPorId, esRolAdministrativo } = require('./auth.repo');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { crearInsumoEnTransaccion } = require('./crear-insumo');
const { validarCantidadBase } = require('../domain/costos');
const { codigoBarrasParaGuardar } = require('../domain/barras');
const { bolivianosACentavos, centavosABolivianos } = require('../../lib/dinero');

const INSERTAR_CATEGORIA = 'INSERT INTO categorias (nombre, activo) VALUES ($1, 1) ON CONFLICT DO NOTHING';

// Tabla de factores de conversión métrica para recetas y almacén
const FACTORES_CONVERSION_METRICA = {
    // Masa (base: gramos)
    kilos: { familia: 'masa', factorBase: 1000 },
    kg: { familia: 'masa', factorBase: 1000 },
    gramos: { familia: 'masa', factorBase: 1 },
    g: { familia: 'masa', factorBase: 1 },
    miligramos: { familia: 'masa', factorBase: 0.001 },
    mg: { familia: 'masa', factorBase: 0.001 },
    // Volumen (base: mililitros)
    litros: { familia: 'volumen', factorBase: 1000 },
    l: { familia: 'volumen', factorBase: 1000 },
    mililitros: { familia: 'volumen', factorBase: 1 },
    ml: { familia: 'volumen', factorBase: 1 },
    // Longitud (base: centímetros)
    metros: { familia: 'longitud', factorBase: 100 },
    m: { familia: 'longitud', factorBase: 100 },
    centimetros: { familia: 'longitud', factorBase: 1 },
    cm: { familia: 'longitud', factorBase: 1 },
    // Conteo directo
    unidades: { familia: 'conteo', factorBase: 1 }
};

function convertirCantidadMedida(cantidad, unidadOrigen, unidadDestino) {
    const num = Number(cantidad);
    if (!unidadOrigen || !unidadDestino) return num;
    const uOrig = String(unidadOrigen).trim().toLowerCase();
    const uDest = String(unidadDestino).trim().toLowerCase();
    if (uOrig === uDest) return num;

    const infoOrig = FACTORES_CONVERSION_METRICA[uOrig];
    const infoDest = FACTORES_CONVERSION_METRICA[uDest];

    if (!infoOrig || !infoDest || infoOrig.familia !== infoDest.familia) {
        throw new Error(`No se puede convertir de "${unidadOrigen}" a "${unidadDestino}" porque pertenecen a sistemas de medida distintos.`);
    }

    // Los factores métricos son potencias de diez. Mover el separador sin
    // redondeos intermedios permite validar la escala en la unidad de almacén.
    const exponente = Math.log10(infoOrig.factorBase) - Math.log10(infoDest.factorBase);
    const [mantisa, potencia = '0'] = String(num).split('e');
    return Number(`${mantisa}e${Number(potencia) + exponente}`);
}

// Valorar la receta completa antes de redondear el producto o el combo.
const importeIngrediente = 'r.cantidad_requerida::text::numeric * i.costo_por_unidad::numeric';
async function recalcularCostoCombo(comboId) {
    await getQuery('SELECT id FROM productos WHERE id = $1 FOR NO KEY UPDATE', [comboId]);
    const calculo = await getQuery(
        `SELECT ROUND(COALESCE(SUM(cc.cantidad::text::numeric *
                    CASE WHEN p.tipo_inventario = 'receta' THEN (
                        SELECT SUM(${importeIngrediente}) FROM recetas r
                        JOIN insumos i ON i.id = r.insumo_id WHERE r.producto_id = p.id
                    ) ELSE p.costo::numeric END), 0), 4) AS nuevo_costo
         FROM combo_componentes cc
         INNER JOIN productos p ON cc.componente_producto_id = p.id
         WHERE cc.combo_producto_id = $1`,
        [comboId]
    );
    const costoActualizado = Number(calculo.nuevo_costo);
    await runQuery(`UPDATE productos SET costo = $1 WHERE id = $2`, [costoActualizado, comboId]);
    return costoActualizado;
}

async function recalcularCostoCombosQueContienenProducto(productoId) {
    const combosAfectados = await allQuery(
        `SELECT DISTINCT combo_producto_id FROM combo_componentes WHERE componente_producto_id = $1`,
        [productoId]
    );
    for (const c of combosAfectados) {
        await recalcularCostoCombo(c.combo_producto_id);
    }
}

// Recalcula el costo de un producto sumando el costo de todos los ingredientes de su receta
async function recalcularCostoProductoPorReceta(productoId) {
    await getQuery('SELECT id FROM productos WHERE id = $1 FOR NO KEY UPDATE', [productoId]);
    const calculo = await getQuery(
        `SELECT ROUND(COALESCE(SUM(${importeIngrediente}), 0), 4) AS nuevo_costo
         FROM recetas r
         INNER JOIN insumos i ON r.insumo_id = i.id
         WHERE r.producto_id = $1`,
        [productoId]
    );
    const costoActualizado = Number(calculo.nuevo_costo);
    await runQuery(`UPDATE productos SET costo = $1 WHERE id = $2`, [costoActualizado, productoId]);
    await recalcularCostoCombosQueContienenProducto(productoId);
    return costoActualizado;
}

// Asignar un insumo a la receta de un producto (con conversión automática a la unidad del almacén, ej. 300 gramos -> 0.3 kilos)
async function asignarIngredienteReceta(productoId, insumoId, cantidadRequerida, unidadReceta = null) {
    const cantValidada = validarCantidadBase(cantidadRequerida, 'La cantidad en la receta');

    return await enTransaccion(async () => {
        const prod = await getQuery(`SELECT * FROM productos WHERE id = $1 AND activo = 1 FOR NO KEY UPDATE`, [productoId]);
        if (!prod) throw new Error('Producto no encontrado o inactivo.');

        if (!['libre', 'receta'].includes(prod.tipo_inventario)) {
            throw new Error('Solo se pueden asignar ingredientes a productos libres o de receta.');
        }

        const insumo = await getQuery(`SELECT * FROM insumos WHERE id = $1 AND activo = 1`, [insumoId]);
        if (!insumo) throw new Error('Insumo no encontrado.');

        const cantidadConvertidaAlmacen = unidadReceta
            ? validarCantidadBase(convertirCantidadMedida(cantValidada, unidadReceta, insumo.unidad_medida))
            : cantValidada;

        await runQuery(
            `INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida)
             VALUES ($1, $2, $3)
             ON CONFLICT(producto_id, insumo_id) DO UPDATE SET cantidad_requerida = excluded.cantidad_requerida`,
            [productoId, insumoId, cantidadConvertidaAlmacen]
        );

        // Cambiar automáticamente el producto a modalidad 'receta'
        await runQuery(`UPDATE productos SET tipo_inventario = 'receta' WHERE id = $1`, [productoId]);

        // Actualizar el costo del producto según su nueva receta
        const nuevoCosto = await recalcularCostoProductoPorReceta(productoId);
        return {
            productoId,
            insumoId,
            cantidadRequerida: cantidadConvertidaAlmacen,
            unidadAlmacen: insumo.unidad_medida,
            nuevoCostoProducto: nuevoCosto
        };
    });
}

async function obtenerCategorias() {
    return await allQuery(`SELECT id, nombre FROM categorias WHERE activo = 1 ORDER BY nombre ASC`);
}

async function crearCategoria(nombre) {
    if (!nombre || String(nombre).trim() === '') {
        throw new Error('El nombre de la categoría es obligatorio.');
    }
    const nombreLimpio = String(nombre).trim();
    if (nombreLimpio.toLowerCase() === 'todas') {
        throw new Error('"Todas" es una vista general del sistema y no puede usarse como nombre de categoría.');
    }
    return await enTransaccion(async () => {
        await runQuery(INSERTAR_CATEGORIA, [nombreLimpio]);
        const cat = await getQuery(`SELECT id, nombre FROM categorias WHERE LOWER(nombre) = LOWER($1) AND activo = 1`, [nombreLimpio]);
        return cat || { id: null, nombre: nombreLimpio };
    });
}

async function enTransaccionProducto(guardar) {
    try {
        return await enTransaccion(guardar);
    } catch (error) {
        if (error.code === '23505' && error.constraint === 'productos_codigo_barras_uq') {
            throw Object.assign(new Error('Ese código de barras ya está asignado. Las bajas también reservan su código.'), { status: 409 });
        }
        throw error;
    }
}

async function crearProductoConInsumos({
    nombre,
    precio,
    codigoBarras,
    categoria = '',
    categorias = [],
    tipoComposicion = 'unitario',
    insumoUnitarioId = null,
    insumoNuevo = null,
    usuarioId = null,
    insumosReceta = []
}) {
    if (!nombre || String(nombre).trim() === '') {
        throw new Error('El nombre del producto es obligatorio.');
    }
    const precioValidado = redondear2(numeroNoNegativo(precio, 'El precio del producto'));
    const codigo = codigoBarrasParaGuardar(codigoBarras);

    // Normalizar categorías múltiples: puede venir como array o string separado por comas
    let listaCategorias = [];
    if (Array.isArray(categorias) && categorias.length > 0) {
        listaCategorias = categorias;
    } else if (Array.isArray(categoria)) {
        listaCategorias = categoria;
    } else if (typeof categoria === 'string' && categoria.trim() !== '') {
        listaCategorias = categoria.split(',').map((c) => c.trim()).filter(Boolean);
    }

    // Filtrar vacíos y la palabra reservada 'todas'
    listaCategorias = listaCategorias
        .map((c) => String(c).trim())
        .filter((c) => c !== '' && c.toLowerCase() !== 'todas');

    // Desduplicar manteniendo el primer case encontrado
    const catsUnicas = [];
    const seenCats = new Set();
    for (const c of listaCategorias) {
        if (!seenCats.has(c.toLowerCase())) {
            seenCats.add(c.toLowerCase());
            catsUnicas.push(c);
        }
    }

    const catFinal = catsUnicas.join(', ');

    return enTransaccionProducto(async () => {
        // Asegurar que cada categoría seleccionada exista en la tabla categorias
        for (const c of catsUnicas) {
            await runQuery(INSERTAR_CATEGORIA, [c]);
        }

        if (tipoComposicion === 'unitario') {
            if (insumoNuevo && insumoUnitarioId) {
                throw new Error('Selecciona un insumo existente o crea uno nuevo, no ambos.');
            }
            const insumoId = insumoNuevo
                ? await crearInsumoEnTransaccion(exigirContextoTenant().client, { ...insumoNuevo, usuarioId })
                : insumoUnitarioId;
            if (!insumoId) {
                throw new Error('Debes seleccionar el insumo del inventario para la venta unitaria.');
            }
            const insumo = await getQuery(`SELECT id, nombre, costo_por_unidad, unidad_medida FROM insumos WHERE id = $1 AND activo = 1`, [insumoId]);
            if (!insumo) {
                throw new Error('El insumo seleccionado para el producto unitario no existe o está inactivo.');
            }
            const costoInicial = Number(insumo.costo_por_unidad || 0);

            const resProd = await runQuery(
                `INSERT INTO productos (nombre, precio, costo, categoria, unidad_medida, tipo_inventario, codigo_barras)
                 VALUES ($1, $2, $3, $4, 'unidades', 'receta', $5) RETURNING id`,
                [nombre.trim(), precioValidado, costoInicial, catFinal, codigo]
            );
            const productoId = resProd.lastID;

            // Relación 1 a 1: 1 unidad del insumo
            await runQuery(
                `INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES ($1, $2, 1)`,
                [productoId, insumo.id]
            );

            const costo = await recalcularCostoProductoPorReceta(productoId);
            return { id: productoId, nombre: nombre.trim(), precio: precioValidado, costo, categoria: catFinal };

        } else if (tipoComposicion === 'receta') {
            if (!Array.isArray(insumosReceta) || insumosReceta.length === 0) {
                throw new Error('Debes agregar al menos un insumo para la receta o ensamblaje.');
            }
            if (insumosReceta.length > 30) {
                throw new Error('Límite excedido: No se pueden agregar más de 30 insumos en una sola receta.');
            }

            const resProd = await runQuery(
                `INSERT INTO productos (nombre, precio, costo, categoria, unidad_medida, tipo_inventario, codigo_barras)
                 VALUES ($1, $2, 0, $3, 'unidades', 'receta', $4) RETURNING id`,
                [nombre.trim(), precioValidado, catFinal, codigo]
            );
            const productoId = resProd.lastID;

            const insumosUnicos = new Set();
            for (const ing of insumosReceta) {
                if (!ing || !ing.insumoId) continue;
                const insumoId = Number(ing.insumoId);
                if (insumosUnicos.has(insumoId)) {
                    throw new Error(`El insumo ID ${insumoId} está duplicado en la receta.`);
                }
                insumosUnicos.add(insumoId);

                const insumo = await getQuery(`SELECT id, nombre, unidad_medida FROM insumos WHERE id = $1 AND activo = 1`, [insumoId]);
                if (!insumo) throw new Error(`El insumo con ID ${insumoId} no existe.`);

                const cantVal = validarCantidadBase(ing.cantidad, `La cantidad del insumo ${insumo.nombre}`);
                const cantidadConvertidaAlmacen = ing.unidadReceta
                    ? validarCantidadBase(convertirCantidadMedida(cantVal, ing.unidadReceta, insumo.unidad_medida))
                    : cantVal;

                await runQuery(
                    `INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES ($1, $2, $3)`,
                    [productoId, insumoId, cantidadConvertidaAlmacen]
                );
            }

            const costoFinal = await recalcularCostoProductoPorReceta(productoId);
            return { id: productoId, nombre: nombre.trim(), precio: precioValidado, costo: costoFinal, categoria: catFinal };

        } else if (tipoComposicion === 'combo') {
            const componentes = Array.isArray(arguments[0].componentesCombo) ? arguments[0].componentesCombo : [];
            const componentesLimpios = componentes.filter((c) => c && c.productoId && Number(c.cantidad) > 0);
            if (componentesLimpios.length === 0) {
                throw new Error('Debes agregar al menos un producto componente con cantidad mayor a 0 para el combo.');
            }
            if (componentesLimpios.length > 20) {
                throw new Error('Límite excedido: No se pueden agregar más de 20 componentes en un solo combo.');
            }

            const limiteActivo = arguments[0].limiteMaximoActivo ? 1 : 0;
            let limiteTotal = null;
            let limiteRestante = null;
            if (limiteActivo) {
                limiteTotal = Math.floor(numeroPositivo(arguments[0].limiteUnidadesTotal, 'La cantidad máxima de venta del combo'));
                limiteRestante = limiteTotal;
            }

            const fechaInicio = arguments[0].fechaInicioVigencia && String(arguments[0].fechaInicioVigencia).trim() !== ''
                ? String(arguments[0].fechaInicioVigencia).trim()
                : null;
            const fechaFin = arguments[0].fechaFinVigencia && String(arguments[0].fechaFinVigencia).trim() !== ''
                ? String(arguments[0].fechaFinVigencia).trim()
                : null;

            if (fechaInicio && fechaFin && new Date(fechaInicio) > new Date(fechaFin)) {
                throw new Error('La fecha y hora de inicio de vigencia no puede ser posterior a la fecha y hora final.');
            }

            const resProd = await runQuery(
                `INSERT INTO productos (
                    nombre, precio, costo, categoria, unidad_medida, tipo_inventario,
                    limite_maximo_activo, limite_unidades_total, limite_unidades_restante,
                    fecha_inicio_vigencia, fecha_fin_vigencia, codigo_barras
                ) VALUES ($1, $2, 0, $3, 'unidades', 'combo', $4, $5, $6, $7, $8, $9) RETURNING id`,
                [
                    nombre.trim(),
                    precioValidado,
                    catFinal,
                    limiteActivo,
                    limiteTotal,
                    limiteRestante,
                    fechaInicio,
                    fechaFin,
                    codigo
                ]
            );
            const comboId = resProd.lastID;

            const componentesUnicos = new Set();
            for (const comp of componentesLimpios) {
                const compProdId = Number(comp.productoId);
                if (compProdId === Number(comboId)) {
                    throw new Error('Un combo no puede contenerse a sí mismo.');
                }
                if (componentesUnicos.has(compProdId)) {
                    throw new Error(`El producto ID ${compProdId} está duplicado en los componentes del combo.`);
                }
                componentesUnicos.add(compProdId);

                const productoComp = await getQuery(`SELECT id, nombre, tipo_inventario, costo FROM productos WHERE id = $1 AND activo = 1`, [compProdId]);
                if (!productoComp) {
                    throw new Error(`El producto componente con ID ${compProdId} no existe o está inactivo.`);
                }
                if (productoComp.tipo_inventario === 'combo') {
                    throw new Error(`El producto "${productoComp.nombre}" es un combo. No se permiten combos anidados.`);
                }

                const cantVal = validarCantidadBase(comp.cantidad, `La cantidad del componente ${productoComp.nombre}`);
                await runQuery(
                    `INSERT INTO combo_componentes (combo_producto_id, componente_producto_id, cantidad)
                     VALUES ($1, $2, $3)`,
                    [comboId, compProdId, cantVal]
                );
            }

            const costoFinal = await recalcularCostoCombo(comboId);
            return {
                id: comboId,
                nombre: nombre.trim(),
                precio: precioValidado,
                costo: costoFinal,
                categoria: catFinal,
                tipo_inventario: 'combo'
            };

        } else if (tipoComposicion === 'libre') {
            // Venta libre / servicio sin insumo
            const resProd = await runQuery(
                `INSERT INTO productos (nombre, precio, costo, categoria, unidad_medida, tipo_inventario, codigo_barras)
                 VALUES ($1, $2, 0, $3, 'unidades', 'libre', $4) RETURNING id`,
                [nombre.trim(), precioValidado, catFinal, codigo]
            );
            return { id: resProd.lastID, nombre: nombre.trim(), precio: precioValidado, costo: 0, categoria: catFinal };
        }
        throw new Error('Modalidad no admitida. Para controlar stock, crea una reventa vinculada a un insumo.');
    });
}

async function obtenerGruposModificadores(soloActivos = true) {
    const filtro = soloActivos ? 'WHERE g.activo = 1' : '';
    const grupos = await allQuery(`
        SELECT g.*
        FROM grupos_modificadores g
        ${filtro}
        ORDER BY g.id ASC
    `);

    if (grupos.length === 0) return [];

    const opciones = await allQuery(`
        SELECT o.*,
               i.nombre as insumo_nombre, i.unidad_medida as insumo_unidad, i.costo_por_unidad as insumo_costo, i.stock_actual as insumo_stock,
               ir.nombre as insumo_reemplazado_nombre, ir.unidad_medida as insumo_reemplazado_unidad
        FROM modificadores_opciones o
        LEFT JOIN insumos i ON o.insumo_id = i.id
        LEFT JOIN insumos ir ON o.insumo_reemplazado_id = ir.id
        WHERE o.activo = 1
        ORDER BY o.es_default DESC, o.id ASC
    `);

    const mapaOpciones = {};
    for (const op of opciones) {
        if (!mapaOpciones[op.grupo_id]) mapaOpciones[op.grupo_id] = [];
        mapaOpciones[op.grupo_id].push({
            id: op.id,
            grupo_id: op.grupo_id,
            nombre: op.nombre,
            insumo_id: op.insumo_id,
            cantidad_insumo: Number(op.cantidad_insumo || 0),
            precio_adicional: Number(op.precio_adicional || 0),
            insumo_reemplazado_id: op.insumo_reemplazado_id,
            es_default: Number(op.es_default) === 1,
            insumo_nombre: op.insumo_nombre || null,
            insumo_unidad: op.insumo_unidad || null,
            insumo_costo: Number(op.insumo_costo || 0),
            insumo_stock: op.insumo_stock !== null ? Number(op.insumo_stock) : null,
            insumo_reemplazado_nombre: op.insumo_reemplazado_nombre || null,
            insumo_reemplazado_unidad: op.insumo_reemplazado_unidad || null
        });
    }

    return grupos.map((g) => ({
        id: g.id,
        nombre: g.nombre,
        tipo_seleccion: g.tipo_seleccion,
        es_obligatorio: Number(g.es_obligatorio) === 1,
        activo: Number(g.activo) === 1,
        opciones: mapaOpciones[g.id] || []
    }));
}

async function crearGrupoModificadores(datos, adminId) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede crear grupos de complementos.');
    }

    const nombreLimpio = String(datos.nombre || '').trim();
    if (!nombreLimpio || nombreLimpio.length < 2) {
        throw new Error('Debes ingresar un nombre válido para el grupo de complementos (mínimo 2 caracteres).');
    }

    const tipoSeleccion = datos.tipoSeleccion === 'multiple' ? 'multiple' : 'unica';
    const esObligatorio = datos.esObligatorio ? 1 : 0;
    const opciones = Array.isArray(datos.opciones) ? datos.opciones : [];

    return await enTransaccion(async () => {
        const res = await runQuery(
            `INSERT INTO grupos_modificadores (nombre, tipo_seleccion, es_obligatorio, activo)
             VALUES ($1, $2, $3, 1) RETURNING id`,
            [nombreLimpio, tipoSeleccion, esObligatorio]
        );
        const grupoId = res.lastID;

        for (const op of opciones) {
            if (!op || !String(op.nombre || '').trim()) continue;
            const opNombre = String(op.nombre).trim();
            const precioAdicional = centavosABolivianos(bolivianosACentavos(op.precioAdicional ?? 0));
            const cantidadInsumo = validarCantidadBase(op.cantidadInsumo ?? 0, 'La cantidad de insumo', 0);
            const insumoId = op.insumoId ? Number(op.insumoId) : null;
            const insumoReemplazadoId = op.insumoReemplazadoId ? Number(op.insumoReemplazadoId) : null;
            const esDefault = op.esDefault ? 1 : 0;

            await runQuery(
                `INSERT INTO modificadores_opciones (grupo_id, nombre, insumo_id, cantidad_insumo, precio_adicional, insumo_reemplazado_id, es_default, activo)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
                [grupoId, opNombre, insumoId, cantidadInsumo, precioAdicional, insumoReemplazadoId, esDefault]
            );
        }

        return grupoId;
    });
}

async function actualizarGrupoModificadores(grupoId, datos, adminId) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede modificar grupos de complementos.');
    }

    const idNum = Number(grupoId);
    if (!Number.isFinite(idNum) || idNum <= 0) {
        throw new Error('ID de grupo de modificador inválido.');
    }

    const nombreLimpio = String(datos.nombre || '').trim();
    if (!nombreLimpio || nombreLimpio.length < 2) {
        throw new Error('Debes ingresar un nombre válido para el grupo (mínimo 2 caracteres).');
    }

    const tipoSeleccion = datos.tipoSeleccion === 'multiple' ? 'multiple' : 'unica';
    const esObligatorio = datos.esObligatorio ? 1 : 0;
    const opciones = Array.isArray(datos.opciones) ? datos.opciones : [];

    return await enTransaccion(async () => {
        await runQuery(
            `UPDATE grupos_modificadores
             SET nombre = $1, tipo_seleccion = $2, es_obligatorio = $3
             WHERE id = $4`,
            [nombreLimpio, tipoSeleccion, esObligatorio, idNum]
        );

        // Desactivar opciones anteriores del grupo
        await runQuery(`UPDATE modificadores_opciones SET activo = 0 WHERE grupo_id = $1`, [idNum]);

        for (const op of opciones) {
            if (!op || !String(op.nombre || '').trim()) continue;
            const opNombre = String(op.nombre).trim();
            const precioAdicional = centavosABolivianos(bolivianosACentavos(op.precioAdicional ?? 0));
            const cantidadInsumo = validarCantidadBase(op.cantidadInsumo ?? 0, 'La cantidad de insumo', 0);
            const insumoId = op.insumoId ? Number(op.insumoId) : null;
            const insumoReemplazadoId = op.insumoReemplazadoId ? Number(op.insumoReemplazadoId) : null;
            const esDefault = op.esDefault ? 1 : 0;

            if (op.id) {
                await runQuery(
                    `UPDATE modificadores_opciones
                     SET nombre = $1, insumo_id = $2, cantidad_insumo = $3, precio_adicional = $4,
                         insumo_reemplazado_id = $5, es_default = $6, activo = 1
                     WHERE id = $7 AND grupo_id = $8`,
                    [opNombre, insumoId, cantidadInsumo, precioAdicional, insumoReemplazadoId, esDefault, op.id, idNum]
                );
            } else {
                await runQuery(
                    `INSERT INTO modificadores_opciones (grupo_id, nombre, insumo_id, cantidad_insumo, precio_adicional, insumo_reemplazado_id, es_default, activo)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
                    [idNum, opNombre, insumoId, cantidadInsumo, precioAdicional, insumoReemplazadoId, esDefault]
                );
            }
        }

        return true;
    });
}

async function eliminarGrupoModificadores(grupoId, adminId) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede eliminar grupos de complementos.');
    }
    const idNum = Number(grupoId);
    return await enTransaccion(async () => {
        await runQuery(`UPDATE grupos_modificadores SET activo = 0 WHERE id = $1`, [idNum]);
        await runQuery(`UPDATE modificadores_opciones SET activo = 0 WHERE grupo_id = $1`, [idNum]);
        await runQuery(`DELETE FROM producto_grupos_modificadores WHERE grupo_id = $1`, [idNum]);
        return true;
    });
}

async function asignarModificadoresAProducto(productoId, grupoIds, adminId) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador puede asignar modificadores.');
    }
    const prodId = Number(productoId);
    if (!Number.isFinite(prodId) || prodId <= 0) {
        throw new Error('ID de producto inválido.');
    }
    const idsValidados = Array.isArray(grupoIds)
        ? grupoIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)
        : [];

    return await enTransaccion(async () => {
        await getQuery(`SELECT id FROM productos WHERE id = $1 FOR NO KEY UPDATE`, [prodId]);
        await runQuery(`DELETE FROM producto_grupos_modificadores WHERE producto_id = $1`, [prodId]);
        for (const gId of idsValidados) {
            await runQuery(
                `INSERT INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES ($1, $2)
                ON CONFLICT (producto_id, grupo_id) DO NOTHING`,
                [prodId, gId]
            );
        }
        return true;
    });
}

async function obtenerProductos() {
    const [productos, gruposModificadores, enlaces, todosInsumos, recetasTodas, componentesCombos] = await Promise.all([
        allQuery(`
            SELECT p.*, (SELECT COUNT(*) FROM recetas WHERE producto_id = p.id)::int AS num_ingredientes,
                   limite.*
            FROM productos p
            LEFT JOIN LATERAL (
                SELECT i.stock_actual / NULLIF(r.cantidad_requerida, 0) AS min_disponible,
                       i.nombre AS limitante_nombre, i.stock_actual AS limitante_stock,
                       i.unidad_medida AS limitante_unidad
                FROM recetas r
                JOIN insumos i ON r.insumo_id = i.id
                WHERE r.producto_id = p.id
                ORDER BY min_disponible ASC NULLS LAST, r.id ASC
                LIMIT 1
            ) limite ON TRUE
            WHERE p.activo = 1
            ORDER BY p.categoria, p.nombre
        `),
        obtenerGruposModificadores(true),
        allQuery(`SELECT producto_id, grupo_id FROM producto_grupos_modificadores`),
        allQuery(`SELECT id, nombre, unidad_medida, stock_actual, costo_por_unidad, fecha_vencimiento, stock_seguridad FROM insumos WHERE activo = 1`),
        allQuery(`
            SELECT r.producto_id, r.insumo_id, r.cantidad_requerida,
                   i.nombre as insumo_nombre, i.unidad_medida as insumo_unidad, i.costo_por_unidad as insumo_costo
            FROM recetas r
            LEFT JOIN insumos i ON r.insumo_id = i.id
        `),
        allQuery(`
            SELECT cc.combo_producto_id, cc.componente_producto_id, cc.cantidad,
                   p.nombre as componente_nombre, p.tipo_inventario as componente_tipo,
                   p.costo as componente_costo
            FROM combo_componentes cc
            INNER JOIN productos p ON cc.componente_producto_id = p.id
            WHERE p.activo = 1
        `)
    ]);

    const mapaGrupos = new Map(gruposModificadores.map((g) => [g.id, g]));
    const gruposPorProducto = {};
    for (const e of enlaces) {
        if (!gruposPorProducto[e.producto_id]) gruposPorProducto[e.producto_id] = [];
        gruposPorProducto[e.producto_id].push(e.grupo_id);
    }

    const mapaInsumos = new Map(todosInsumos.map((i) => [i.id, i]));
    const recetasPorProducto = {};
    for (const r of recetasTodas) {
        if (!recetasPorProducto[r.producto_id]) recetasPorProducto[r.producto_id] = [];
        recetasPorProducto[r.producto_id].push(r);
    }

    const componentesPorCombo = {};
    for (const cc of componentesCombos) {
        if (!componentesPorCombo[cc.combo_producto_id]) componentesPorCombo[cc.combo_producto_id] = [];
        componentesPorCombo[cc.combo_producto_id].push(cc);
    }

    // Mapa base de productos indexados por ID
    const mapaProductosBase = new Map(productos.map((p) => [p.id, p]));

    const ahora = new Date();

    return productos.map((p) => {
        let unidadesDisponibles = 0;
        let insumoLimitante = null;
        let estaVigente = true;
        let motivoNoVigente = null;

        if (p.tipo_inventario === 'libre') {
            unidadesDisponibles = Infinity;
        } else if (p.tipo_inventario === 'receta') {
            if (p.num_ingredientes === 0) {
                unidadesDisponibles = 0;
            } else {
                unidadesDisponibles = p.min_disponible !== null ? Math.max(0, Math.floor(p.min_disponible)) : 0;
                insumoLimitante = p.limitante_nombre
                    ? `${p.limitante_nombre} (${p.limitante_stock} ${p.limitante_unidad} disponibles)`
                    : null;
            }
        } else if (p.tipo_inventario === 'combo') {
            // Validar vigencia temporal si tiene fechas configuradas
            if (p.fecha_inicio_vigencia) {
                const fInicio = new Date(p.fecha_inicio_vigencia);
                if (!isNaN(fInicio.getTime()) && ahora < fInicio) {
                    estaVigente = false;
                    motivoNoVigente = `Promoción inicia el ${fInicio.toLocaleString()}`;
                }
            }
            if (p.fecha_fin_vigencia) {
                const fFin = new Date(p.fecha_fin_vigencia);
                if (!isNaN(fFin.getTime()) && ahora > fFin) {
                    estaVigente = false;
                    motivoNoVigente = `Promoción finalizó el ${fFin.toLocaleString()}`;
                }
            }

            const componentes = componentesPorCombo[p.id] || [];
            if (componentes.length === 0) {
                unidadesDisponibles = 0;
                insumoLimitante = 'Sin componentes definidos';
            } else {
                // Sumar el consumo de insumos de todos los componentes por unidad de combo.
                const insumosRequeridosCombo = {};
                for (const comp of componentes) {
                    const prodComp = mapaProductosBase.get(comp.componente_producto_id);
                    const cantComp = Number(comp.cantidad || 0);
                    if (!prodComp) continue;

                    if (prodComp.tipo_inventario === 'receta') {
                        const recs = recetasPorProducto[prodComp.id] || [];
                        for (const r of recs) {
                            const insumo = mapaInsumos.get(r.insumo_id);
                            if (!insumo) continue;
                            const cantTotalInsumo = Number((cantComp * r.cantidad_requerida).toFixed(4));
                            if (!insumosRequeridosCombo[r.insumo_id]) {
                                insumosRequeridosCombo[r.insumo_id] = {
                                    insumoId: r.insumo_id,
                                    nombre: insumo.nombre,
                                    unidad: insumo.unidad_medida,
                                    stock: Number(insumo.stock_actual || 0),
                                    requerido: 0
                                };
                            }
                            insumosRequeridosCombo[r.insumo_id].requerido = Number(
                                (insumosRequeridosCombo[r.insumo_id].requerido + cantTotalInsumo).toFixed(4)
                            );
                        }
                    }
                }

                let maxPorInventario = Infinity;
                let limitanteDetectado = null;

                // Evaluar limitantes de insumos
                for (const iId in insumosRequeridosCombo) {
                    const info = insumosRequeridosCombo[iId];
                    if (info.requerido > 0) {
                        const posible = Math.max(0, Math.floor(info.stock / info.requerido));
                        if (posible < maxPorInventario) {
                            maxPorInventario = posible;
                            limitanteDetectado = `${info.nombre} (${info.stock} ${info.unidad} disponibles)`;
                        }
                    }
                }

                // Aplicar restricción de límite máximo si está activo
                if (Number(p.limite_maximo_activo) === 1) {
                    const restante = Math.max(0, Math.floor(p.limite_unidades_restante ?? 0));
                    unidadesDisponibles = Math.min(maxPorInventario, restante);
                    if (restante <= 0) {
                        insumoLimitante = 'Límite de venta alcanzado (0 combos restantes)';
                    } else if (restante < maxPorInventario) {
                        insumoLimitante = `Límite configurado (${restante} restantes)`;
                    } else {
                        insumoLimitante = limitanteDetectado;
                    }
                } else {
                    unidadesDisponibles = maxPorInventario;
                    insumoLimitante = limitanteDetectado;
                }
            }
        }

        const idsGrupos = gruposPorProducto[p.id] || [];
        const gruposAsignados = idsGrupos
            .map((id) => mapaGrupos.get(id))
            .filter(Boolean);

        const {
            num_ingredientes,
            min_disponible,
            limitante_nombre,
            limitante_stock,
            limitante_unidad,
            ...productoLimpio
        } = p;

        return {
            ...productoLimpio,
            receta: recetasPorProducto[p.id] || [],
            unidades_disponibles: unidadesDisponibles,
            insumo_limitante: insumoLimitante,
            esta_vigente: estaVigente,
            motivo_no_vigente: motivoNoVigente,
            componentes_combo: componentesPorCombo[p.id] || [],
            grupos_modificadores_ids: idsGrupos,
            grupos_modificadores: gruposAsignados,
            fecha_vencimiento: p.tipo_inventario === 'receta' && (recetasPorProducto[p.id] || []).length === 1
                ? mapaInsumos.get(recetasPorProducto[p.id][0].insumo_id)?.fecha_vencimiento || null
                : null,
        };
    });
}

/**
 * Actualiza los datos comerciales de un producto, sus recetas y sus componentes de combo.
 */
async function actualizarProducto(prodId, datos = {}, usuarioId = null) {
    if (!['string', 'number'].includes(typeof prodId) || !/^[1-9]\d*$/.test(prodId)) {
        throw new Error('ID de producto inválido.');
    }

    return enTransaccionProducto(async () => {
        const prod = await getQuery(`SELECT * FROM productos WHERE id = $1 AND activo = 1 FOR NO KEY UPDATE`, [prodId]);
        if (!prod) {
            throw new Error('Producto no encontrado o inactivo.');
        }

        const codigo = codigoBarrasParaGuardar(datos.codigoBarras, prod.codigo_barras);
        const nombreFinal = datos.nombre !== undefined ? String(datos.nombre).trim() : prod.nombre;
        if (!nombreFinal) {
            throw new Error('El nombre del producto no puede estar vacío.');
        }

        const precioFinal = datos.precio !== undefined
            ? redondear2(numeroNoNegativo(datos.precio, 'El precio del producto'))
            : prod.precio;

        // Normalizar categorías si se proporcionan
        let catFinal = prod.categoria;
        if (datos.categorias !== undefined || datos.categoria !== undefined) {
            let listaCategorias = [];
            if (Array.isArray(datos.categorias) && datos.categorias.length > 0) {
                listaCategorias = datos.categorias;
            } else if (Array.isArray(datos.categoria)) {
                listaCategorias = datos.categoria;
            } else if (typeof datos.categoria === 'string' && datos.categoria.trim() !== '') {
                listaCategorias = datos.categoria.split(',').map((c) => c.trim()).filter(Boolean);
            }

            listaCategorias = listaCategorias
                .map((c) => String(c).trim())
                .filter((c) => c !== '' && c.toLowerCase() !== 'todas');

            const catsUnicas = [];
            const seenCats = new Set();
            for (const c of listaCategorias) {
                if (!seenCats.has(c.toLowerCase())) {
                    seenCats.add(c.toLowerCase());
                    catsUnicas.push(c);
                }
            }
            catFinal = catsUnicas.join(', ');

            for (const c of catsUnicas) {
                await runQuery(INSERTAR_CATEGORIA, [c]);
            }
        }

        await runQuery(
            `UPDATE productos
             SET nombre = $1, precio = $2, categoria = $3, codigo_barras = $5
             WHERE id = $4`,
            [nombreFinal, precioFinal, catFinal, prodId, codigo]
        );

        // Si es receta y se envían insumosReceta, reemplazar atómicamente y recalcular costos
        if (prod.tipo_inventario === 'receta') {
            const insumosReceta = Array.isArray(datos.insumosReceta)
                ? datos.insumosReceta
                : (Array.isArray(datos.receta) ? datos.receta : (Array.isArray(datos.insumos) ? datos.insumos : null));

            if (insumosReceta !== null) {
                if (insumosReceta.length === 0) {
                    throw new Error('Debes agregar al menos un insumo para la receta o ensamblaje.');
                }
                if (insumosReceta.length > 30) {
                    throw new Error('Límite excedido: No se pueden agregar más de 30 insumos en una sola receta.');
                }

                await runQuery(`DELETE FROM recetas WHERE producto_id = $1`, [prodId]);
                const insumosUnicos = new Set();

                for (const ing of insumosReceta) {
                    if (!ing) continue;
                    const insumoId = Number(ing.insumoId || ing.insumo_id);
                    if (!insumoId) continue;
                    if (insumosUnicos.has(insumoId)) {
                        throw new Error(`El insumo ID ${insumoId} está duplicado en la receta.`);
                    }
                    insumosUnicos.add(insumoId);

                    const insumo = await getQuery(`SELECT id, nombre, unidad_medida FROM insumos WHERE id = $1 AND activo = 1`, [insumoId]);
                    if (!insumo) {
                        throw new Error(`El insumo con ID ${insumoId} no existe o está inactivo.`);
                    }

                    const cantVal = validarCantidadBase(ing.cantidad ?? ing.cantidad_requerida, `La cantidad del insumo ${insumo.nombre}`);
                    const unidadOrigen = ing.unidadReceta || ing.unidad_medida || ing.insumo_unidad;
                    const cantidadConvertidaAlmacen = unidadOrigen
                        ? validarCantidadBase(convertirCantidadMedida(cantVal, unidadOrigen, insumo.unidad_medida))
                        : cantVal;

                    await runQuery(
                        `INSERT INTO recetas (producto_id, insumo_id, cantidad_requerida) VALUES ($1, $2, $3)`,
                        [prodId, insumoId, cantidadConvertidaAlmacen]
                    );
                }

                await recalcularCostoProductoPorReceta(prodId);
                await recalcularCostoCombosQueContienenProducto(prodId);
            }
        }

        // Si es combo y se envían componentes, actualizar combo_componentes y recalcular costo
        if (prod.tipo_inventario === 'combo') {
            const componentes = Array.isArray(datos.componentesCombo)
                ? datos.componentesCombo
                : (Array.isArray(datos.componentes) ? datos.componentes : (Array.isArray(datos.componentes_combo) ? datos.componentes_combo : null));

            if (componentes !== null) {
                const componentesLimpios = componentes.filter((c) => c && (c.productoId || c.componente_producto_id) && Number(c.cantidad) > 0);
                if (componentesLimpios.length === 0) {
                    throw new Error('Debes agregar al menos un producto componente con cantidad mayor a 0 para el combo.');
                }
                if (componentesLimpios.length > 20) {
                    throw new Error('Límite excedido: No se pueden agregar más de 20 componentes en un solo combo.');
                }

                await runQuery(`DELETE FROM combo_componentes WHERE combo_producto_id = $1`, [prodId]);
                const componentesUnicos = new Set();

                for (const comp of componentesLimpios) {
                    const compProdId = Number(comp.productoId || comp.componente_producto_id);
                    if (String(compProdId) === String(prodId)) {
                        throw new Error('Un combo no puede contenerse a sí mismo.');
                    }
                    if (componentesUnicos.has(compProdId)) {
                        throw new Error(`El producto ID ${compProdId} está duplicado en los componentes del combo.`);
                    }
                    componentesUnicos.add(compProdId);

                    const productoComp = await getQuery(`SELECT id, nombre, tipo_inventario FROM productos WHERE id = $1 AND activo = 1`, [compProdId]);
                    if (!productoComp) {
                        throw new Error(`El producto componente con ID ${compProdId} no existe o está inactivo.`);
                    }
                    if (productoComp.tipo_inventario === 'combo') {
                        throw new Error(`El producto "${productoComp.nombre}" es un combo. No se permiten combos anidados.`);
                    }

                    const cantVal = validarCantidadBase(comp.cantidad, `La cantidad del componente ${productoComp.nombre}`);
                    await runQuery(
                        `INSERT INTO combo_componentes (combo_producto_id, componente_producto_id, cantidad) VALUES ($1, $2, $3)`,
                        [prodId, compProdId, cantVal]
                    );
                }

                await recalcularCostoCombo(prodId);
            }

            if (datos.limiteMaximoActivo !== undefined || datos.limite_maximo_activo !== undefined) {
                const limiteActivo = (datos.limiteMaximoActivo ?? datos.limite_maximo_activo) ? 1 : 0;
                let limiteTotal = prod.limite_unidades_total;
                let limiteRestante = prod.limite_unidades_restante;
                if (limiteActivo) {
                    const lInput = datos.limiteUnidadesTotal ?? datos.limite_unidades_total;
                    if (lInput !== undefined) {
                        limiteTotal = Math.floor(numeroPositivo(lInput, 'La cantidad máxima de venta del combo'));
                        limiteRestante = limiteTotal;
                    }
                } else {
                    limiteTotal = null;
                    limiteRestante = null;
                }
                await runQuery(
                    `UPDATE productos SET limite_maximo_activo = $1, limite_unidades_total = $2, limite_unidades_restante = $3 WHERE id = $4`,
                    [limiteActivo, limiteTotal, limiteRestante, prodId]
                );
            }

            if (datos.fechaInicioVigencia !== undefined || datos.fecha_inicio_vigencia !== undefined ||
                datos.fechaFinVigencia !== undefined || datos.fecha_fin_vigencia !== undefined) {
                const fIni = (datos.fechaInicioVigencia ?? datos.fecha_inicio_vigencia) || null;
                const fFin = (datos.fechaFinVigencia ?? datos.fecha_fin_vigencia) || null;
                if (fIni && fFin && new Date(fIni) > new Date(fFin)) {
                    throw new Error('La fecha y hora de inicio de vigencia no puede ser posterior a la fecha y hora final.');
                }
                await runQuery(
                    `UPDATE productos SET fecha_inicio_vigencia = $1, fecha_fin_vigencia = $2 WHERE id = $3`,
                    [fIni ? String(fIni).trim() : null, fFin ? String(fFin).trim() : null, prodId]
                );
            }
        }

        // Recalcular los combos que contienen este producto.
        await recalcularCostoCombosQueContienenProducto(prodId);

        return await getQuery(`SELECT * FROM productos WHERE id = $1`, [prodId]);
    });
}

/**
 * Da de baja lógica a un producto o receta del catálogo (activo = 0).
 * Protege la integridad de ventas históricas y valida que no forme parte de combos activos.
 */
async function eliminarProducto(productoId, adminId) {
    const prodId = Number(productoId);
    if (!prodId || isNaN(prodId)) throw new Error('ID de producto inválido.');

    return await enTransaccion(async () => {
        const prod = await getQuery(`SELECT * FROM productos WHERE id = $1 AND activo = 1 FOR NO KEY UPDATE`, [prodId]);
        if (!prod) throw new Error('El artículo no existe o ya fue eliminado del catálogo.');

        // Verificar si forma parte de algún combo activo
        const combosQueLoUsan = await allQuery(
            `SELECT p.nombre 
             FROM combo_componentes cc
             JOIN productos p ON cc.combo_producto_id = p.id
             WHERE cc.componente_producto_id = $1 AND p.activo = 1`,
            [prodId]
        );
        if (combosQueLoUsan.length > 0) {
            const nombres = combosQueLoUsan.map((c) => `"${c.nombre}"`).join(', ');
            throw new Error(`No se puede eliminar el artículo porque forma parte del combo activo: ${nombres}.`);
        }

        // Baja lógica: preservar trazabilidad contable y de movimientos
        await runQuery(`UPDATE productos SET activo = 0 WHERE id = $1`, [prodId]);

        return { id: prodId, nombre: prod.nombre, eliminado: true };
    });
}

module.exports = {
    FACTORES_CONVERSION_METRICA,
    convertirCantidadMedida,
    recalcularCostoCombo,
    recalcularCostoCombosQueContienenProducto,
    recalcularCostoProductoPorReceta,
    asignarIngredienteReceta,
    obtenerCategorias,
    crearCategoria,
    crearProductoConInsumos,
    actualizarProducto,
    eliminarProducto,
    obtenerGruposModificadores,
    crearGrupoModificadores,
    actualizarGrupoModificadores,
    eliminarGrupoModificadores,
    asignarModificadoresAProducto,
    obtenerProductos
};
