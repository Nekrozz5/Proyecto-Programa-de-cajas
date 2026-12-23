const { readFileSync } = require('node:fs');
const { PDFiumLibrary } = require('@hyzyla/pdfium');
const { prepareZXingModule, readBarcodes } = require('zxing-wasm/reader');

prepareZXingModule({
  overrides: { wasmBinary: readFileSync(require.resolve('zxing-wasm/reader/zxing_reader.wasm')) },
});

function recortar(imagen, zona, dpi) {
  const px = mm => Math.round(mm * dpi / 25.4);
  const { x, y, ancho, alto } = zona;
  const width = px(ancho);
  const height = px(alto);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let fila = 0; fila < height; fila++) {
    const desde = ((px(y) + fila) * imagen.width + px(x)) * 4;
    data.set(imagen.data.subarray(desde, desde + width * 4), fila * width * 4);
  }
  return { data, width, height };
}

async function leerPdfEtiquetas(pdf, zonasPorPagina, dpi) {
  const biblioteca = await PDFiumLibrary.init();
  let documento;
  try {
    documento = await biblioteca.loadDocument(pdf);
    const paginas = [];
    for (const pagina of documento.pages()) {
      const { originalWidth, originalHeight } = pagina.getOriginalSize();
      const imagen = await pagina.render({
        width: Math.round(originalWidth * dpi / 72), height: Math.round(originalHeight * dpi / 72),
      });
      const zonas = zonasPorPagina[paginas.length];
      const lecturas = [];
      for (const zona of zonas ?? []) {
        const entrada = zona ? recortar(imagen, zona, dpi) : {
          data: new Uint8ClampedArray(imagen.data), width: imagen.width, height: imagen.height,
        };
        const resultados = await readBarcodes(entrada, {
          formats: ['Code128', 'EAN8', 'EAN13', 'UPCA'], textMode: 'Plain',
        });
        lecturas.push(resultados.map(({ text, format }) => ({ codigo: text, formato: format })));
      }
      paginas.push({
        ancho: originalWidth * 25.4 / 72, alto: originalHeight * 25.4 / 72,
        texto: pagina.getText(), lecturas,
      });
      pagina.close();
    }
    return paginas;
  } finally {
    documento?.destroy();
    biblioteca.destroy();
  }
}

module.exports = { leerPdfEtiquetas };
