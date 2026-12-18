const { ROLES_COMPRAS } = require('./ordenes');

function invalido(mensaje) {
    throw Object.assign(new Error(mensaje), { status: 400 });
}

function identificador(valor, campo) {
    if ((typeof valor !== 'number' && typeof valor !== 'string') ||
        !/^\d+$/.test(String(valor)) || !Number.isSafeInteger(Number(valor)) || Number(valor) <= 0) {
        invalido(`${campo} inválido.`);
    }
    return Number(valor);
}

function fecha(valor, campo) {
    if (valor == null || valor === '') return null;
    if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor) || valor.startsWith('0000')) {
        invalido(`${campo} debe tener formato AAAA-MM-DD.`);
    }
    const fechaUtc = new Date(`${valor}T00:00:00Z`);
    if (!Number.isFinite(fechaUtc.getTime()) || fechaUtc.toISOString().slice(0, 10) !== valor) {
        invalido(`${campo} no es una fecha válida.`);
    }
    return valor;
}

function normalizarFiltrosPrecios(filtros) {
    if (!filtros || typeof filtros !== 'object' || Array.isArray(filtros)) invalido('Filtros inválidos.');
    const insumoId = identificador(filtros.insumoId, 'Insumo');
    const desde = fecha(filtros.desde, 'Desde');
    const hasta = fecha(filtros.hasta, 'Hasta');
    if (desde && hasta && desde > hasta) invalido('El intervalo de fechas es inválido.');
    const proveedorClave = filtros.proveedorClave ?? null;
    if (proveedorClave !== null && (typeof proveedorClave !== 'string' ||
        !/^(nit:.+|proveedor:[1-9]\d*|sin-identificar:[1-9]\d*)$/.test(proveedorClave) || proveedorClave.length > 500)) {
        invalido('Proveedor inválido.');
    }
    const limite = identificador(filtros.limite ?? 100, 'Límite');
    if (limite > 200) invalido('El límite máximo es 200 compras.');
    const antesDe = filtros.antesDe == null ? null : identificador(filtros.antesDe, 'Cursor');
    return { insumoId, desde, hasta, proveedorClave, limite, antesDe };
}

module.exports = { ROLES_COMPRAS, normalizarFiltrosPrecios };
