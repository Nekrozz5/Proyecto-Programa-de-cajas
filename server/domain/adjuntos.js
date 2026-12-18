const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PIXELES = 20_000_000;
const FIRMA_PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const FIRMA_JPEG = Buffer.from('ffd8ff', 'hex');
const FIN_PNG = Buffer.from('0000000049454e44ae426082', 'hex');
const FIN_JPEG = Buffer.from('ffd9', 'hex');

class ErrorAdjunto extends Error {
    constructor(status, codigo, mensaje) {
        super(mensaje);
        this.status = status;
        this.codigo = codigo;
    }
}

function validarTamano(bytes) {
    if (bytes > MAX_BYTES) {
        throw new ErrorAdjunto(413, 'TAMANO_EXCEDIDO', 'La imagen supera los 5 MiB.');
    }
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
        throw new ErrorAdjunto(400, 'CARGA_INCOMPLETA', 'Envía la imagen completa.');
    }
}

function validarTipo(tipo) {
    if (tipo !== 'image/png' && tipo !== 'image/jpeg') {
        throw new ErrorAdjunto(415, 'FORMATO_INVALIDO', 'Selecciona una imagen JPEG o PNG.');
    }
}

function validarEntrada(datos, tipo) {
    validarTipo(tipo);
    validarTamano(Buffer.isBuffer(datos) ? datos.length : 0);
    const [firma, fin] = tipo === 'image/jpeg' ? [FIRMA_JPEG, FIN_JPEG] : [FIRMA_PNG, FIN_PNG];
    if (!datos.subarray(0, firma.length).equals(firma)) {
        throw new ErrorAdjunto(415, 'FORMATO_INVALIDO', 'El contenido no coincide con el tipo de imagen.');
    }
    // Algunos decodificadores pueden recuperar píxeles aunque se haya cortado el final.
    if (!datos.subarray(-fin.length).equals(fin)) {
        throw new ErrorAdjunto(422, 'IMAGEN_INVALIDA', 'El archivo está incompleto o tiene datos adicionales.');
    }
}

function validarMetadatos({ format, width, height, pages }, tipo) {
    if (tipo !== 'image/' + format || pages > 1 || !width || !height ||
        width > 8192 || height > 8192 || width * height > MAX_PIXELES) {
        throw new ErrorAdjunto(422, 'IMAGEN_INVALIDA', 'Revisa el formato y las dimensiones de la foto.');
    }
}

module.exports = { ErrorAdjunto, MAX_PIXELES, validarTamano, validarTipo, validarEntrada, validarMetadatos };
