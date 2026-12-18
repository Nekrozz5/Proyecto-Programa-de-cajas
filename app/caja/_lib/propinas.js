const { bolivianosACentavos, centavosABolivianos, sumarCentavos } = require('../../../lib/dinero');

// Las porciones comerciales ya se validan en el formulario. Solo el efectivo
// físico y el total que ve el cliente incorporan la propina en este cálculo.
function calcularCobroConPropina(total, efectivo, qr, { importe, medio }) {
    try {
        const centavos = importe === '' ? 0 : bolivianosACentavos(importe, { permitirComa: true });
        return {
            importe: centavosABolivianos(centavos),
            total: centavosABolivianos(sumarCentavos(total, centavos)),
            efectivo: sumarCentavos(efectivo, medio === 'efectivo' ? centavos : 0),
            qr: sumarCentavos(qr, medio === 'qr' ? centavos : 0)
        };
    } catch {
        return null;
    }
}

function custodiaPropinas(filas, apertura) {
    const saldo = { efectivo: 0, qr: 0 };
    for (const fila of filas) {
        if (fila.estado === 'anulada') continue;
        const ultima = fila.historial.findLast(op => apertura === undefined || op.desdeApertura <= apertura);
        if (ultima?.tipo !== 'liquidar') {
            saldo[fila.medio] = sumarCentavos(saldo[fila.medio], bolivianosACentavos(fila.importe));
        }
    }
    return { efectivo: centavosABolivianos(saldo.efectivo), qr: centavosABolivianos(saldo.qr) };
}

module.exports = { calcularCobroConPropina, custodiaPropinas };
