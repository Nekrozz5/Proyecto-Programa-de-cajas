import { NextResponse } from 'next/server';
import {
    ErrorEntrada, clasificarHost, esLectura, esRutaPlataforma, exigirOrigen
} from './server/tenancy/host-plataforma';
import { exigirEntradaPlataforma } from './server/tenancy/request-context';
import { obtenerContextoTenantDesdeRequest } from './server/tenancy/tenant-context';
import { consultarIncorporacion } from './server/repositories/invitaciones.repo';

function cerrar(status, method) {
    const headers = { 'Cache-Control': 'private, no-store' };
    if (status === 405) headers.Allow = 'GET, HEAD';
    return method === 'HEAD'
        ? new Response(null, { status, headers })
        : NextResponse.json({ ok: false, error: 'Solicitud no disponible.' }, { status, headers });
}

export async function proxy(request) {
    const { method, nextUrl: { pathname } } = request;
    const lectura = esLectura(method);
    if (pathname === '/api/health') return lectura ? NextResponse.next() : cerrar(405, method);

    try {
        const entrada = clasificarHost(request.headers);
        if (lectura && pathname.startsWith('/_next/static/')) return NextResponse.next();

        if (entrada.panel) {
            if (pathname === '/' && !lectura) return cerrar(405, method);
            if (esRutaPlataforma(pathname)) exigirOrigen(request, entrada);
            if (pathname !== '/' && pathname !== '/plataforma') return cerrar(404, method);
            if (!lectura && (method !== 'POST' || !/^[a-f0-9]{40,64}$/i.test(request.headers.get('next-action') || ''))) {
                return cerrar(404, method);
            }
            const { origen } = await exigirEntradaPlataforma(request);
            if (pathname === '/plataforma') {
                // Next puede volver a renderizar la página al mutar cookies.
                // Sobrescribir siempre el método, incluso si lo aporta el cliente.
                const headers = new Headers(request.headers);
                headers.set('x-admicash-method', method);
                const respuesta = NextResponse.next({ request: { headers } });
                respuesta.headers.set('Cache-Control', 'private, no-store');
                respuesta.headers.set('Referrer-Policy', 'strict-origin');
                return respuesta;
            }
            return NextResponse.redirect(new URL('/plataforma', origen), {
                status: 307, headers: { 'Cache-Control': 'private, no-store' }
            });
        }

        if (esRutaPlataforma(pathname)) return cerrar(404, method);
        exigirOrigen(request, entrada);
        if (pathname === '/activar') {
            if (!lectura && method !== 'POST') return cerrar(405, method);
            if (lectura && !await consultarIncorporacion(request)) return cerrar(404, method);
            const respuesta = NextResponse.next();
            respuesta.headers.set('Cache-Control', 'private, no-store');
            respuesta.headers.set('Referrer-Policy', 'strict-origin');
            return respuesta;
        }
        if (pathname === '/') await obtenerContextoTenantDesdeRequest(request);
        return NextResponse.next();
    } catch (error) {
        return cerrar(error instanceof ErrorEntrada ? error.status : 503, method);
    }
}
