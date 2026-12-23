const JsBarcode = require('jsbarcode');

const PAPEL_A4 = { ancho: 210, alto: 297, margen: 10 };
const SEPARACION_MM = 2;
const TAMANO_INICIAL = { ancho: '50', alto: '30', papel: 'a4' };
const ANCHO_MAXIMO = 600;
const ALTO_MAXIMO = 297;
const MODULO_MM = 0.375;
const MARGEN_BARRAS_MM = 4.5;
const CAMPOS_IMPRESOS = ['productoId', 'nombre', 'codigoBarras', 'simbologia', 'copias', 'precioCentavos'];

function precioEtiqueta(centavos) {
    return `Bs ${Math.trunc(centavos / 100)}.${String(centavos % 100).padStart(2, '0')}`;
}

function diferenciasLote(anterior, nuevo) {
    const antes = new Map(anterior.resumen.map(p => [p.productoId, p]));
    const propuestos = new Set(anterior.asignacionesPendientes.map(p => p.productoId));
    const pendientes = new Set(nuevo.asignacionesPendientes.map(p => p.productoId));
    const cambios = [];
    for (const p of nuevo.resumen) {
        const previo = antes.get(p.productoId);
        if (!previo) continue;
        const detalles = [];
        if (previo.nombre !== p.nombre) detalles.push(`antes ${previo.nombre}`);
        if (previo.codigoBarras !== p.codigoBarras) detalles.push(`${previo.codigoBarras} → ${p.codigoBarras}`);
        if (previo.precioCentavos !== p.precioCentavos) {
            detalles.push(`${precioEtiqueta(previo.precioCentavos)} → ${precioEtiqueta(p.precioCentavos)}`);
        }
        if (previo.tieneModificadores !== p.tieneModificadores) detalles.push('cambiaron las opciones en caja');
        const propuesto = propuestos.has(p.productoId);
        if (propuesto !== pendientes.has(p.productoId)) {
            detalles.push(propuesto ? 'ya tiene código' : 'ahora necesita código');
        }
        if (detalles.length) cambios.push(`${p.nombre} · ${detalles.join(', ')}`);
    }
    if (!cambios.length && anterior.revision !== nuevo.revision) cambios.push('Cambió el precio base de un artículo del lote.');
    return cambios;
}

function mismoLoteImprimible(anterior, actual) {
    return anterior?.estado === 'listas' && actual?.estado === 'listas'
        && anterior.totalCopias === actual.totalCopias
        && anterior.etiquetas.length === actual.etiquetas.length
        && anterior.etiquetas.every((etiqueta, i) =>
            CAMPOS_IMPRESOS.every(campo => etiqueta[campo] === actual.etiquetas[i][campo]));
}

function simboloEtiqueta(etiqueta) {
    const { codigoBarras, simbologia } = etiqueta;
    // 0,375 mm son aproximadamente tres puntos a 203 dpi. Para EAN/UPC
    // la altura crece en la misma proporción desde el módulo nominal.
    const altoBarras = simbologia === 'CODE128' ? 15
        : (simbologia === 'EAN8' ? 18.23 : 22.85) * MODULO_MM / 0.33;
    const salida = {};
    JsBarcode(salida, codigoBarras, {
        format: simbologia === 'UPCA' ? 'UPC' : simbologia,
        width: MODULO_MM, height: altoBarras, fontSize: 2.8, textMargin: 0, displayValue: false
    });

    let desplazamiento = 0;
    let alto = altoBarras;
    const trazos = [];
    for (const encoding of salida.encodings) {
        const altura = encoding.options?.height ?? altoBarras;
        alto = Math.max(altura, alto);
        for (const barra of encoding.data.matchAll(/1+/g)) {
            const x = desplazamiento + barra.index;
            const ancho = barra[0].length;
            trazos.push(`M${x} 0h${ancho}v${altura}h-${ancho}Z`);
        }
        desplazamiento += encoding.data.length;
    }
    const ancho = desplazamiento * MODULO_MM + 2 * MARGEN_BARRAS_MM;
    return {
        alto, ancho, margen: MARGEN_BARRAS_MM, modulo: MODULO_MM, trazado: trazos.join('')
    };
}

