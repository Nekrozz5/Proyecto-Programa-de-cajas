const { bolivianosACentavos, centavosABolivianos, cocienteYRestoCentavos } = require('../../lib/dinero');

function errorPropina(status, mensaje) {
    return Object.assign(new Error(mensaje), { status });
}

function idPositivo(valor) {
    if (!(typeof valor === 'number' || (typeof valor === 'string' && /^[1-9]\d*$/.test(valor))) ||
        !Number.isSafeInteger(Number(valor)) || Number(valor) < 1) {
        throw errorPropina(422, 'Identificador de propina, turno o beneficiario inválido.');
    }
    return Number(valor);
}

function normalizarPropina(datos) {
    if (datos === undefined) return null;
    let centavos;
    try {
        centavos = bolivianosACentavos(datos?.importe);
    } catch {
        throw errorPropina(422, 'Indica una propina no negativa en centavos exactos.');
    }
    if (!centavos) return null;
    if (!['efectivo', 'qr'].includes(datos.medio) || datos.confirmada !== true) {
        throw errorPropina(422, 'Confirma la propina voluntaria y su medio (efectivo o QR).');
    }
    return { importe: centavosABolivianos(centavos), medio: datos.medio };
}

function beneficiariosOrdenados(ids) {
    if (!Array.isArray(ids) || !ids.length) throw errorPropina(422, 'Indica los beneficiarios.');
    const ordenados = Array.from(ids, idPositivo).sort((a, b) => a - b);
    if (new Set(ordenados).size !== ordenados.length) throw errorPropina(422, 'Beneficiarios duplicados.');
    return ordenados;
}

function repartirPropina(importe, ids) {
    const ordenados = beneficiariosOrdenados(ids);
    const { cociente, resto } = cocienteYRestoCentavos(bolivianosACentavos(importe), 1, ordenados.length);
    if (!cociente) throw errorPropina(422, 'Se requiere al menos un centavo por beneficiario.');
    return ordenados.map((usuarioId, indice) => ({
        usuarioId, importe: centavosABolivianos(cociente + (indice < resto ? 1 : 0))
    }));
}

function normalizarOperacion(datos) {
    const { clave, ventaId, version, tipo, beneficiarios, motivo } = datos ?? {};
    if (typeof clave !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(clave) ||
        !Number.isSafeInteger(version) || version < 0 || version >= 2147483647) {
        throw errorPropina(422, 'Indica clave UUID y versión vigente de la propina.');
    }
    const base = { clave: clave.toLowerCase(), ventaId: idPositivo(ventaId), version, tipo };
    if (tipo === 'liquidar') return { ...base, beneficiarios: beneficiariosOrdenados(beneficiarios), motivo: null };
    if (tipo !== 'compensar' || typeof motivo !== 'string' || motivo.trim().length < 3 || motivo.trim().length > 500) {
        throw errorPropina(422, 'Para compensar indica un motivo de 3 a 500 caracteres.');
    }
    return { ...base, motivo: motivo.trim() };
}

module.exports = { normalizarPropina, normalizarOperacion, repartirPropina, idPositivo, errorPropina };
