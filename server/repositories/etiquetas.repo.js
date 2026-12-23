const { createHash } = require('node:crypto');
const { allQuery, runQuery, enTransaccion } = require('./db');
const { catalogoParaEtiquetas } = require('./barras.repo');
const { normalizarSolicitud, planificarEtiquetas } = require('../domain/etiquetas');
const { bolivianosACentavos } = require('../../lib/dinero');

function conflicto() {
    return Object.assign(new Error('Cambió el catálogo. Revisa la nueva propuesta.'), { status: 409 });
}

// La revisión compara lo que se espera leer tras confirmar. Solo se usan datos de
// la base y candidatos recalculados, nunca un código ni un importe del navegador.
async function preparar(solicitud, ids, tenantId) {
    const catalogo = await catalogoParaEtiquetas(ids);
    const plan = planificarEtiquetas(solicitud, catalogo);
    const porId = new Map(catalogo.map(p => [p.id, p]));
    const propuestas = new Map(plan.asignacionesPendientes.map(a => [a.productoId, a.codigoBarras]));
    const resumen = ids.map(productoId => {
        const p = porId.get(productoId);
        return {
            productoId, nombre: p.nombre, codigoBarras: p.codigo_barras ?? propuestas.get(productoId),
            precioCentavos: solicitud.incluirPrecio ? bolivianosACentavos(p.precio) : null,
            tieneModificadores: p.tiene_modificadores
        };
    });
    const precios = ids.map(id => porId.get(id).precio);
    const revision = createHash('sha256').update(JSON.stringify([tenantId, solicitud, resumen, precios])).digest('hex');
    return { ...plan, resumen, revision };
}

async function prepararEtiquetas(datos, tenantId) {
    const solicitud = normalizarSolicitud(datos);
    return preparar(solicitud, solicitud.productos.map(p => p.productoId), tenantId);
}

async function asignarCodigos(datos, confirmacion, tenantId) {
    const solicitud = normalizarSolicitud(datos);
    const ids = solicitud.productos.map(p => p.productoId);
    if (typeof confirmacion?.revision !== 'string' || !Array.isArray(confirmacion.pendientes) ||
        !confirmacion.pendientes.length || confirmacion.pendientes.length > ids.length) {
        throw Object.assign(new Error('Prepara el lote antes de asignar códigos.'), { status: 400 });
    }
    try {
        return await enTransaccion(async () => {
            await allQuery(`SELECT id FROM productos WHERE id = ANY($1::bigint[])
                ORDER BY id FOR NO KEY UPDATE`, [ids]);
            const actual = await preparar(solicitud, ids, tenantId);
            if (actual.revision !== confirmacion.revision) throw conflicto();
            // Respuesta perdida o dos confirmaciones idénticas. No escribir de nuevo.
            if (actual.estado === 'listas') return actual;
            const pendientes = actual.asignacionesPendientes;
            if (pendientes.length !== confirmacion.pendientes.length ||
                pendientes.some((p, i) => p.productoId !== confirmacion.pendientes[i])) throw conflicto();

            const resultado = await runQuery(`
                UPDATE productos p SET codigo_barras = lote.codigo
                FROM unnest($1::bigint[], $2::text[]) AS lote(id, codigo)
                WHERE p.id = lote.id AND p.activo = 1 AND p.codigo_barras IS NULL
            `, [pendientes.map(p => p.productoId), pendientes.map(p => p.codigoBarras)]);
            if (resultado.changes !== pendientes.length) throw conflicto();
            const final = await preparar(solicitud, ids, tenantId);
            if (final.estado !== 'listas' || final.revision !== actual.revision) throw conflicto();
            return final;
        });
    } catch (error) {
        if ((error.code === '23505' && error.constraint === 'productos_codigo_barras_uq') ||
            ['40001', '40P01'].includes(error.code)) throw conflicto();
        throw error;
    }
}

module.exports = { prepararEtiquetas, asignarCodigos };
