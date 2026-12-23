'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { contarAvisosAction, detalleAvisoAction } from '../../../server/actions/avisos.actions';
import { resolverAvisoAnomaliaAction } from '../../../server/actions/anomalias.actions';
import { useAdmin } from '../_context/AdminContext';
import { FILTROS_INICIALES, useAvisos } from '../_lib/avisos';
import { reconciliarStockDeAvisos } from '../_lib/reposicion';
import { reconciliarVencimientosDeAvisos } from '../_lib/vencimientos';
import Anomalias, { ReglasAnomalias } from './Anomalias';

const fechaBolivia = new Intl.DateTimeFormat('es-BO', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'America/La_Paz'
});
const diaBolivia = new Intl.DateTimeFormat('es-BO', { dateStyle: 'short', timeZone: 'America/La_Paz' });
const diaDelPanel = () => diaBolivia.format(new Date());
const existenciaBolivia = new Intl.NumberFormat('es-BO', { maximumFractionDigits: 20 });
const estadosVencimiento = { proximo: 'Próximo', hoy: 'Hoy', vencido: 'Vencido' };
const causasStock = new Map([
    ['venta', 'Consumo de una venta'], ['merma', 'Registro de merma'],
    ['correccion', 'Corrección de inventario'], ['anulacion', 'Anulación de una venta'],
    ['reposicion', 'Compra de reposición'], ['minimo', 'Cambio del mínimo'],
    ['reconciliacion', 'Revisión del inventario al actualizar avisos']
]);
const filtrosDisponibles = [
    ['estado', 'Estado', [['activos', 'Activos'], ['pendientes', 'Pendientes'], ['resueltos', 'Resueltos'], ['todos', 'Todos']]],
    ['origen', 'Origen', [['', 'Todos los orígenes'], ['stock', 'Reposición'], ['vencimiento', 'Vencimiento'], ['anulacion', 'Anulación'], ['descuento', 'Descuento']]],
    ['prioridad', 'Prioridad', [['', 'Todas las prioridades'], ['alta', 'Alta'], ['media', 'Media'], ['baja', 'Baja']]]
];
const boton = 'min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 aria-disabled:opacity-50';

function Fecha({ valor }) {
    return <time dateTime={valor}>{fechaBolivia.format(new Date(valor))}</time>;
}

function cantidad(total, etiqueta) {
    return `${total} ${etiqueta}${total === 1 ? '' : 's'}`;
}

function DetalleStock({ stock }) {
    return (
        <div className="space-y-2 break-words">
            <p className="font-semibold">{stock.nombre}</p>
            <dl className="grid gap-2 sm:grid-cols-2">
                <div>
                    <dt>Existencia actual</dt>
                    <dd className="font-medium">{existenciaBolivia.format(stock.existencia)} {stock.unidad}</dd>
                </div>
                <div>
                    <dt>Mínimo de seguridad</dt>
                    <dd>{existenciaBolivia.format(stock.minimo)} {stock.unidad}</dd>
                </div>
                <div className="sm:col-span-2">
                    <dt>Causa de apertura</dt>
                    <dd>{causasStock.get(stock.causa) ?? 'Sin identificar'}</dd>
                </div>
            </dl>
            {stock.negativo && <p className="font-medium text-red-800">Stock negativo. Revisa el saldo en inventario.</p>}
        </div>
    );
}

