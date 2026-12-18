const { errorMesa, referenciaCuenta } = require('./mesas');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const campos = new Set([
    'tenantIdEsperado', 'cajaId', 'apertura', 'cuentaId', 'mesaId', 'version',
    'destinoId', 'versionDestino', 'claveTraslado', 'motivo'
]);

function solicitudTraslado(datos, tenantId) {
    if (!datos || typeof datos !== 'object' || Array.isArray(datos) ||
        Object.keys(datos).some(campo => !campos.has(campo))) {
        throw errorMesa(400, 'Datos de traslado inválidos.');
    }
    if (datos.tenantIdEsperado !== tenantId) {
        throw errorMesa(403, 'El negocio de la cuenta no coincide con la sesión.');
    }
    const ref = referenciaCuenta(datos);
    if (ref.version < 1 || datos.versionDestino !== 0) {
        throw errorMesa(409, 'Selecciona una cuenta guardada y una mesa libre. Recarga las mesas.');
    }
    if (![datos.destinoId, datos.claveTraslado].every(id => typeof id === 'string' && UUID.test(id))) {
        throw errorMesa(400, 'Destino o clave de traslado inválidos.');
    }
    const destinoId = datos.destinoId.toLowerCase();
    if (destinoId === ref.mesaId.toLowerCase()) throw errorMesa(400, 'Selecciona otra mesa.');
    const motivo = typeof datos.motivo === 'string' ? datos.motivo.trim() : '';
    if (!motivo || motivo.length > 500 || motivo.includes('\0')) {
        throw errorMesa(400, 'Indica un motivo de traslado de hasta 500 caracteres.');
    }
    return { ...ref, destinoId, claveTraslado: datos.claveTraslado.toLowerCase(), motivo };
}

module.exports = { solicitudTraslado };
