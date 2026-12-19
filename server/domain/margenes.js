const { prepararComparacion } = require('./comparacion');
const { bolivianosACentavos, centavosABolivianos, sumarCentavos, restarCentavos,
    proporcionRedondeadaCentavos } = require('../../lib/dinero');
const { sumarCantidades } = require('./costos');

const DIMENSIONES = ['hora', 'producto', 'categoria'];
const CAMPOS_ORDEN = ['clave', 'unidadesNetas', 'ventasNetas', 'cmv', 'ganancia', 'margen'];
const centavos = importe => bolivianosACentavos(importe, { permitirNegativos: true });

function prepararMargenes(datos) {
    const { dimension = 'producto', orden = { campo: 'ganancia', direccion: 'desc' } } = datos || {};
    if (!DIMENSIONES.includes(dimension)) {
        throw Object.assign(new Error('Dimensión de rentabilidad inválida.'), { status: 400 });
    }
    if (!CAMPOS_ORDEN.includes(orden?.campo) || !['asc', 'desc'].includes(orden?.direccion)) {
        throw Object.assign(new Error('Orden de rentabilidad inválido.'), { status: 400 });
    }
    // Reutilizar las fechas civiles, filtros y corte de comparación. Un único
    // periodo se valida como ambos extremos de una comparación elegida.
    const { actual, filtros, corte } = prepararComparacion({
        actual: datos?.periodo, base: datos?.periodo,
        cajaFisicaId: datos?.cajaFisicaId, canal: datos?.canal
    });
    return { periodo: actual, filtros, corte, dimension, orden: { campo: orden.campo, direccion: orden.direccion } };
}

function acumulador() {
    return { unidadesNetas: 0, ventas: 0, costo: 0 };
}

function acumular(registro, ventas, costo, unidades = 0) {
    registro.ventas = sumarCentavos(registro.ventas, centavos(ventas));
    registro.costo = sumarCentavos(registro.costo, centavos(costo));
    registro.unidadesNetas = sumarCantidades(registro.unidadesNetas, unidades);
}

function publicar({ unidadesNetas, ventas, costo }) {
    const ganancia = restarCentavos(ventas, costo);
    const margen = ventas === 0 ? null : Math.sign(ventas)
        * proporcionRedondeadaCentavos(ganancia, 10000, Math.abs(ventas)) / 100;
    return {
        unidadesNetas,
        ventasNetas: centavosABolivianos(ventas),
        cmv: centavosABolivianos(costo),
        ganancia: centavosABolivianos(ganancia),
        margen: margen === 0 ? 0 : margen
    };
}

function identificar(linea, dimension) {
    if (dimension === 'hora') {
        const hora = `${String(linea.hora).padStart(2, '0')}:00`;
        return { clave: hora, nombre: hora };
    }
    const categoria = linea.producto_categoria?.trim() || null;
    if (dimension === 'categoria') return { clave: categoria, nombre: categoria ?? 'Sin categoría' };
    return {
        clave: Number(linea.producto_id), nombre: linea.producto_nombre,
        categoria, activo: linea.activo === 1, tipoInventario: linea.tipo_inventario
    };
}

function compararClaves(a, b) {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a < b ? -1 : 1;
}

function resumirMargenes(grupos, dimension, orden) {
    const total = acumulador();
    const sinDesglose = acumulador();
    let ticketsSinDesglose = 0;
    const filas = new Map();

    for (const { grupo, reparto } of grupos) {
        if (!reparto.length) {
            ticketsSinDesglose++;
            // El ticket no admite atribución por línea, pero la cabecera y
            // el CMV conservan su valor global según el plan monetario.
            for (const registro of [total, sinDesglose]) {
                acumular(registro, grupo[0].monto_neto_mov, 0);
                for (const linea of grupo) acumular(registro, 0, linea.costo_total);
            }
        }
        for (const linea of reparto) {
            const datos = identificar(linea, dimension);
            if (!filas.has(datos.clave)) filas.set(datos.clave, { datos, importes: acumulador() });
            for (const registro of [total, filas.get(datos.clave).importes]) {
                acumular(registro, linea.ingreso_neto, linea.costo_total, linea.cantidad);
            }
        }
    }

    const resultados = Array.from(filas.values(), ({ datos, importes }) => ({ ...datos, ...publicar(importes) }));
    resultados.sort((a, b) => {
        const va = a[orden.campo], vb = b[orden.campo];
        // Denominadores cero y categorías ausentes quedan al final del orden.
        if (va === null || vb === null) return compararClaves(va, vb) || compararClaves(a.clave, b.clave);
        const diferencia = compararClaves(va, vb) * (orden.direccion === 'desc' ? -1 : 1);
        return diferencia || compararClaves(a.clave, b.clave);
    });
    return { filas: resultados, totales: publicar(total), sinDesglose: { tickets: ticketsSinDesglose, ...publicar(sinDesglose) } };
}

module.exports = { prepararMargenes, resumirMargenes };
