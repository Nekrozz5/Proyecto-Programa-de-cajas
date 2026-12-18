const { validarCantidadBase, validarEnvases, calcularCantidadBase, sumarCantidades } = require('./costos');

const rolesConteo = ['admin', 'propietario', 'developer'];

function rechazar(mensaje, status = 400) {
    throw Object.assign(new Error(mensaje), { status });
}

function campos(datos, permitidos) {
    if (!datos || typeof datos !== 'object' || Array.isArray(datos)
        || Object.keys(datos).some(campo => !permitidos.includes(campo))) {
        rechazar('Campos de conteo inválidos.');
    }
}

function idLocal(valor) {
    if (!['string', 'number'].includes(typeof valor) || !/^[1-9]\d*$/.test(valor)
        || !Number.isSafeInteger(Number(valor))) rechazar('Identificador de inventario inválido.');
    return String(valor);
}

function normalizarCaptura(datos) {
    if (datos === null) return null;
    campos(datos, ['presentacionId', 'envasesCerrados', 'sueltosBase']);
    const presentacionId = datos.presentacionId == null ? null : idLocal(datos.presentacionId);
    const envasesCerrados = validarEnvases(datos.envasesCerrados === undefined ? 0 : datos.envasesCerrados, true);
    if (envasesCerrados > 2147483647) rechazar('Demasiados envases.');
    if (envasesCerrados && !presentacionId) rechazar('Selecciona la presentación de los envases.');
    // Incluso con envases, el cero en sueltos debe ser explícito.
    const sueltosBase = validarCantidadBase(datos.sueltosBase, 'La cantidad suelta', 0);
    return { presentacionId, envasesCerrados, sueltosBase };
}

function solicitudConteo(tipo, datos) {
    const camposPorTipo = {
        consultar: [], iniciar: [], guardar: ['version', 'insumoId', 'captura'],
        recontar: ['version', 'insumoId'], confirmar: ['version', 'motivo'], cancelar: ['version', 'motivo']
    };
    campos(datos, ['sesionId', ...camposPorTipo[tipo]]);
    if (tipo === 'consultar' && datos.sesionId === undefined) return { sesionId: null };
    if (typeof datos.sesionId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(datos.sesionId)) {
        rechazar('Identificador de sesión de conteo inválido.');
    }
    const sesionId = datos.sesionId.toLowerCase();
    if (tipo === 'consultar' || tipo === 'iniciar') return { sesionId };
    const { version } = datos;
    if (!Number.isInteger(version) || version < 0 || version >= 2147483647) rechazar('Versión de conteo inválida.');
    const orden = { tipo };
    if (tipo === 'guardar' || tipo === 'recontar') {
        orden.insumoId = idLocal(datos.insumoId);
        if (tipo === 'guardar') orden.captura = normalizarCaptura(datos.captura);
    } else {
        const motivo = typeof datos.motivo === 'string' ? datos.motivo.trim() : '';
        if (motivo.length < 3 || motivo.length > 500 || motivo.includes('\0')) rechazar('Indica un motivo de 3 a 500 caracteres.');
        orden.motivo = motivo;
    }
    return { sesionId, version, orden };
}

function calcularLinea(saldoCorte, presentaciones, captura) {
    if (captura === null) return { conteoBase: null, diferencia: null };
    const { presentacionId, envasesCerrados, sueltosBase } = captura;
    const empaque = presentaciones.find(p => p.id === presentacionId);
    if (presentacionId && !empaque) rechazar('La presentación no pertenece al insumo en este corte.');
    const factor = empaque ? validarCantidadBase(empaque.cantidadBase, 'El contenido nominal') : 0;
    const conteoBase = calcularCantidadBase(envasesCerrados, factor, sueltosBase);
    return { conteoBase, diferencia: sumarCantidades(conteoBase, -saldoCorte) };
}

module.exports = { rolesConteo, rechazar, solicitudConteo, calcularLinea };
