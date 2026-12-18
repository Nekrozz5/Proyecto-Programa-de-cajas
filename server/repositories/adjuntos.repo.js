const { createHash, randomUUID } = require('node:crypto');
const sharp = require('sharp');
const { exigirContextoTenant } = require('../tenancy/tenant-context');
const { allQuery, getQuery } = require('./db');
const {
    ErrorAdjunto, MAX_PIXELES, validarTamano, validarEntrada, validarMetadatos
} = require('../domain/adjuntos');

const campos = `id, ancho, alto, octet_length(imagen) AS bytes, creado_en AS "creadoEn", 'image/jpeg' AS tipo`;

async function compraOriginal(compraId) {
    // Las correcciones enlazan compras del mismo insumo. UNION también corta ciclos inválidos.
    const original = await getQuery(`
        WITH RECURSIVE cadena AS (
            SELECT id, insumo_id, movimiento_origen_id FROM movimientos_insumos
            WHERE id = $1 AND tipo = 'compra'
            UNION
            SELECT m.id, m.insumo_id, m.movimiento_origen_id FROM movimientos_insumos m
            JOIN cadena c ON m.id = c.movimiento_origen_id AND m.insumo_id = c.insumo_id
            WHERE m.tipo = 'compra'
        )
        SELECT id FROM cadena WHERE movimiento_origen_id IS NULL
    `, [compraId]);
    if (!original) throw new ErrorAdjunto(404, 'COMPRA_NO_ENCONTRADA', 'Compra no encontrada.');
    return original.id;
}

async function prepararImagen(datos, tipo) {
    validarEntrada(datos, tipo);
    try {
        const imagen = sharp(datos, { failOn: 'warning', limitInputPixels: MAX_PIXELES });
        validarMetadatos(await imagen.metadata(), tipo);

        // Aplicar orientación y decodificar antes de descartar metadatos y el archivo de entrada.
        const { data, info } = await imagen.autoOrient().flatten({ background: '#ffffff' })
            .jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true });
        validarTamano(data.length);
        return { imagen: data, ancho: info.width, alto: info.height };
    } catch (error) {
        if (error instanceof ErrorAdjunto) throw error;
        throw new ErrorAdjunto(422, 'IMAGEN_INVALIDA', 'No se pudo decodificar la foto dentro de los límites.');
    }
}

async function guardarAdjunto(compraId, usuarioId, datos, tipo) {
    const { tenantId } = exigirContextoTenant();
    const compraOriginalId = await compraOriginal(compraId);
    const { imagen, ancho, alto } = await prepararImagen(datos, tipo);
    // La identidad del reintento no depende de la versión del codificador JPEG.
    const huella = createHash('sha256').update(datos).digest();
    const clave = [compraOriginalId, tenantId, huella];
    const nuevo = await getQuery(`
        INSERT INTO adjuntos_compra (compra_id, tenant_id, huella, id, creado_por, ancho, alto, imagen)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (compra_id, tenant_id, huella) DO NOTHING
        RETURNING ${campos}
    `, [...clave, randomUUID(), usuarioId, ancho, alto, imagen]);

    // Una consulta posterior ve también al ganador que confirmó durante el INSERT.
    const adjunto = nuevo || await getQuery(`
        SELECT ${campos} FROM adjuntos_compra WHERE compra_id = $1 AND tenant_id = $2 AND huella = $3
    `, clave);
    return { compraOriginalId, adjunto, repetido: !nuevo };
}

async function listarAdjuntos(compraId) {
    const { tenantId } = exigirContextoTenant();
    const compraOriginalId = await compraOriginal(compraId);
    const adjuntos = await allQuery(`
        SELECT ${campos} FROM adjuntos_compra WHERE compra_id = $1 AND tenant_id = $2
        ORDER BY creado_en, id
    `, [compraOriginalId, tenantId]);
    return { compraOriginalId, adjuntos };
}

async function leerAdjunto(compraId, id) {
    const { tenantId } = exigirContextoTenant();
    const compraOriginalId = await compraOriginal(compraId);
    const fila = await getQuery(`
        SELECT imagen FROM adjuntos_compra WHERE compra_id = $1 AND tenant_id = $2 AND id = $3
    `, [compraOriginalId, tenantId, id]);
    if (!fila) throw new ErrorAdjunto(404, 'ADJUNTO_NO_ENCONTRADO', 'Adjunto no encontrado.');
    return fila.imagen;
}

module.exports = { guardarAdjunto, listarAdjuntos, leerAdjunto };
