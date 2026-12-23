// El terminador del lector pertenece a la captura. Nunca recortar ni convertir a número.
function validarCodigoBarras(codigo) {
    if (typeof codigo !== 'string' || !/^[!-~]{1,128}$/.test(codigo)) {
        throw Object.assign(new Error('El código de barras debe tener de 1 a 128 caracteres ASCII visibles sin espacios.'), { status: 400 });
    }
    return codigo;
}

function codigoBarrasParaGuardar(codigo, anterior = null) {
    if (codigo === undefined) return anterior;
    if (codigo === null || codigo === '') return null;
    return validarCodigoBarras(codigo);
}

// Las coincidencias proceden del catálogo del negocio autenticado, incluidas las bajas.
function resolverLectura(codigo, coincidencias) {
    validarCodigoBarras(codigo);
    if (!Array.isArray(coincidencias)) return { estado: 'sin_catalogo' };
    const exactas = coincidencias.filter((p) => p?.codigo_barras === codigo);
    if (!exactas.length) return { estado: 'desconocido' };
    if (exactas.length > 1) return { estado: 'duplicado' };

    const producto = exactas[0];
    if (producto.activo !== 1) return { estado: 'inactivo' };
    if (producto.esta_vigente === false) return { estado: 'fuera_de_vigencia' };
    if (producto.disponible === false) return { estado: 'no_disponible' };
    if (producto.id == null || producto.esta_vigente !== true || typeof producto.tiene_modificadores !== 'boolean') {
        return { estado: 'sin_catalogo' };
    }
    return {
        estado: producto.tiene_modificadores ? 'seleccionar_opciones' : 'agregar',
        productoId: producto.id,
        codigoBarras: codigo,
        cantidad: 1
    };
}

module.exports = { validarCodigoBarras, codigoBarrasParaGuardar, resolverLectura };
