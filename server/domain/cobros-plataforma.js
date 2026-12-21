// Política de laboratorio. Los importes son unidades menores, sin conversión
// de moneda. El pacto es explícito e independiente de la tarifa del catálogo.
const uuid = valor => typeof valor === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(valor);
const mesValido = valor => typeof valor === 'string' && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(valor);

function fechaValida(valor) {
    if (typeof valor !== 'string' || valor.length !== 10 || !mesValido(valor.slice(0, 7))
        || !/^-\d{2}$/.test(valor.slice(7))) return false;
    const fecha = new Date(valor + 'T00:00:00Z');
    return Number.isFinite(fecha.getTime()) && fecha.toISOString().slice(0, 10) === valor;
}

function campos(datos, permitidos) {
    return datos !== null && typeof datos === 'object' && !Array.isArray(datos)
        && typeof datos.csrf === 'string' && Object.keys(datos).length === permitidos.length
        && permitidos.every(campo => Object.hasOwn(datos, campo));
}

const consultaValida = datos => campos(datos, ['csrf', 'tenantId', 'periodo'])
    && uuid(datos.tenantId) && mesValido(datos.periodo);
const resumenValido = datos => campos(datos, ['csrf', 'mes']) && mesValido(datos.mes);

function movimientoValido(datos) {
    const claves = ['csrf', 'tenantId', 'operacionId', 'tipo', 'periodo', 'moneda',
        'importeMenor', 'fechaEfectiva', 'referencia', 'motivo'];
    if (datos?.tipo !== 'compromiso') claves.push('origenId');
    if (!campos(datos, claves) || !uuid(datos.tenantId) || !uuid(datos.operacionId)
        || !mesValido(datos.periodo) || !fechaValida(datos.fechaEfectiva)
        || !['BOB', 'USD'].includes(datos.moneda)
        || !Number.isSafeInteger(datos.importeMenor) || datos.importeMenor <= 0
        || typeof datos.referencia !== 'string' || !/^[A-Z]{2,6}-[0-9]{1,8}$/.test(datos.referencia)) return false;

    if (datos.tipo === 'compromiso') return datos.motivo === 'acuerdo';
    if (!uuid(datos.origenId) || datos.origenId === datos.operacionId) return false;
    if (datos.tipo === 'pago') return datos.motivo === 'recepcion_confirmada';
    return datos.tipo === 'reversion' && ['duplicado', 'importe_erroneo', 'fecha_erronea',
        'imputacion_erronea'].includes(datos.motivo);
}

// Incluir todos los movimientos del periodo y los efectivos en el mes.
// El saldo es actual, incluso cuando el último abono llegó en otro mes.
// Los totales se serializan como enteros en texto para no perder precisión.
function conciliarMes(mes, movimientos) {
    const totales = new Map();
    const saldos = [];
    for (const fila of movimientos) {
        const { tipo, moneda, periodo, fechaEfectiva, tenantId } = fila;
        const delPeriodo = periodo === mes;
        const efectivo = tipo !== 'compromiso' && fechaEfectiva.slice(0, 7) === mes;
        if (!delPeriodo && !efectivo) continue;
        if (!totales.has(moneda)) totales.set(moneda, { esperado: 0n, recibido: 0n, porEmpresa: new Map() });
        const total = totales.get(moneda);
        const importe = BigInt(fila.importeMenor);
        const neto = tipo === 'reversion' ? -importe : importe;
        if (efectivo) total.recibido += neto;
        if (!delPeriodo) continue;
        if (!total.porEmpresa.has(tenantId)) total.porEmpresa.set(tenantId, { esperado: 0n, abonado: 0n });
        const saldo = total.porEmpresa.get(tenantId);
        if (tipo === 'compromiso') {
            total.esperado += importe;
            saldo.esperado += importe;
        } else saldo.abonado += neto;
    }
    const porMoneda = [];
    for (const [moneda, total] of totales) {
        porMoneda.push({ moneda, esperadoMenor: String(total.esperado), recibidoNetoMenor: String(total.recibido) });
        for (const [tenantId, saldo] of total.porEmpresa) {
            saldos.push({ tenantId, periodo: mes, moneda, esperadoMenor: String(saldo.esperado),
                abonadoNetoMenor: String(saldo.abonado), saldoMenor: String(saldo.esperado - saldo.abonado) });
        }
    }
    return { mes, porMoneda, saldos };
}

module.exports = { consultaValida, resumenValido, movimientoValido, conciliarMes };
