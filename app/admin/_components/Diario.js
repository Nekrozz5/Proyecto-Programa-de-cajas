'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { centavosABolivianos } from '../../../lib/dinero';
import { consultarDiarioAction, guardarProgramacionDiarioAction } from '../../../server/actions/diario.actions';

const medios = { efectivo: 'Efectivo', qr: 'QR', pedidos_ya: 'Pedidos Ya', yango: 'Yango' };
const estados = {
    pendiente: 'Pendiente', reservado: 'Reservado', enviando: 'Enviando',
    enviado: 'Aceptado por SMTP', fallido: 'Fallo seguro · reintento pendiente',
    incierto: 'Entrega incierta · requiere cotejo', cancelado: 'Cancelado'
};
const importe = new Intl.NumberFormat('es-BO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function instante(valor, zona) {
    return new Intl.DateTimeFormat('es-BO', {
        dateStyle: 'short', timeStyle: 'medium', timeZone: zona
    }).format(new Date(valor));
}

function Resumen({ resumen, etiqueta }) {
    return (
        <div className="space-y-2">
            <p className="text-sm">Tickets: {resumen.tickets} · Turnos con actividad: {resumen.turnos}</p>
            {resumen.sinConciliar > 0 && (
                <p className="text-sm text-amber-800">Movimientos con pagos sin conciliar: {resumen.sinConciliar}.</p>
            )}
            <div tabIndex={0} role="region" aria-label={etiqueta}
                className="overflow-x-auto rounded-md border focus-visible:outline focus-visible:outline-2">
                <table className="w-full text-sm">
                    <caption className="sr-only">Importes en bolivianos</caption>
                    <thead className="bg-slate-50 text-left">
                        <tr>
                            <th scope="col" className="px-2 py-2">Medio</th>
                            <th scope="col" className="px-2 py-2">Cobradas</th>
                            <th scope="col" className="px-2 py-2">Devoluciones</th>
                            <th scope="col" className="px-2 py-2">Netas</th>
                        </tr>
                    </thead>
                    <tbody>
                        {[['Total', resumen], ...Object.entries(medios).map(([clave, nombre]) => [nombre, resumen.medios[clave]])]
                            .map(([nombre, montos]) => (
                                <tr key={nombre} className="border-t">
                                    <th scope="row" className="px-2 py-2 text-left font-medium">{nombre}</th>
                                    {[montos.cobradas, montos.devoluciones, montos.netas].map((centavos, columna) => (
                                        <td key={columna} className="whitespace-nowrap px-2 py-2 tabular-nums">
                                            Bs {importe.format(centavosABolivianos(centavos))}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

function VistaDiario({ vista, destinatarios }) {
    const { resumen, fecha, zona, envios, version } = vista;
    return (
        <div className="min-w-0 space-y-4">
            <div>
                <h3 className="font-semibold">Vista previa del {fecha}</h3>
                <p className="text-sm text-slate-600">{vista.alcance} · {zona}</p>
                <p className="text-sm text-slate-600">
                    Destinatarios activos y verificados: {vista.destinatarios} · {vista.programacion.activo
                        ? (vista.vencido ? 'Hora programada alcanzada' : 'Antes de la hora programada')
                        : 'Programación desactivada'}
                </p>
            </div>
            {resumen.tickets === 0 && resumen.devoluciones === 0 && (
                <p className="text-sm">Día sin actividad comercial. El resumen programado se genera con importes en cero.</p>
            )}
            <Resumen resumen={resumen} etiqueta="Importes de la vista previa" />
            <div className="space-y-2">
                <h3 className="font-semibold">Estado de envío</h3>
                {version === 0 ? (
                    <p className="text-sm text-slate-600">Todavía no se ha generado un reporte para este día.</p>
                ) : (
                    <>
                        <p className="text-sm">{vista.correccion ? `Corrección v${version}` : `Versión ${version}`} · Generada el {instante(vista.generadoEn, zona)}</p>
                        {vista.cambios && (
                            <p className="text-sm text-amber-800">La vista previa difiere del resumen generado. Una corrección requiere revisión operativa.</p>
                        )}
                        <details className="space-y-2">
                            <summary className="w-fit cursor-pointer rounded text-sm font-medium focus-visible:outline focus-visible:outline-2">Ver resumen generado</summary>
                            <Resumen resumen={vista.resumenEmitido} etiqueta="Importes del resumen generado" />
                        </details>
                    </>
                )}
                {envios.length > 0 && (
                    <ul aria-label="Envíos por destinatario" className="grid gap-2 sm:grid-cols-2">
                        {envios.map(envio => {
                            const ficha = destinatarios.find(destino => String(destino.id) === String(envio.destinatarioId));
                            return (
                                <li key={`${envio.version}-${envio.destinatarioId}`} className="min-w-0 rounded-md border p-3 text-sm">
                                    <p className="font-medium">v{envio.version} · Destinatario #{envio.destinatarioId}</p>
                                    {ficha && <p className="break-all text-slate-600">{ficha.nombre || ficha.email}</p>}
                                    <p>{estados[envio.estado]} · Intentos: {envio.intentos}</p>
                                    {envio.enviadoEn && <p>Aceptación: {instante(envio.enviadoEn, zona)}</p>}
                                    {envio.estado === 'fallido' && envio.disponibleEn && (
                                        <p>Reintento a partir de: {instante(envio.disponibleEn, zona)}</p>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </div>
    );
}

export default function Diario({ destinatarios }) {
    const id = useId();
    const solicitud = useRef(0);
    const [fecha, setFecha] = useState('');
    const [vista, setVista] = useState(null);
    const [programacion, setProgramacion] = useState(null);
    const [borrador, setBorrador] = useState(null);
    const [consultando, setConsultando] = useState(true);
    const [guardando, setGuardando] = useState(false);
    const [errorConsulta, setErrorConsulta] = useState(null);
    const [errorGuardado, setErrorGuardado] = useState(null);
    const [mensajeGuardado, setMensajeGuardado] = useState(null);
    const ocupado = consultando || guardando;
    const ajuste = borrador ?? programacion;

    const consultar = useCallback(async (dia) => {
        const actual = ++solicitud.current;
        setConsultando(true);
        setErrorConsulta(null);
        setVista(null);
        try {
            const resultado = await consultarDiarioAction(dia);
            if (solicitud.current !== actual) return;
            if (!resultado.ok) {
                setErrorConsulta(resultado.error);
                return;
            }
            setFecha(resultado.data.fecha);
            setProgramacion(resultado.data.programacion);
            setVista(resultado.data);
        } catch {
            if (solicitud.current === actual) setErrorConsulta('No se pudo consultar el reporte diario.');
        } finally {
            if (solicitud.current === actual) setConsultando(false);
        }
    }, []);

    useEffect(() => {
        void consultar();
        return () => { solicitud.current++; };
    }, [consultar]);

    async function guardar(evento) {
        evento.preventDefault();
        if (ocupado) return;
        setGuardando(true);
        setErrorGuardado(null);
        setMensajeGuardado(null);
        try {
            const resultado = await guardarProgramacionDiarioAction(ajuste);
            if (!resultado.ok) {
                setErrorGuardado(resultado.error);
                return;
            }
            setProgramacion(resultado.data);
            setBorrador(null);
            setMensajeGuardado('Programación guardada.');
            await consultar(fecha || undefined);
        } catch {
            setErrorGuardado('No se pudo confirmar el guardado de la programación.');
        } finally {
            setGuardando(false);
        }
    }

    function editarProgramacion(cambio) {
        setBorrador({ ...ajuste, ...cambio });
        setMensajeGuardado(null);
        setErrorGuardado(null);
    }

    return (
        <Card role="region" aria-labelledby={`${id}-titulo`} className="min-w-0 gap-4 border border-slate-200 bg-white shadow-sm">
            <CardHeader>
                <CardTitle id={`${id}-titulo`} className="text-base font-bold sm:text-lg">Reporte diario por correo</CardTitle>
                <CardDescription>Resumen de todas las cajas del día cerrado, separado del correo de arqueo por turno.</CardDescription>
            </CardHeader>
            <CardContent className="min-w-0 space-y-5">
                {ajuste && (
                    <form onSubmit={guardar} aria-label="Programación del reporte diario" className="space-y-2">
                        <div className="flex flex-wrap items-end gap-3">
                            <label className="flex min-h-9 items-center gap-2 text-sm">
                                <input type="checkbox" checked={ajuste.activo} disabled={ocupado}
                                    className="size-4 shrink-0 accent-sky-700"
                                    onChange={e => editarProgramacion({ activo: e.target.checked })} />
                                Activar reporte diario automático
                            </label>
                            <div className="space-y-1">
                                <label htmlFor={`${id}-hora`} className="text-sm font-medium">Hora local de envío</label>
                                <Input id={`${id}-hora`} type="time" required value={ajuste.hora} disabled={ocupado}
                                    className="min-w-0" onChange={e => editarProgramacion({ hora: e.target.value })} />
                            </div>
                            <Button type="submit" aria-disabled={ocupado} variant="outline" className="max-w-full">
                                {errorGuardado ? 'Reintentar guardado' : 'Guardar programación'}
                            </Button>
                        </div>
                        <p className="text-sm text-slate-600">Hora de Bolivia. Desactivar pausa los nuevos envíos.</p>
                        {errorGuardado && <p role="alert" className="text-sm text-red-700">{errorGuardado}</p>}
                    </form>
                )}
                <form aria-label="Consulta del reporte diario" className="flex flex-wrap items-end gap-3"
                    onSubmit={evento => {
                        evento.preventDefault();
                        if (!ocupado) void consultar(fecha || undefined);
                    }}>
                    <div className="space-y-1">
                        <label htmlFor={`${id}-fecha`} className="text-sm font-medium">Fecha del día cerrado</label>
                        <Input id={`${id}-fecha`} type="date" value={fecha} disabled={ocupado} className="min-w-0"
                            onChange={e => { setFecha(e.target.value); setVista(null); setErrorConsulta(null); }} />
                    </div>
                    <Button type="submit" variant="outline" aria-disabled={ocupado}>
                        {errorConsulta ? 'Reintentar consulta' : 'Consultar resumen'}
                    </Button>
                </form>
                <div role="status" className="text-sm text-slate-700">
                    {consultando ? 'Cargando reporte diario…' : guardando ? 'Guardando programación…' : mensajeGuardado}
                </div>
                {errorConsulta && <p role="alert" className="text-sm text-red-700">{errorConsulta}</p>}
                {vista && <VistaDiario vista={vista} destinatarios={destinatarios} />}
            </CardContent>
        </Card>
    );
}
