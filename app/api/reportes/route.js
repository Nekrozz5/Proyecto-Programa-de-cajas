import { NextResponse } from 'next/server';
import {
    generarReporteCSV,
    obtenerMetadatosReporteCSV,
    generarReporteExcel,
    obtenerTendenciasVentas,
    generarRCVComprasTXT,
    generarRCVComprasExcel,
    generarPaqueteMensualExcel
} from '../../../server/queries';
import { exigirUsuarioSesion } from '../../../server/lib/sesion';
import { ejecutarRequestEnTenant } from '../../../server/tenancy/request-context';

const ROLES_ADMIN = ['admin', 'propietario', 'developer'];

function sanitizarSufijo(cajaId, desde, hasta) {
    if (cajaId && Number.isFinite(Number(cajaId)) && Number(cajaId) > 0) {
        return `turno_${Number(cajaId)}`;
    }
    const regexFecha = /^\d{4}-\d{2}-\d{2}$/;
    const desdeLimpio = (desde && regexFecha.test(String(desde).trim())) ? String(desde).trim() : null;
    const hastaLimpio = (hasta && regexFecha.test(String(hasta).trim())) ? String(hasta).trim() : null;
    if (desdeLimpio || hastaLimpio) {
        return `${desdeLimpio || 'inicio'}_a_${hastaLimpio || 'hoy'}`;
    }
    return 'completo';
}

export async function GET(request) {
    return ejecutarRequestEnTenant(request, async () => {
      try {
        const usuarioSesion = await exigirUsuarioSesion(request, ROLES_ADMIN);

        const { searchParams } = new URL(request.url);
        const formato = searchParams.get('formato');
        const cajaId = searchParams.get('cajaId');
        const desde = searchParams.get('desde');
        const hasta = searchParams.get('hasta');
        const usuarioId = searchParams.get('usuarioId');
        const cajaFisicaId = searchParams.get('cajaFisicaId');
        const filtros = {
            margen: searchParams.get('margen') ?? undefined,
            desde: desde || null,
            hasta: hasta || null,
            usuarioId: usuarioId ? Number(usuarioId) : null,
            cajaFisicaId: cajaFisicaId ? Number(cajaFisicaId) : null,
            usuarioGenerador: `${usuarioSesion.nombre} (${usuarioSesion.rol})`
        };

        if (formato === 'xlsx') {
            const buffer = await generarReporteExcel(cajaId ? Number(cajaId) : null, filtros);
            const sufijo = sanitizarSufijo(cajaId, desde, hasta);
            const nombreArchivo = `reporte_contable_${sufijo}.xlsx`;
            return new NextResponse(buffer, {
                status: 200,
                headers: {
                    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'Content-Disposition': `attachment; filename="${nombreArchivo}"`
                }
            });
        }

        if (formato === 'csv') {
            const csv = await generarReporteCSV(cajaId ? Number(cajaId) : null, filtros);
            const sufijo = sanitizarSufijo(cajaId, desde, hasta);
            return new NextResponse(csv, {
                status: 200,
                headers: {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': `attachment; filename="reporte_contable_${sufijo}.csv"`
                }
            });
        }

        if (formato === 'csv_meta') {
            const metadata = await obtenerMetadatosReporteCSV(cajaId ? Number(cajaId) : null, filtros);
            const sufijo = sanitizarSufijo(cajaId, desde, hasta);
            return new NextResponse(JSON.stringify(metadata, null, 2), { status: 200, headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Disposition': `attachment; filename="reporte_contable_${sufijo}.metadata.json"`
            } });
        }

        if (formato === 'rcv_compras_txt') {
            const txt = await generarRCVComprasTXT({
                desde: filtros.desde,
                hasta: filtros.hasta,
                cajaId: cajaId ? Number(cajaId) : null,
                usuarioGenerador: filtros.usuarioGenerador
            });
            const sufijo = sanitizarSufijo(cajaId, desde, hasta);
            const nombreArchivo = `rcv_compras_${sufijo}.txt`;
            return new NextResponse(txt, {
                status: 200,
                headers: {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Content-Disposition': `attachment; filename="${nombreArchivo}"`
                }
            });
        }

        if (formato === 'rcv_compras_xlsx') {
            const buffer = await generarRCVComprasExcel({
                desde: filtros.desde,
                hasta: filtros.hasta,
                cajaId: cajaId ? Number(cajaId) : null,
                usuarioGenerador: filtros.usuarioGenerador
            });
            const sufijo = sanitizarSufijo(cajaId, desde, hasta);
            const nombreArchivo = `rcv_compras_${sufijo}.xlsx`;
            return new NextResponse(buffer, {
                status: 200,
                headers: {
                    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'Content-Disposition': `attachment; filename="${nombreArchivo}"`
                }
            });
        }

        if (formato === 'paquete_mensual') {
            const mes = searchParams.get('mes');
            const buffer = await generarPaqueteMensualExcel({ mes, usuarioGenerador: filtros.usuarioGenerador, margen: filtros.margen });
            return new NextResponse(buffer, { status: 200, headers: {
                'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'Content-Disposition': `attachment; filename="paquete_mensual_${mes}.xlsx"`
            } });
        }

        const tendencias = await obtenerTendenciasVentas();
        return NextResponse.json(tendencias);
      } catch (error) {
        return NextResponse.json({ error: error.message, pendientes: error.pendientes || [] }, { status: error.status || 500 });
      }
    });
}

export async function POST(request) {
    return ejecutarRequestEnTenant(request, async () => {
        try {
            const usuarioSesion = await exigirUsuarioSesion(request, ROLES_ADMIN);
            const { searchParams } = new URL(request.url);
            const mes = searchParams.get('mes');
            if (Number(request.headers.get('content-length') || 0) > 2_000_000) {
                return NextResponse.json({ error: 'El reporte del proveedor supera 2 MB' }, { status: 413 });
            }
            const reporteProveedorCsv = await request.text();
            if (reporteProveedorCsv.length > 2_000_000) {
                return NextResponse.json({ error: 'El reporte del proveedor supera 2 MB' }, { status: 413 });
            }
            const buffer = await generarPaqueteMensualExcel({ mes, reporteProveedorCsv, margen: searchParams.get('margen') ?? undefined,
                usuarioGenerador: `${usuarioSesion.nombre} (${usuarioSesion.rol})` });
            return new NextResponse(buffer, { status: 200, headers: {
                'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'Content-Disposition': `attachment; filename="paquete_mensual_${mes}.xlsx"`
            } });
        } catch (error) {
            return NextResponse.json({ error: error.message }, { status: error.status || 500 });
        }
    });
}
