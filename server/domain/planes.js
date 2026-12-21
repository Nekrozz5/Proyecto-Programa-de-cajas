const nombres = { basico: 'Básico', estandar: 'Estándar', premium: 'Premium' };
const niveles = ['ninguna', 'general', 'completa'];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function identificador(valor) {
    return typeof valor === 'string' && uuid.test(valor);
}

function contador(valor) {
    return Number.isInteger(valor) && valor >= 0 && valor < 2147483647;
}

function campos(datos, claves) {
    return datos !== null && typeof datos === 'object' && !Array.isArray(datos)
        && Object.keys(datos).every(k => k === 'csrf' || claves.includes(k))
        && claves.every(k => Object.hasOwn(datos, k));
}

function consultaValida(datos) {
    return campos(datos, ['tenantId']) && identificador(datos.tenantId);
}

function asignacionValida(datos) {
    return campos(datos, ['tenantId', 'codigo', 'version', 'revisionEsperada', 'operacionId'])
        && identificador(datos.tenantId) && identificador(datos.operacionId)
        && typeof datos.codigo === 'string' && Object.hasOwn(nombres, datos.codigo)
        && Number.isInteger(datos.version) && datos.version > 0 && datos.version <= 2147483647
        && contador(datos.revisionEsperada);
}

function versionValida(datos) {
    if (!campos(datos, ['codigo', 'versionEsperada', 'comparacion', 'precioMenor', 'moneda',
        'efectivaDesde', 'operacionId'])) return false;
    const { codigo, versionEsperada, comparacion, precioMenor, moneda, efectivaDesde, operacionId } = datos;
    return identificador(operacionId) && typeof codigo === 'string' && Object.hasOwn(nombres, codigo)
        && contador(versionEsperada) && versionEsperada > 0 && niveles.includes(comparacion)
        && (precioMenor === null && moneda === null || Number.isSafeInteger(precioMenor) && precioMenor >= 0
            && typeof moneda === 'string' && /^[A-Z]{3}$/.test(moneda))
        && typeof efectivaDesde === 'string' && efectivaDesde.length === 24 && !efectivaDesde.startsWith('0000')
        && Number.isFinite(Date.parse(efectivaDesde)) && new Date(efectivaDesde).toISOString() === efectivaDesde;
}

// No convertir un texto histórico en una aceptación de nuevas condiciones.
function referenciaHistorica(plan) {
    if (!plan?.trim()) return null;
    if (plan === 'standard') return 'estandar';
    return Object.hasOwn(nombres, plan) ? plan : 'desconocida';
}

function condiciones(fila) {
    return {
        codigo: fila.codigo, nombre: nombres[fila.codigo], version: fila.version,
        comparacion: fila.comparacion, preliminar: true,
        precioMenor: fila.precio_menor === null ? null : Number(fila.precio_menor),
        moneda: fila.moneda, efectivaDesde: fila.efectiva_desde.toISOString()
    };
}

// La matriz es sintética. Fuera del laboratorio sigue vigente la autorización
// habitual del POS. La única capacidad en evaluación es Comparación de ventas.
function accesoComparacion(nivel, laboratorio) {
    const efectivo = laboratorio && nivel != null ? nivel : 'completa';
    return { consultar: efectivo !== 'ninguna', filtrar: efectivo === 'completa' };
}

function permiteComparar(acceso, datos) {
    return acceso.consultar && (acceso.filtrar || (datos?.canal == null && datos?.cajaFisicaId == null));
}

module.exports = {
    consultaValida, asignacionValida, versionValida, referenciaHistorica,
    condiciones, accesoComparacion, permiteComparar
};