export default function Avisos() {
    const { adminAutenticado } = useAdmin();
    const puedeResolver = ['admin', 'propietario'].includes(adminAutenticado?.rol);
    const dialogo = useRef(null);
    const entrada = useRef(null);
    const cierre = useRef(null);
    const encabezado = useRef(null);
    const peticionRevision = useRef(null);
    const peticionAnomalia = useRef(null);
    const abriendoHistorial = useRef(false);
    const vistaConocida = useRef(null);
    const ultimoDiaIntentado = useRef(null);
    const [filtros, setFiltros] = useState(FILTROS_INICIALES);
    const [reconciliando, setReconciliando] = useState(false);
    const [errorRevision, setErrorRevision] = useState(null);
    const [guardandoAnomalia, setGuardandoAnomalia] = useState(false);
    const [errorAnomalia, setErrorAnomalia] = useState(null);
    const [resultadoAnomalia, setResultadoAnomalia] = useState(null);
    const [mostrarReglas, setMostrarReglas] = useState(false);
    const cancelarAnomalia = useCallback(() => {
        peticionAnomalia.current?.abort();
        peticionAnomalia.current = null;
        setGuardandoAnomalia(false);
        setErrorAnomalia(null);
        setResultadoAnomalia(null);
        setMostrarReglas(false);
    }, []);
    const cancelarReconciliacion = useCallback(() => {
        peticionRevision.current?.abort();
        peticionRevision.current = null;
        setReconciliando(false);
    }, []);
    const alOcultar = useCallback(() => {
        cancelarReconciliacion();
        cancelarAnomalia();
        dialogo.current?.close();
        setFiltros(FILTROS_INICIALES);
    }, [cancelarAnomalia, cancelarReconciliacion]);
    useEffect(() => () => {
        peticionRevision.current?.abort();
        peticionAnomalia.current?.abort();
    }, []);

    const { totales, pagina, detalle, ocupado: cargando, error: errorAvisos, actualizar, verDetalle, marcarLeidos } = useAvisos(alOcultar);
    const ocupado = reconciliando || cargando || guardandoAnomalia;
    const error = errorRevision ?? (reconciliando ? null : errorAvisos);
    const vistaActual = totales?.vista;
    const sinLeer = pagina?.avisos.filter(aviso => !aviso.leidoEn).map(aviso => aviso.id) ?? [];
    const mostrarTotales = totales && !error && !reconciliando;
    const pendientes = mostrarTotales && cantidad(totales.pendientes, 'pendiente');
    const etiqueta = mostrarTotales ? `Avisos · ${pendientes}` : 'Avisos';

    async function actualizarConReconciliacion(filtrosActuales, revisarStock) {
        if (peticionRevision.current || error?.cambioSesion) return;
        const peticion = new AbortController();
        const diaRevision = diaDelPanel();
        peticionRevision.current = peticion;
        setReconciliando(true);
        setErrorRevision(null);
        try {
            let vista = vistaConocida.current ?? vistaActual;
            if (!vista) {
                const respuesta = await contarAvisosAction();
                if (peticion.signal.aborted) return;
                if (!respuesta.ok) throw Object.assign(new Error(respuesta.error), { status: respuesta.status });
                vista = respuesta.data.vista;
            }
            vistaConocida.current = vista;
            if (revisarStock) await reconciliarStockDeAvisos(vista, peticion.signal);
            await reconciliarVencimientosDeAvisos(vista, peticion.signal);
            if (!peticion.signal.aborted) await actualizar(filtrosActuales);
        } catch (fallo) {
            if (peticion.signal.aborted) return;
            const cambioSesion = [401, 403].includes(fallo?.status) ||
                (fallo?.status === 409 && fallo.cambioSesion !== false);
            setErrorRevision({
                cambioSesion,
                mensaje: cambioSesion
                    ? 'La sesión de avisos cambió o dejó de estar disponible.'
                    : 'No se pudieron cargar o actualizar los avisos.'
            });
        } finally {
            if (peticionRevision.current === peticion) {
                peticionRevision.current = null;
                ultimoDiaIntentado.current = diaRevision;
                setReconciliando(false);
            }
        }
    }

    const revisarDia = useEffectEvent(() => {
        if (document.hidden || !vistaActual || ocupado || ultimoDiaIntentado.current === diaDelPanel()) return;
        actualizarConReconciliacion(filtros, false);
    });

    useEffect(() => {
        if (!vistaActual) return;
        revisarDia();
        const temporizador = window.setInterval(() => revisarDia(), 30_000);
        return () => window.clearInterval(temporizador);
    }, [vistaActual]);

    function abrir() {
        cancelarReconciliacion();
        dialogo.current.showModal();
        cierre.current.focus();
        setFiltros(FILTROS_INICIALES);
        actualizarConReconciliacion(FILTROS_INICIALES, true);
    }

    function refrescar() {
        if (ocupado) return;
        encabezado.current.focus();
        actualizarConReconciliacion(filtros, true);
    }

    function cambiarFiltro(evento) {
        if (ocupado) return;
        const nuevos = { ...filtros, [evento.target.name]: evento.target.value };
        setFiltros(nuevos);
        actualizar(nuevos);
    }

    function mostrarPagina(antesDe) {
        if (ocupado) return;
        encabezado.current.focus();
        actualizar(filtros, antesDe);
    }

    function leer(ids) {
        if (ocupado) return;
        encabezado.current.focus();
        marcarLeidos(ids, filtros);
    }

    async function resolverAnomalia(id, motivo) {
        if (ocupado || peticionAnomalia.current || !vistaActual) return;
        const peticion = new AbortController();
        peticionAnomalia.current = peticion;
        setGuardandoAnomalia(true);
        setErrorAnomalia(null);
        setResultadoAnomalia(null);
        try {
            let respuesta = await resolverAvisoAnomaliaAction({ vista: vistaActual, id, motivo });
            if (peticion.signal.aborted) return;
            if (!respuesta.ok && respuesta.status === 409) {
                const confirmado = await detalleAvisoAction({ vista: vistaActual, id });
                if (peticion.signal.aborted) return;
                if (confirmado.ok && confirmado.data.vista === vistaActual && confirmado.data.aviso.anomalia?.revision) {
                    setResultadoAnomalia('El aviso ya estaba resuelto. La revisión registrada está disponible en Resueltos.');
                    encabezado.current?.focus();
                    await actualizar(filtros);
                    return;
                }
                respuesta = confirmado.ok ? { ok: false, status: 409 } : confirmado;
            }
            if ([401, 403, 409].includes(respuesta.status) || (respuesta.ok && respuesta.data.vista !== vistaActual)) {
                setErrorRevision({ cambioSesion: true, mensaje: 'La sesión de avisos cambió o dejó de estar disponible.' });
            } else if (respuesta.status === 404) {
                setResultadoAnomalia('El aviso o su objeto ya no está disponible.');
                encabezado.current?.focus();
                await actualizar(filtros);
            } else if (!respuesta.ok) {
                setErrorAnomalia(respuesta.status === 400
                    ? respuesta.error : 'No se pudo guardar la revisión. Vuelve a pulsar Resolver aviso para reintentar.');
            } else {
                setResultadoAnomalia('Aviso resuelto. Puedes consultar la revisión en Resueltos.');
                encabezado.current?.focus();
                await actualizar(filtros);
            }
        } catch {
            if (!peticion.signal.aborted) setErrorAnomalia('No se pudo guardar la revisión. Vuelve a pulsar Resolver aviso para reintentar.');
        } finally {
            if (peticionAnomalia.current === peticion) {
                peticionAnomalia.current = null;
                setGuardandoAnomalia(false);
            }
        }
    }

    function abrirHistorial(evento) {
        if (evento.ctrlKey || evento.metaKey || evento.shiftKey || evento.altKey) return;
        abriendoHistorial.current = true;
        dialogo.current.close();
    }

    return (
        <>
            <button type="button" ref={entrada} onClick={abrir}
                aria-label={etiqueta} aria-haspopup="dialog" aria-controls="centro-avisos-admin"
                className={`${boton} inline-flex items-center gap-1.5 px-2.5`}>
                <Bell aria-hidden="true" className="h-4 w-4 shrink-0" />
                {mostrarTotales && <span aria-hidden="true" className="tabular-nums">{totales.pendientes}</span>}
            </button>
            <dialog ref={dialogo} id="centro-avisos-admin" aria-labelledby="titulo-avisos-admin"
                onClose={() => {
                    cancelarReconciliacion();
                    cancelarAnomalia();
                    if (!document.hidden && !abriendoHistorial.current) entrada.current?.focus();
                    abriendoHistorial.current = false;
                }}
                className="m-auto max-h-[90dvh] w-[92vw] max-w-xl overflow-y-auto rounded-2xl border border-slate-200 bg-white p-4 text-slate-900 shadow-xl backdrop:bg-slate-950/60 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 ref={encabezado} tabIndex={-1} id="titulo-avisos-admin" className="text-lg font-bold">
                        Centro de notificaciones
                    </h2>
                    <button type="button" ref={cierre} className={boton} onClick={() => dialogo.current.close()}>
                        Cerrar avisos
                    </button>
                </div>
                {error ? (
                    <div className="mt-4 space-y-3">
                        <p role="alert" className="text-sm text-red-800">{error.mensaje}</p>
                        <button type="button" className={boton}
                            onClick={() => error.cambioSesion ? window.location.reload() : refrescar()}>
                            {error.cambioSesion ? 'Recargar sesión' : 'Reintentar'}
                        </button>
                    </div>
                ) : (
                    <div className="mt-4 space-y-4">
                        <p role="status" className="text-sm text-slate-600">
                            {guardandoAnomalia ? 'Guardando revisión…' : ocupado ? 'Cargando avisos…' :
                                mostrarTotales && `${pendientes} · ${cantidad(totales.activos, 'activo')}`}
                        </p>
                        <p aria-live="polite" className={resultadoAnomalia ? 'text-sm text-slate-700' : 'sr-only'}>{resultadoAnomalia}</p>
                        <div className="grid gap-2 sm:grid-cols-3">
                            {filtrosDisponibles.map(([nombre, titulo, opciones]) => (
                                <div key={nombre} className="grid min-w-0 gap-1 text-sm font-medium">
                                    <label htmlFor={`avisos-filtro-${nombre}`}>{titulo}</label>
                                    <select id={`avisos-filtro-${nombre}`} name={nombre}
                                        value={filtros[nombre]} onChange={cambiarFiltro}
                                        aria-disabled={ocupado} className={`${boton} w-full`}>
                                        {opciones.map(([valor, texto]) => <option key={valor} value={valor}>{texto}</option>)}
                                    </select>
                                </div>
                            ))}
                        </div>
                        <div className="flex flex-wrap gap-2">
                            <button type="button" className={boton} aria-disabled={ocupado} onClick={refrescar}>
                                Actualizar avisos
                            </button>
                            {puedeResolver && vistaActual && (
                                <button type="button" className={boton} aria-expanded={mostrarReglas}
                                    aria-controls={mostrarReglas ? 'reglas-anomalias' : undefined}
                                    onClick={() => setMostrarReglas(valor => !valor)}>
                                    Reglas de avisos horarios
                                </button>
                            )}
                            {!reconciliando && sinLeer.length > 0 && (
                                <button type="button" className={boton} aria-disabled={ocupado} onClick={() => leer(sinLeer)}>
                                    Marcar visibles como leídos ({sinLeer.length})
                                </button>
                            )}
                        </div>
                        {mostrarReglas && puedeResolver && vistaActual && (
                            <ReglasAnomalias key={vistaActual} vista={vistaActual} boton={boton} />
                        )}
                        {!reconciliando && pagina?.avisos.length === 0 && <p className="text-sm text-slate-600">No hay avisos para estos filtros.</p>}
                        {!reconciliando && pagina?.avisos.length > 0 && (
                            <ul aria-label="Avisos" className="space-y-2">
                                {pagina.avisos.map(aviso => {
                                    const expandido = detalle?.id === aviso.id;
                                    const accionDetalle = expandido ? 'Ocultar detalle' : 'Ver detalle';
                                    return (
                                        <li key={aviso.id} className="space-y-2 rounded-lg border border-slate-200 p-3">
                                            <h3 className="break-words text-sm font-semibold">{aviso.titulo}</h3>
                                            {aviso.vencimiento && (
                                                <p className="text-sm text-slate-700">
                                                    {estadosVencimiento[aviso.vencimiento.estado]} · Fecha informativa{' '}
                                                    <time dateTime={aviso.vencimiento.fecha}>{aviso.vencimiento.fecha}</time>
                                                </p>
                                            )}
                                            <p className="text-sm text-slate-700">
                                                Prioridad {aviso.prioridad} · {aviso.resueltoEn ? 'Resuelto' : 'Activo'} · {aviso.leidoEn ? 'Leído' : 'Sin leer'}
                                            </p>
                                            <p className="text-sm text-slate-600">Apertura <Fecha valor={aviso.abiertoEn} /></p>
                                            <div className="flex flex-wrap gap-2">
                                                <button type="button" className={boton} aria-disabled={ocupado}
                                                    aria-label={`${accionDetalle} de ${aviso.titulo}, aviso ${aviso.id}`}
                                                    aria-expanded={expandido}
                                                    onClick={() => {
                                                        if (ocupado) return;
                                                        setErrorAnomalia(null);
                                                        verDetalle(aviso.id);
                                                    }}>
                                                    {accionDetalle}
                                                </button>
                                                {!aviso.leidoEn && (
                                                    <button type="button" className={boton} aria-disabled={ocupado}
                                                        aria-label={`Marcar como leído: ${aviso.titulo}, aviso ${aviso.id}`}
                                                        onClick={() => leer([aviso.id])}>
                                                        Marcar como leído
                                                    </button>
                                                )}
                                            </div>
                                            {expandido && (
                                                <div aria-label="Detalle del aviso" role="region" className="space-y-1 rounded-lg bg-slate-50 p-2 text-sm">
                                                    <p>{detalle.objeto.tipo === 'insumo' ? 'Insumo' : 'Venta'} #{detalle.objeto.id}</p>
                                                    {detalle.anomalia && (
                                                        <Anomalias aviso={detalle} puedeResolver={puedeResolver} ocupado={ocupado}
                                                            guardando={guardandoAnomalia} error={errorAnomalia} boton={boton}
                                                            alResolver={resolverAnomalia} alAbrirHistorial={abrirHistorial} />
                                                    )}
                                                    {detalle.stock && <DetalleStock stock={detalle.stock} />}
                                                    {detalle.vencimiento && (
                                                        <div className="break-words">
                                                            <p className="font-semibold">{detalle.vencimiento.nombre}</p>
                                                            <p>Existencia actual {existenciaBolivia.format(detalle.vencimiento.existencia)} {detalle.vencimiento.unidad}</p>
                                                        </div>
                                                    )}
                                                    {detalle.resueltoEn && <p>Resolución <Fecha valor={detalle.resueltoEn} /></p>}
                                                    {detalle.leidoEn && <p>Lectura <Fecha valor={detalle.leidoEn} /></p>}
                                                </div>
                                            )}
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                        {!reconciliando && (pagina?.antesDe || pagina?.siguiente) && (
                            <nav aria-label="Páginas de avisos" className="flex flex-wrap gap-2">
                                {pagina.antesDe && <button type="button" className={boton} onClick={() => mostrarPagina(null)}>Primera página</button>}
                                {pagina.siguiente && <button type="button" className={boton} onClick={() => mostrarPagina(pagina.siguiente)}>Página siguiente</button>}
                            </nav>
                        )}
                    </div>
                )}
            </dialog>
        </>
    );
}
