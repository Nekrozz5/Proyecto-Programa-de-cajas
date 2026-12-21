'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { consultarHistorialAction } from '../../../server/actions/auditoria.actions';

const TIPOS = {
    reapertura: 'Reapertura de turno',
    anulacion: 'Anulación de movimiento',
    correccion_compra: 'Corrección de compra',
    descuento_autorizado: 'Descuento autorizado',
    alta_usuario: 'Alta de usuario',
    baja_usuario: 'Baja de usuario',
    cambio_credencial: 'Cambio de credencial',
    permiso_fiscal_habilitado: 'Permiso fiscal habilitado',
    permiso_fiscal_deshabilitado: 'Permiso fiscal deshabilitado'
};
const ENTIDADES = {
    cajas: 'Turno', movimientos: 'Movimiento', movimientos_insumos: 'Compra', usuarios: 'Usuario'
};
const FILTROS_INICIALES = { desde: '', hasta: '', usuarioId: '', tipo: '' };
const ERROR_CONSULTA = 'No se pudo consultar el historial.';
const FORMATO = new Intl.DateTimeFormat('es-BO', {
    timeZone: 'America/La_Paz', dateStyle: 'medium', timeStyle: 'medium'
});

function fechaLocal(instante) {
    return FORMATO.format(new Date(instante));
}

