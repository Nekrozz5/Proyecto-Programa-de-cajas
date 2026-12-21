import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { exigirEntradaPlataforma } from '@/server/tenancy/request-context';
import { leerCookie, opcionesCookie } from '@/server/lib/sesion-plataforma';
import { consultarConSesionPlataforma } from '@/server/repositories/identidad-plataforma.repo';
import Plataforma from './_components/Plataforma';
import { laboratorioDisponible } from '@/server/repositories/suscripciones.repo';
import { disponible as pruebasDisponibles } from '@/server/repositories/prueba.repo';
import { entornoDePrueba } from '@/server/repositories/cupos.repo';
import { disponible as altasDisponibles } from '@/server/repositories/alta.repo';

export const metadata = {
    title: { absolute: 'AdmiCash · Panel central' },
    description: 'Administración de negocios de AdmiCash',
    robots: { index: false, follow: false },
    manifest: null, appleWebApp: null, icons: { icon: 'data:,' }
};

export default async function Page({ searchParams }) {
    const cabeceras = await headers();
    const request = { method: cabeceras.get('x-admicash-method'), headers: cabeceras };
    let entrada;
    try {
        entrada = await exigirEntradaPlataforma(request);
    } catch {
        notFound();
    }
    // El documento solo entrega la prueba de una sesión comprobada. Cada
    // consulta privada vuelve a autorizarse en su propia acción.
    const nombre = opcionesCookie(entrada.origen, 'sesion').name;
    const sesion = request.method === 'GET' && leerCookie(request.headers, nombre)
        ? await consultarConSesionPlataforma(request, 'sesion') : null;
    const { vista, id, negocio } = await searchParams;
    const suscripciones = sesion?.ok && await laboratorioDisponible().catch(() => false);
    const pruebas = suscripciones && await pruebasDisponibles().catch(() => false);
    const altas = suscripciones && await altasDisponibles().catch(() => false);
    return (
        <main className="min-h-screen bg-slate-50 text-slate-900 [overflow-wrap:anywhere]">
            <noscript>Activa JavaScript para ingresar a AdmiCash.</noscript>
            <Plataforma csrf={sesion?.data?.csrf} fallo={sesion?.status === 503} suscripciones={suscripciones} pruebas={pruebas}
                cupos={Boolean(sesion?.ok && entornoDePrueba())}
                origenAltas={altas ? entrada.origen : null}
                tenantSoporte={vista === 'soporte' && typeof negocio === 'string' ? negocio : ''}
                vista={typeof vista === 'string' ? vista : ''} id={typeof id === 'string' ? id : ''} />
        </main>
    );
}
