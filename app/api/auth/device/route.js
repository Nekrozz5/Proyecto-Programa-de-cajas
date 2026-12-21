import { NextResponse } from 'next/server.js';
import { obtenerIpCliente } from '../../../../server/lib/ip-cliente.js';
import { exigirUsuarioSesion } from '../../../../server/lib/sesion.js';
import { obtenerContextoTenantDesdeRequest, ejecutarConContextoTenant } from '../../../../server/tenancy/tenant-context.js';
import { crearDesafioEmparejamiento } from '../../../../server/tenancy/device-auth.js';
import { obtenerEstadoDispositivo, confirmarEmparejamientoConCupo } from '../../../../server/repositories/dispositivos.repo.js';

export const dynamic = 'force-dynamic';

const HEADERS_SIN_CACHE = {
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
};

function respuesta(payload, status = 200) {
    return NextResponse.json(payload, { status, headers: HEADERS_SIN_CACHE });
}

export async function POST(request) {
    try {
        const body = await request.json().catch(() => ({}));
        const accion = String(body.accion || '').trim().toLowerCase();
        const contexto = await obtenerContextoTenantDesdeRequest(request);

        if (accion === 'crear-desafio' || accion === 'desafio') {
            const usuario = await exigirUsuarioSesion(request, ['admin', 'propietario', 'developer']);
            if (usuario.tenantId !== contexto.tenantId) return respuesta({ ok: false, error: 'Tenant no válido.' }, 403);
            const desafio = await ejecutarConContextoTenant(contexto, () =>
                crearDesafioEmparejamiento(contexto.tenantId, usuario.id)
            );
            return respuesta({ ok: true, desafio });
        }

        if (accion === 'emparejar' || accion === 'activar') {
            const codigo = body.codigo || body.codigoEmparejamiento;
            const ip = obtenerIpCliente(request);
            const dispositivo = await ejecutarConContextoTenant(contexto, () =>
                confirmarEmparejamientoConCupo({
                    codigo,
                    operacionId: body.operacionId,
                    tenantId: contexto.tenantId,
                    ip,
                    nombre: body.nombre,
                    clavePublica: body.clavePublica || body.clave_publica
                })
            );
            return respuesta({ ok: true, dispositivo });
        }

        return respuesta({ ok: false, error: 'Acción de dispositivo no válida.' }, 400);
    } catch (error) {
        if (error.code || error.status === 503) {
            return respuesta({ ok: false, error: 'Emparejamiento no disponible. Inténtalo nuevamente.' }, 503);
        }
        return respuesta({ ok: false, error: error.message }, error.status || 400);
    }
}

export async function GET(request) {
    try {
        const contexto = await obtenerContextoTenantDesdeRequest(request);
        const clavePublica = new URL(request.url).searchParams.get('clavePublica');
        const dispositivo = await ejecutarConContextoTenant(contexto, () => obtenerEstadoDispositivo({
            tenantId: contexto.tenantId,
            clavePublica
        }));
        return respuesta({
            ok: true,
            activo: Boolean(dispositivo && dispositivo.estado === 'activo'),
            dispositivo: dispositivo && dispositivo.estado === 'activo' ? dispositivo : null
        });
    } catch (error) {
        return respuesta({ ok: false, error: error.message }, error.status || 400);
    }
}