export default function Auditoria() {
    const [filtros, setFiltros] = useState(FILTROS_INICIALES);
    const [consulta, setConsulta] = useState({ filtros: FILTROS_INICIALES, cursores: [null] });
    const [respuesta, setRespuesta] = useState(null);
    const estadoConsulta = useRef(null);

    useEffect(() => {
        let descartada = false;
        async function cargar() {
            try {
                const { desde, hasta, usuarioId, tipo } = consulta.filtros;
                const res = await consultarHistorialAction({
                    desde: desde || null, hasta: hasta || null, usuarioId: usuarioId.trim() || null,
                    tipo: tipo || null, cursor: consulta.cursores.at(-1)
                });
                if (descartada) return;
                if (res.ok) {
                    setRespuesta({ consulta, data: res.data, error: null });
                } else {
                    const error = res.status >= 500 ? ERROR_CONSULTA : res.error || ERROR_CONSULTA;
                    setRespuesta({ consulta, data: null, error });
                }
            } catch {
                if (!descartada) setRespuesta({ consulta, data: null, error: ERROR_CONSULTA });
            }
        }
        cargar();
        return () => { descartada = true; };
    }, [consulta]);

    const cargando = respuesta?.consulta !== consulta;
    const data = cargando ? null : respuesta.data;
    const error = cargando ? null : respuesta.error;
    const pagina = consulta.cursores.length;
    const filtrosPendientes = Object.keys(filtros).some(campo => filtros[campo] !== consulta.filtros[campo]);

    function cambiarFiltro(e) {
        setFiltros(actual => ({ ...actual, [e.target.name]: e.target.value }));
    }

    function consultar(e) {
        e.preventDefault();
        solicitarConsulta({ filtros, cursores: [null] });
    }

    function solicitarConsulta(nuevaConsulta) {
        estadoConsulta.current?.focus();
        setConsulta(nuevaConsulta);
    }

    return (
        <section aria-labelledby="titulo-historial-acciones" className="mt-4 flex min-w-0 flex-col gap-4 text-sm">
            <h3 id="titulo-historial-acciones" className="font-semibold text-slate-900">Historial de acciones</h3>
            <p className="text-slate-600">Hechos confirmados del negocio. Fechas y horas de Bolivia (UTC−4).</p>
            <form onSubmit={consultar}>
                <fieldset disabled={cargando} className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                    <label className="flex min-w-0 flex-col gap-1 font-medium">
                        Desde
                        <Input type="date" name="desde" value={filtros.desde} onChange={cambiarFiltro} className="min-w-0" />
                    </label>
                    <label className="flex min-w-0 flex-col gap-1 font-medium">
                        Hasta
                        <Input type="date" name="hasta" value={filtros.hasta} onChange={cambiarFiltro} className="min-w-0" />
                    </label>
                    <label className="flex min-w-0 flex-col gap-1 font-medium">
                        ID de usuario (ejecutor o autorizador)
                        <Input name="usuarioId" inputMode="numeric" value={filtros.usuarioId} onChange={cambiarFiltro} />
                    </label>
                    <label className="flex min-w-0 flex-col gap-1 font-medium">
                        Tipo de acción
                        <select name="tipo" value={filtros.tipo} onChange={cambiarFiltro}
                            className="h-9 w-full rounded-md border border-input bg-background px-2 focus-visible:outline-2 focus-visible:outline-ring">
                            <option value="">Todas las acciones</option>
                            {Object.entries(TIPOS).map(([tipo, nombre]) => <option key={tipo} value={tipo}>{nombre}</option>)}
                        </select>
                    </label>
                    <div className="flex flex-wrap gap-2 sm:col-span-2">
                        <Button type="submit">Consultar historial</Button>
                        <Button type="button" variant="outline" onClick={() => {
                            setFiltros(FILTROS_INICIALES);
                            solicitarConsulta({ filtros: FILTROS_INICIALES, cursores: [null] });
                        }}>Limpiar filtros</Button>
                    </div>
                </fieldset>
            </form>
            {filtrosPendientes && <p className="text-slate-600">Pulsa Consultar historial para aplicar los filtros.</p>}

            <div ref={estadoConsulta} tabIndex={-1} aria-live="polite" role="status" className="text-slate-700 focus-visible:outline-2 focus-visible:outline-ring">
                {cargando ? 'Cargando historial…' : data && (
                    data.eventos.length ? `Página ${pagina} · ${data.eventos.length} acciones` : 'No hay acciones para los filtros aplicados.'
                )}
            </div>
            {error && (
                <div className="rounded-md border border-red-200 bg-red-50 p-3 text-red-800">
                    <p role="alert">{error}</p>
                    <Button type="button" variant="outline" className="mt-2" onClick={() => solicitarConsulta({ ...consulta })}>
                        Reintentar consulta
                    </Button>
                </div>
            )}
            {data && (
                <>
                    <ul aria-label="Acciones confirmadas" className="grid min-w-0 gap-2">
                        {data.eventos.map(evento => (
                            <li key={evento.id} className="min-w-0 rounded-md border border-slate-200 p-3 [overflow-wrap:anywhere]">
                                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                                    <strong className="text-slate-900">{TIPOS[evento.tipo]}</strong>
                                    <time className="text-slate-600" dateTime={evento.instante}>{fechaLocal(evento.instante)}</time>
                                </div>
                                <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2 xl:grid-cols-4">
                                    <div><dt className="text-slate-500">Entidad</dt><dd>{ENTIDADES[evento.entidad]} #{evento.entidadId}</dd></div>
                                    <div><dt className="text-slate-500">Ejecutor</dt><dd>{evento.actorId ? `Usuario #${evento.actorId}` : 'Sin registro'}</dd></div>
                                    <div><dt className="text-slate-500">Autorizador</dt><dd>{evento.autorizadorId ? `Usuario #${evento.autorizadorId}` : 'Sin registro separado'}</dd></div>
                                    <div><dt className="text-slate-500">Resultado</dt><dd className="text-emerald-800">{evento.resultado === 'confirmado' && 'Confirmado'}</dd></div>
                                    <div className="sm:col-span-2"><dt className="text-slate-500">Motivo</dt><dd>{evento.motivo ?? 'No disponible'}</dd></div>
                                    <div className="sm:col-span-2"><dt className="text-slate-500">Referencia de origen</dt><dd className="font-mono text-xs">{evento.id}</dd></div>
                                </dl>
                            </li>
                        ))}
                    </ul>
                    <nav aria-label="Paginación del historial" className="flex flex-wrap gap-2">
                        <Button variant="outline" type="button" disabled={pagina === 1 || filtrosPendientes}
                            onClick={() => solicitarConsulta({ ...consulta, cursores: consulta.cursores.slice(0, -1) })}>Anterior</Button>
                        <Button variant="outline" type="button" disabled={!data.siguienteCursor || filtrosPendientes}
                            onClick={() => solicitarConsulta({ ...consulta, cursores: [...consulta.cursores, data.siguienteCursor] })}>Siguiente</Button>
                    </nav>
                    {data.cobertura && (
                        <details className="rounded-md border border-slate-200 p-3 text-slate-700">
                            <summary className="cursor-pointer font-medium">Cobertura histórica de las fuentes</summary>
                            <p className="my-2">Primer evento conservado por fuente y tipo en el negocio, independiente de los filtros. Las fuentes sin eventos no tienen fecha observable.</p>
                            <ul className="list-disc space-y-1 pl-5 [overflow-wrap:anywhere]">
                                <li>Reaperturas y anulaciones auditadas desde la migración v10.</li>
                                <li>Anulaciones históricas fechadas desde v1 y correcciones de compras desde v8.</li>
                                <li>Descuentos autorizados y consumidos desde v15.</li>
                                <li>Cambios de usuarios desde la activación del registro administrativo en cada negocio.</li>
                            </ul>
                            {data.cobertura.length ? (
                                <ul className="mt-3 space-y-1 [overflow-wrap:anywhere]">
                                    {data.cobertura.map(fuente => (
                                        <li key={`${fuente.origen}:${fuente.tipo}`}>
                                            {TIPOS[fuente.tipo]} · {fuente.origen} · <time dateTime={fuente.primerEvento}>{fechaLocal(fuente.primerEvento)}</time>
                                        </li>
                                    ))}
                                </ul>
                            ) : <p className="mt-3">Todavía no hay eventos conservados.</p>}
                        </details>
                    )}
                </>
            )}
        </section>
    );
}