function prepararSimbolos(lote) {
    if (lote?.estado !== 'listas') return [];
    return lote.etiquetas.map(etiqueta => ({ ...etiqueta, simbolo: simboloEtiqueta(etiqueta) }));
}

function formatoImpresion(etiquetas, tamano) {
    const { papel } = tamano;
    const ancho = Number(tamano.ancho);
    const alto = Number(tamano.alto);
    const esA4 = papel === 'a4';
    const anchoUtil = PAPEL_A4.ancho - 2 * PAPEL_A4.margen;
    const altoUtil = PAPEL_A4.alto - 2 * PAPEL_A4.margen;
    const minimoAncho = Math.max(20, ...etiquetas.map(p => Math.ceil(p.simbolo.ancho + 2)));
    // Dos líneas de nombre, los dígitos, el precio opcional, espacio entre líneas y 1 mm por borde.
    const minimoAlto = Math.max(20, ...etiquetas.map(p =>
        Math.ceil(p.simbolo.alto + (p.precioCentavos === null ? 12 : 15))));
    const cabeEnA4 = minimoAncho <= anchoUtil && minimoAlto <= altoUtil;
    const maxAncho = esA4 ? anchoUtil : ANCHO_MAXIMO;
    const maxAlto = esA4 ? altoUtil : ALTO_MAXIMO;
    if (!Number.isInteger(ancho) || !Number.isInteger(alto) || ancho < minimoAncho || alto < minimoAlto
        || ancho > maxAncho || alto > maxAlto) {
        return {
            error: esA4 && !cabeEnA4
                ? 'Este lote necesita una etiqueta por página para conservar las barras y los márgenes.'
                : `Para este lote, usa entre ${minimoAncho} y ${maxAncho} mm de ancho y entre ${minimoAlto} y ${maxAlto} mm de alto.`,
            sugerido: {
                ancho: String(Math.max(minimoAncho, 50)), alto: String(Math.max(minimoAlto, 30)),
                papel: esA4 && !cabeEnA4 ? 'etiqueta' : papel
            }
        };
    }
    const columnas = esA4 ? Math.floor((anchoUtil + SEPARACION_MM) / (ancho + SEPARACION_MM)) : 1;
    const filas = esA4 ? Math.floor((altoUtil + SEPARACION_MM) / (alto + SEPARACION_MM)) : 1;
    return { ancho, alto, papel, columnas, porPagina: columnas * filas };
}

function llenarDocumentoImpresion(documento, formato, etiquetas, muestras) {
    const { ancho, alto, papel, columnas, porPagina } = formato;
    const esA4 = papel === 'a4';
    documento.title = 'Etiquetas';
    documento.documentElement.lang = 'es';
    const estilos = documento.createElement('style');
    estilos.textContent = `
        @page { size: ${esA4 ? 'A4' : `${ancho}mm ${alto}mm`}; margin: ${esA4 ? PAPEL_A4.margen : 0}mm; }
        html, body { margin: 0; padding: 0; background: white; }
        body { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
        section { display: grid; grid-template-columns: repeat(${columnas}, ${ancho}mm);
            grid-auto-rows: ${alto}mm; gap: ${SEPARACION_MM}mm; }
        @media print { section { break-inside: avoid; } section + section { break-before: page; } }
    `;
    documento.head.append(estilos);
    const paginas = documento.createDocumentFragment();
    let pagina;
    let impresas = 0;
    etiquetas.forEach(({ copias }, i) => {
        for (let copia = 0; copia < copias; copia++) {
            if (impresas % porPagina === 0) {
                pagina = documento.createElement('section');
                paginas.append(pagina);
            }
            pagina.append(documento.importNode(muestras[i], true));
            impresas++;
        }
    });
    documento.body.replaceChildren(paginas);
}

module.exports = {
    precioEtiqueta, diferenciasLote, mismoLoteImprimible, prepararSimbolos, formatoImpresion,
    llenarDocumentoImpresion, TAMANO_INICIAL
};
