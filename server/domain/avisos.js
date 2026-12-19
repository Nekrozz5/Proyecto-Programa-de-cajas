const ORIGENES = {
    stock: { tipo: 'insumo', titulo: 'Reposición de inventario' },
    vencimiento: { tipo: 'insumo', titulo: 'Vencimiento de insumo' },
    anulacion: { tipo: 'venta', titulo: 'Anulación de venta' },
    descuento: { tipo: 'venta', titulo: 'Descuento en venta' }
};
const PRIORIDADES = ['baja', 'media', 'alta'];
const LIMITE = 50;

function errorAviso(status, mensaje) {
    return Object.assign(new Error(mensaje), { status });
}

function validar(condicion) {
    if (!condicion) throw errorAviso(400, 'Parámetros de aviso inválidos.');
}

function campos(datos, permitidos) {
    validar(datos && Object.getPrototypeOf(datos) === Object.prototype &&
        Object.keys(datos).every(clave => permitidos.includes(clave)));
}

// Los BIGINT de PostgreSQL viajan como texto para conservar toda la precisión.
function idAviso(valor) {
    validar(typeof valor === 'string' || Number.isSafeInteger(valor));
    validar(/^[1-9][0-9]{0,18}$/.test(valor) && BigInt(valor) <= 9223372036854775807n);
    return String(valor);
}

function validarOrigen(origen) {
    validar(typeof origen === 'string' && Object.hasOwn(ORIGENES, origen));
}

function validarIncidencia(datos, emision = false) {
    campos(datos, emision ? ['origen', 'incidencia', 'prioridad', 'objetoId'] : ['origen', 'incidencia']);
    const { origen, incidencia, prioridad } = datos;
    validarOrigen(origen);
    validar(typeof incidencia === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,119}$/.test(incidencia));
    if (!emision) return { origen, incidencia };
    validar(PRIORIDADES.includes(prioridad));
    return { origen, incidencia, prioridad, objetoId: idAviso(datos.objetoId), tipo: ORIGENES[origen].tipo };
}

function validarVista(datos, vista, permitidos) {
    campos(datos, ['vista', ...permitidos]);
    if (datos.vista !== vista) throw errorAviso(409, 'La vista de avisos cambió. Vuelve a cargarla.');
}

function filtrosAvisos(datos, vista) {
    validarVista(datos, vista, ['estado', 'origen', 'prioridad', 'antesDe', 'limite']);
    const { estado = 'activos', origen, prioridad, antesDe, limite = 20 } = datos;
    validar(['activos', 'pendientes', 'resueltos', 'todos'].includes(estado));
    if (origen !== undefined) validarOrigen(origen);
    if (prioridad !== undefined) validar(PRIORIDADES.includes(prioridad));
    validar(Number.isInteger(limite) && limite >= 1 && limite <= LIMITE);
    return { estado, origen, prioridad, antesDe: antesDe === undefined ? null : idAviso(antesDe), limite };
}

function idsLectura(datos, vista) {
    validarVista(datos, vista, ['ids']);
    validar(Array.isArray(datos.ids) && datos.ids.length > 0 && datos.ids.length <= LIMITE);
    return [...new Set(Array.from(datos.ids, idAviso))];
}

function presentarAviso(fila, detalle = false) {
    const { tipo, titulo } = ORIGENES[fila.origen];
    return {
        id: fila.id, origen: fila.origen, prioridad: fila.prioridad, titulo,
        abiertoEn: fila.abierto_en.toISOString(),
        resueltoEn: fila.resuelto_en?.toISOString() ?? null,
        leidoEn: fila.leido_en?.toISOString() ?? null,
        pendiente: !fila.resuelto_en && !fila.leido_en,
        ...(detalle ? { objeto: { tipo, id: fila.insumo_id ?? fila.movimiento_id } } : {})
    };
}

module.exports = {
    errorAviso, idAviso, validarIncidencia, validarVista, filtrosAvisos, idsLectura, presentarAviso
};
