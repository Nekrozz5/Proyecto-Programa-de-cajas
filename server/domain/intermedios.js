const { validarCantidadBase, validarCostoInsumo, sumarCantidades, valorarProduccion } = require('./costos');

function conflicto(mensaje) {
    throw Object.assign(new Error(mensaje), { status: 409 });
}

function entero(valor, campo, minimo = 1) {
    if ((typeof valor !== 'string' && typeof valor !== 'number') || !/^\d+$/.test(valor)
        || !Number.isSafeInteger(Number(valor)) || Number(valor) < minimo) {
        throw new TypeError(`${campo} inválido.`);
    }
    return Number(valor);
}

function unidad(valor) {
    if (typeof valor !== 'string' || !valor.trim()) throw new TypeError('Indica la unidad base del insumo.');
    return valor.trim();
}

function validarCampos(datos, campos) {
    if (!datos || typeof datos !== 'object' || Array.isArray(datos)
        || Object.keys(datos).some(k => !campos.includes(k))) {
        throw new TypeError('Campos de producción inválidos.');
    }
}

function normalizarFormula(datos) {
    validarCampos(datos, ['salidaId', 'version', 'unidadSalida', 'rendimientoEsperado', 'componentes']);
    const salidaId = entero(datos.salidaId, 'ID de salida');
    if (!Array.isArray(datos.componentes) || !datos.componentes.length) {
        throw new TypeError('La fórmula requiere al menos un componente.');
    }
    const ids = new Set();
    const componentes = Array.from(datos.componentes, linea => {
        validarCampos(linea, ['insumoId', 'unidad', 'cantidad']);
        const insumoId = entero(linea.insumoId, 'ID de componente');
        if (insumoId === salidaId) throw new TypeError('La fórmula no puede consumir su propia salida.');
        if (ids.has(insumoId)) throw new TypeError('Componente repetido en la fórmula.');
        ids.add(insumoId);
        return { insumoId, unidad: unidad(linea.unidad), cantidad: validarCantidadBase(linea.cantidad) };
    });
    return {
        salidaId, version: entero(datos.version, 'Número de versión', 0),
        unidadSalida: unidad(datos.unidadSalida),
        rendimientoEsperado: validarCantidadBase(datos.rendimientoEsperado, 'El rendimiento esperado'),
        componentes: componentes.sort((a, b) => a.insumoId - b.insumoId)
    };
}

function validarSinCiclos(formula, vigentes) {
    const porSalida = new Map(vigentes.map(f => [f.salidaId, f.componentes]));
    const pendientes = [...formula.componentes];
    const visitados = new Set();
    while (pendientes.length) {
        const { insumoId } = pendientes.pop();
        if (insumoId === formula.salidaId) conflicto('La fórmula crearía un ciclo de producción.');
        if (visitados.has(insumoId)) continue;
        visitados.add(insumoId);
        for (const linea of porSalida.get(insumoId) || []) pendientes.push(linea);
    }
}

function validarClave(clave) {
    if (typeof clave !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(clave)) {
        throw new TypeError('La clave de elaboración debe ser un UUID.');
    }
    return clave.toLowerCase();
}

function normalizarElaboracion(datos, confirmar) {
    const campos = ['salidaId', 'version', 'rendimientoReal'];
    if (confirmar) campos.push('clave');
    validarCampos(datos, campos);
    return {
        salidaId: entero(datos.salidaId, 'ID de salida'),
        version: entero(datos.version, 'Número de versión'),
        rendimientoReal: validarCantidadBase(datos.rendimientoReal, 'El rendimiento real'),
        ...(confirmar && { clave: validarClave(datos.clave) })
    };
}

function verificarInsumos(formula, insumos) {
    const mapa = new Map(insumos.map(i => [Number(i.id), i]));
    function verificar(id, unidadBase) {
        const fila = mapa.get(id);
        if (!fila) conflicto(`El insumo #${id} no existe o está inactivo.`);
        if (fila.unidad_medida !== unidadBase) conflicto(`Revisa la unidad base del insumo #${id}.`);
    }
    verificar(formula.salidaId, formula.unidadSalida);
    for (const linea of formula.componentes) verificar(linea.insumoId, linea.unidad);
    return mapa;
}

// El rendimiento real cambia el costo por unidad, nunca las cantidades ya usadas.
function planificarElaboracion(formula, rendimientoReal, insumos) {
    const mapa = verificarInsumos(formula, insumos);
    function existencias(id) {
        const fila = mapa.get(id);
        return {
            nombre: fila.nombre,
            stockAnterior: validarCantidadBase(fila.stock_actual, 'El saldo', -Infinity),
            cpp: validarCostoInsumo(fila.costo_por_unidad)
        };
    }
    const salida = existencias(formula.salidaId);
    const componentes = formula.componentes.map(linea => {
        const base = existencias(linea.insumoId);
        const stockResultante = sumarCantidades(base.stockAnterior, -linea.cantidad);
        return { ...linea, ...base, stockResultante, faltante: Math.max(0, -stockResultante) };
    });
    const { importes, ...costos } = valorarProduccion(componentes, rendimientoReal, salida.stockAnterior, salida.cpp);
    return {
        ...formula, ...salida, ...costos, rendimientoReal,
        merma: Math.max(0, sumarCantidades(formula.rendimientoEsperado, -rendimientoReal)),
        disponible: componentes.every(c => c.faltante === 0),
        componentes: componentes.map((c, i) => ({ ...c, importe: importes[i] }))
    };
}

module.exports = {
    entero, conflicto, validarClave, normalizarFormula, validarSinCiclos,
    normalizarElaboracion, verificarInsumos, planificarElaboracion
};
