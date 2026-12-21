const { bolivianosACentavos, centavosABolivianos, sumarCentavos } = require('../../lib/dinero');

function exigir(condicion, mensaje) {
    if (!condicion) throw Object.assign(new Error(mensaje), { status: 400 });
}

function fechaValida(valor) {
    return typeof valor === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(valor)
        && Number.isFinite(Date.parse(valor)) && new Date(valor).toISOString().slice(0, 10) === valor;
}

function idValido(valor) {
    return (typeof valor === 'string' || Number.isSafeInteger(valor))
        && /^[1-9]\d{0,18}$/.test(valor) && BigInt(valor) <= 9223372036854775807n;
}

function validarFiltrosDiferencias(filtros = {}) {
    exigir(filtros !== null && typeof filtros === 'object' && !Array.isArray(filtros)
        && Object.keys(filtros).every(clave => ['desde', 'hasta', 'operadorId', 'cajaFisicaId', 'tipo', 'medio'].includes(clave)),
    'Filtros de diferencias inválidos.');
    const { desde = null, hasta = null, operadorId = null, cajaFisicaId = null,
        tipo = 'todos', medio = 'todos' } = filtros;
    exigir((desde === null || fechaValida(desde)) && (hasta === null || fechaValida(hasta))
        && (!desde || !hasta || desde <= hasta), 'Periodo de diferencias inválido.');
    exigir(operadorId === null || idValido(operadorId), 'Operador inválido.');
    exigir(cajaFisicaId === null || idValido(cajaFisicaId), 'Caja física inválida.');
    exigir(['todos', 'faltante', 'sobrante'].includes(tipo), 'Tipo de diferencia inválido.');
    exigir(['todos', 'efectivo', 'qr'].includes(medio), 'Medio de pago inválido.');
    return { desde, hasta, operadorId, cajaFisicaId, tipo, medio };
}

function leerDiferencia(valor) {
    if (valor === null) return { centavos: null, fueraDeEscala: null };
    try {
        return { centavos: bolivianosACentavos(valor, { permitirNegativos: true }), fueraDeEscala: null };
    } catch (error) {
        if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
        // Los cierres antiguos pueden conservar decimales de DOUBLE PRECISION.
        return { centavos: null, fueraDeEscala: valor };
    }
}

function coincideSigno(efectivo, qr, { tipo, medio }) {
    if (tipo === 'todos') return true;
    const valores = medio === 'efectivo' ? [efectivo] : medio === 'qr' ? [qr] : [efectivo, qr];
    return valores.some(valor => valor !== null && (tipo === 'faltante' ? valor < 0 : valor > 0));
}

function resumenMedio() {
    return { neto: 0, absoluto: 0, frecuencia: 0, faltantes: 0, sobrantes: 0, declarados: 0, sinDato: 0, fueraDeEscala: 0 };
}

function resumenVacio() {
    return { turnos: 0, turnosConDiferencia: 0, efectivo: resumenMedio(), qr: resumenMedio() };
}

function acumularMedio(resumen, { centavos: valor, fueraDeEscala }) {
    if (fueraDeEscala !== null) {
        resumen.fueraDeEscala++;
        return;
    }
    if (valor === null) {
        resumen.sinDato++;
        return;
    }
    resumen.declarados++;
    resumen.neto = sumarCentavos(resumen.neto, valor);
    resumen.absoluto = sumarCentavos(resumen.absoluto, Math.abs(valor));
    if (valor !== 0) resumen.frecuencia++;
    if (valor < 0) resumen.faltantes++;
    if (valor > 0) resumen.sobrantes++;
}

function acumular(resumen, efectivo, qr) {
    resumen.turnos++;
    if ([efectivo, qr].some(({ centavos }) => centavos !== null && centavos !== 0)) resumen.turnosConDiferencia++;
    acumularMedio(resumen.efectivo, efectivo);
    acumularMedio(resumen.qr, qr);
}

function expresarEnBolivianos(resumen) {
    for (const medio of [resumen.efectivo, resumen.qr]) {
        medio.neto = medio.declarados === 0 ? null : centavosABolivianos(medio.neto);
        medio.absoluto = medio.declarados === 0 ? null : centavosABolivianos(medio.absoluto);
    }
    return resumen;
}

function resumirDiferencias(filas, filtros) {
    const cierres = [];
    const totales = resumenVacio();
    const operadores = new Map();
    for (const fila of filas) {
        const efectivo = leerDiferencia(fila.diferenciaEfectivo);
        const qr = leerDiferencia(fila.diferenciaQr);
        if (!coincideSigno(efectivo.centavos, qr.centavos, filtros)) continue;
        cierres.push({
            ...fila,
            diferenciaEfectivo: efectivo.centavos === null ? null : centavosABolivianos(efectivo.centavos),
            diferenciaQr: qr.centavos === null ? null : centavosABolivianos(qr.centavos),
            diferenciaEfectivoFueraDeEscala: efectivo.fueraDeEscala,
            diferenciaQrFueraDeEscala: qr.fueraDeEscala
        });
        if (!fila.vigente) continue;
        acumular(totales, efectivo, qr);
        if (!operadores.has(fila.operadorId)) {
            operadores.set(fila.operadorId, {
                operadorId: fila.operadorId, operadorNombre: fila.operadorNombre, ...resumenVacio()
            });
        }
        acumular(operadores.get(fila.operadorId), efectivo, qr);
    }
    return {
        cierres,
        totales: expresarEnBolivianos(totales),
        porOperador: Array.from(operadores.values(), expresarEnBolivianos)
    };
}

module.exports = { validarFiltrosDiferencias, resumirDiferencias };
