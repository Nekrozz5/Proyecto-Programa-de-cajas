import { exigirUsuarioSesion, ROLES_ADMINISTRATIVOS_O_TECNICOS } from '../../../server/lib/sesion.js';
import { obtenerContextoTenantDesdeRequest, ejecutarConContextoTenant } from '../../../server/tenancy/tenant-context.js';
import { guardarAdjunto, listarAdjuntos, leerAdjunto } from '../../../server/repositories/adjuntos.repo.js';
import { ErrorAdjunto, validarTamano, validarTipo } from '../../../server/domain/adjuntos.js';

export const runtime = 'nodejs';

const headers = {
    'Cache-Control': 'private, no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff'
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parametros(request) {
    const query = new URL(request.url).searchParams;
    const compraId = query.get('compraId');
    const id = query.get('id');
    if (!/^[1-9]\d{0,15}$/.test(compraId) || !Number.isSafeInteger(Number(compraId)) ||
        (id !== null && (request.method !== 'GET' || !uuid.test(id))) ||
        query.size !== (id === null ? 1 : 2)) {
        throw new ErrorAdjunto(400, 'PARAMETROS_INVALIDOS', 'Revisa la compra y el identificador del adjunto.');
    }
    return { compraId: Number(compraId), id };
}

async function leerCuerpo(request) {
    const longitud = request.headers.get('content-length');
    if (longitud !== null) validarTamano(Number(longitud));
    const partes = [];
    let bytes = 0;
    try {
        if (request.body) {
            for await (const parte of request.body) {
                bytes += parte.byteLength;
                validarTamano(bytes);
                partes.push(parte);
            }
        }
    } catch (error) {
        if (error instanceof ErrorAdjunto) throw error;
        throw new ErrorAdjunto(400, 'CARGA_INCOMPLETA', 'Se interrumpió la carga. Reintenta la foto.');
    }
    validarTamano(bytes);
    if (request.signal.aborted || (longitud !== null && bytes !== Number(longitud))) {
        throw new ErrorAdjunto(400, 'CARGA_INCOMPLETA', 'Envía la imagen completa.');
    }
    return Buffer.concat(partes, bytes);
}

async function conSesion(request, operacion) {
    try {
        const usuario = await exigirUsuarioSesion(request, ROLES_ADMINISTRATIVOS_O_TECNICOS);
        const contexto = await obtenerContextoTenantDesdeRequest(request);
        if (contexto.tenantId !== usuario.tenantId) {
            throw new ErrorAdjunto(403, 'ACCESO_DENEGADO', 'Acceso denegado.');
        }
        return await ejecutarConContextoTenant(contexto, () => operacion(parametros(request), usuario));
    } catch (error) {
        let fallo = error;
        if (!(error instanceof ErrorAdjunto)) {
            if (error.status === 401) fallo = new ErrorAdjunto(401, 'SESION_INVALIDA', 'Inicia sesión de nuevo.');
            else if (error.status === 403) fallo = new ErrorAdjunto(403, 'ACCESO_DENEGADO', 'Acceso denegado.');
            else fallo = new ErrorAdjunto(500, 'ERROR_ADJUNTO', 'No se pudo procesar el adjunto.');
        }
        return Response.json({ ok: false, codigo: fallo.codigo, error: fallo.message }, { status: fallo.status, headers });
    }
}

export async function GET(request) {
    return conSesion(request, async ({ compraId, id }) => {
        if (!id) return Response.json({ ok: true, data: await listarAdjuntos(compraId) }, { headers });
        const imagen = await leerAdjunto(compraId, id);
        return new Response(imagen, {
            headers: { ...headers, 'Content-Type': 'image/jpeg', 'Content-Disposition': `inline; filename="${id}.jpg"` }
        });
    });
}

export async function POST(request) {
    return conSesion(request, async ({ compraId }, usuario) => {
        const sitio = request.headers.get('sec-fetch-site');
        if ((sitio && sitio !== 'same-origin') || request.headers.get('x-adjunto-compra') !== '1') {
            throw new ErrorAdjunto(403, 'ACCESO_DENEGADO', 'Envía la foto desde el mismo negocio.');
        }
        const tipo = request.headers.get('content-type');
        validarTipo(tipo);
        const datos = await leerCuerpo(request);
        const data = await guardarAdjunto(compraId, usuario.id, datos, tipo);
        return Response.json({ ok: true, data }, { status: data.repetido ? 200 : 201, headers });
    });
}
