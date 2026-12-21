const CAMBIOS_USUARIO = [
    'alta_usuario', 'baja_usuario', 'cambio_credencial',
    'permiso_fiscal_habilitado', 'permiso_fiscal_deshabilitado'
];
const TIPOS = ['reapertura', 'anulacion', 'correccion_compra', 'descuento_autorizado', ...CAMBIOS_USUARIO];
const ORIGENES = ['eventos_auditoria', 'movimientos', 'movimientos_insumos', 'autorizaciones_descuento'];

function exigir(condicion, mensaje) {
    if (!condicion) throw Object.assign(new Error(mensaje), { status: 400 });
}

function objetoValido(objeto, claves) {
    return objeto !== null && typeof objeto === 'object' && !Array.isArray(objeto)
        && Object.keys(objeto).every(clave => claves.includes(clave));
}

function fechaValida(valor) {
    return typeof valor === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(valor)
        && Number.isFinite(Date.parse(valor)) && new Date(valor).toISOString().slice(0, 10) === valor;
}

function idValido(valor) {
    return (typeof valor === 'string' || Number.isSafeInteger(valor))
        && /^[1-9]\d{0,18}$/.test(valor) && BigInt(valor) <= 9223372036854775807n;
}

function validarFiltros(filtros = {}) {
    exigir(objetoValido(filtros, ['desde', 'hasta', 'usuarioId', 'tipo', 'limite', 'cursor']),
        'Filtros de historial inválidos.');
    const { desde = null, hasta = null, usuarioId = null, tipo = null, limite = 50, cursor = null } = filtros;
    exigir((desde === null || fechaValida(desde)) && (hasta === null || fechaValida(hasta))
        && (!desde || !hasta || desde <= hasta), 'Periodo de historial inválido.');
    exigir(usuarioId === null || idValido(usuarioId), 'Usuario de historial inválido.');
    exigir(tipo === null || TIPOS.includes(tipo), 'Tipo de historial inválido.');
    exigir(Number.isInteger(limite) && limite >= 1 && limite <= 100, 'Límite de historial inválido.');
    if (cursor !== null) {
        exigir(objetoValido(cursor, ['instante', 'origen', 'idOrigen'])
            && typeof cursor.instante === 'string'
            && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(cursor.instante)
            && fechaValida(cursor.instante.slice(0, 10))
            && ORIGENES.includes(cursor.origen) && idValido(cursor.idOrigen), 'Cursor de historial inválido.');
    }
    return { desde, hasta, usuarioId, tipo, limite, cursor };
}

// El motivo es texto libre en las fuentes históricas. Omitirlo entero
// ante indicios de credenciales, identificadores privados o datos de contacto.
function motivoVisible(motivo) {
    const texto = motivo?.trim();
    if (!texto || texto.length > 200 || /[=@{}$]|\d{4}|https?:|[\r\n]/i.test(texto)
        || /\b(pin|clave|contraseña|password|token|secreto|correo|celular|teléfono|nit|ci|cuf)\b/i.test(texto)) {
        return null;
    }
    return texto;
}

function paginar(filas, limite) {
    const eventos = filas.slice(0, limite).map(fila => ({
        ...fila, id: fila.origen + ':' + fila.idOrigen, resultado: 'confirmado', motivo: motivoVisible(fila.motivo)
    }));
    const { instante, origen, idOrigen } = eventos.at(-1) ?? {};
    return { eventos, siguienteCursor: filas.length > limite ? { instante, origen, idOrigen } : null };
}

module.exports = { CAMBIOS_USUARIO, validarFiltros, paginar };
