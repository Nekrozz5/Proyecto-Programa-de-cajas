const { bolivianosACentavos } = require('../../lib/dinero');

// Un cliente anterior podría haber calculado un cambio distinto. Nunca
// aceptar silenciosamente ese cobro ni guardar el importe ajeno a la venta.
function exigirCobroComercial(datos) {
    // Las terminales anteriores no pueden importar cobros pendientes como ventas nuevas.
    for (const origen of [datos, datos?.opcionesExtra]) {
        if ((origen?.origen_offline != null && origen.origen_offline !== false) ||
            origen?.offline || origen?.origenOffline || origen?.created_at != null) {
            throw Object.assign(new Error('La caja requiere conexión. Revisa el historial antes de volver a cobrar.'), { status: 422 });
        }
    }
    if (datos?.propina != null || datos?.totalConPropina != null ||
        datos?.opcionesExtra?.propina != null || datos?.opcionesExtra?.totalConPropina != null) {
        throw Object.assign(new Error('Actualiza la caja y revisa el historial antes de continuar. Solo se admite el importe de la venta.'), { status: 422 });
    }
}

// Las ventas antiguas pueden incluir dinero personal en el billete y el
// vuelto. Solo publicar ese par si concilia con el efectivo comercial.
// También se aplica a copias de reportes preparadas antes de la actualización.
function protegerEfectivoHistorico(fila) {
    if (fila.tipo !== 'ingreso' || fila.monto_recibido == null) return fila;
    try {
        const recibido = bolivianosACentavos(fila.monto_recibido);
        const cambio = bolivianosACentavos(fila.cambio);
        if ((!recibido && !cambio) || recibido - cambio === bolivianosACentavos(fila.monto_efectivo)) return fila;
    } catch {
        // Un importe histórico sin precisión verificable no se muestra.
    }
    return { ...fila, monto_recibido: null, cambio: null };
}

module.exports = { exigirCobroComercial, protegerEfectivoHistorico };
