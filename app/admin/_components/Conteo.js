'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    cancelarConteoAction,
    confirmarConteoAction,
    guardarCapturaAction,
    iniciarConteoAction,
    obtenerConteoAction,
    recontarInsumoAction
} from '../../../server/actions/conteo.actions';

const boton = 'min-h-11 h-auto w-full whitespace-normal sm:w-auto';
const cantidad = new Intl.NumberFormat('es-BO', { maximumFractionDigits: 4, useGrouping: false });
const fecha = new Intl.DateTimeFormat('es-BO', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/La_Paz'
});
const cambios = {
    baja: 'El insumo fue dado de baja.',
    unidad: 'Cambió la unidad de medida.',
    movimientos: 'Hay movimientos desde el corte.',
    saldo: 'Cambió el saldo desde el corte.',
    presentaciones: 'Cambiaron las presentaciones.'
};

function mostrarCantidad(valor, unidad) {
    return `${valor < 0 ? '−' : ''}${cantidad.format(Math.abs(valor))} ${unidad}`;
}

function Fecha({ instante }) {
    return <time dateTime={instante}>{fecha.format(new Date(instante))}</time>;
}

function Captura({ linea, bloqueado, guardar }) {
    const { captura, presentaciones, unidad } = linea;
    const [presentacion, setPresentacion] = useState(captura?.presentacionId ?? '');
    const [envases, setEnvases] = useState(captura?.envasesCerrados ?? '');
    const [sueltos, setSueltos] = useState(captura?.sueltosBase ?? '');
    const campo = useRef(null);
    useEffect(() => { campo.current?.focus(); }, []);

    function enviar(evento) {
        evento.preventDefault();
        guardar({
            presentacionId: presentacion || null,
            envasesCerrados: envases || 0,
            sueltosBase: String(sueltos).trim().replace(',', '.')
        });
    }

    return (
        <form onSubmit={enviar} className="mt-3">
            <fieldset disabled={bloqueado} className="grid min-w-0 gap-3 sm:grid-cols-2">
                <label className="grid min-w-0 gap-1">Cantidad suelta ({unidad})
                    <Input ref={campo} required inputMode="decimal" value={sueltos}
                        className="min-h-11 min-w-0 text-base" onChange={e => setSueltos(e.target.value)} />
                </label>
                {presentaciones.length > 0 && (
                    <>
                        <label className="grid min-w-0 gap-1">Presentación
                            <select value={presentacion} onChange={e => { setPresentacion(e.target.value); setEnvases(''); }}
                                className="min-h-11 w-full min-w-0 rounded-md border border-slate-300 bg-white px-2 text-base">
                                <option value="">Solo cantidad suelta</option>
                                {presentaciones.map(p => (
                                    <option key={p.id} value={p.id}>{p.nombre} ({p.cantidadBase} {unidad})</option>
                                ))}
                            </select>
                        </label>
                        <label className="grid min-w-0 gap-1">Envases cerrados
                            <Input type="number" inputMode="numeric" min="0" max="2147483647" step="1"
                                disabled={!presentacion} value={envases} className="min-h-11 min-w-0 text-base"
                                onChange={e => setEnvases(e.target.value)} />
                        </label>
                    </>
                )}
                <div className="sm:col-span-2">
                    <Button type="submit" className={boton}>Guardar captura</Button>
                </div>
            </fieldset>
        </form>
    );
}

export default function Conteo({ children, cargarTodo }) {
    const [visible, setVisible] = useState(false);
    const [conteo, setConteo] = useState(undefined);
    const [revision, setRevision] = useState(false);
    const [busqueda, setBusqueda] = useState('');
    const [editando, setEditando] = useState(null);
    const [motivo, setMotivo] = useState('');
    const [pendiente, setPendiente] = useState(false);
    const [fallo, setFallo] = useState(null);
    const [aviso, setAviso] = useState('');
    const enCurso = useRef(false);
    const titulo = useRef(null);

    useEffect(() => {
        if (visible) titulo.current?.focus();
    }, [visible, revision]);

    async function ejecutar(solicitud) {
        if (enCurso.current) return;
        enCurso.current = true;
        setPendiente(true);
        setFallo(null);
        setAviso('');
        const { accion, datos, alRevisar, mensaje, cerrarCaptura } = solicitud;
        const consulta = accion === obtenerConteoAction;
        try {
            const respuesta = await accion(datos);
            if (!respuesta.ok) {
                setFallo({
                    mensaje: respuesta.error,
                    reintento: respuesta.status >= 500 ? solicitud : null,
                    recargar: [401, 403, 404, 409].includes(respuesta.status)
                });
                return;
            }
            const siguiente = respuesta.data.conteo;
            setConteo(siguiente);
            if (consulta || cerrarCaptura) setEditando(null);
            if (alRevisar) setRevision(true);
            setAviso(mensaje ?? '');
        } catch {
            setFallo({
                mensaje: consulta
                    ? 'Se interrumpió la consulta. Vuelve a intentarlo cuando recuperes la conexión.'
                    : 'No llegó la respuesta. Reintenta la misma operación al recuperar la conexión.',
                reintento: solicitud
            });
        } finally {
            setPendiente(false);
            enCurso.current = false;
        }
    }

    function consultar(alRevisar = revision, sesionId = conteo?.sesionId) {
        return ejecutar({
            accion: obtenerConteoAction,
            datos: sesionId ? { sesionId } : {},
            alRevisar
        });
    }

    function abrir() {
        setVisible(true);
        setConteo(undefined);
        setRevision(false);
        setBusqueda('');
        setMotivo('');
        setEditando(null);
        void consultar(false, null);
    }

    function cambiar(accion, datos, mensaje, cerrarCaptura = false) {
        void ejecutar({
            accion,
            datos: { ...datos, sesionId: conteo.sesionId, version: conteo.version },
            mensaje,
            cerrarCaptura
        });
    }

    if (!visible) return (
        <>
            <div className="mb-4">
                <Button type="button" className={boton} onClick={abrir}>Inventario físico desde el celular</Button>
            </div>
            {children}
        </>
    );

    const abierta = conteo?.estado === 'abierto';
    const lineas = conteo?.lineas ?? [];
    const contadas = lineas.filter(l => l.captura !== null).length;
    const requiereRevision = lineas.some(l => l.recuentoPendiente || (l.conflicto && l.captura !== null));
    const bloqueado = pendiente || Boolean(fallo?.reintento || fallo?.recargar);
    const filtro = busqueda.trim().toLocaleLowerCase('es-BO');
    const visibles = revision || !abierta
        ? lineas
        : lineas.filter(l => `${l.nombre} ${l.unidad}`.toLocaleLowerCase('es-BO').includes(filtro));

    function cerrar(evento) {
        evento.preventDefault();
        const cancelar = evento.nativeEvent.submitter?.value === 'cancelar';
        if (!bloqueado && (cancelar || (contadas && !requiereRevision))) {
            cambiar(cancelar ? cancelarConteoAction : confirmarConteoAction, { motivo });
        }
    }

    return (
        <section className="mx-auto grid w-full min-w-0 max-w-4xl gap-4 break-words rounded-xl border border-slate-200 bg-white p-3 text-sm text-slate-900 sm:p-6"
            aria-labelledby="titulo-conteo-movil">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <h2 id="titulo-conteo-movil" ref={titulo} tabIndex={-1} className="text-xl font-bold">
                    {revision && abierta ? 'Revisión de diferencias' : 'Inventario físico desde el celular'}
                </h2>
                <Button variant="outline" className={boton} disabled={pendiente || Boolean(fallo?.reintento)}
                    onClick={() => {
                        setVisible(false);
                        if (conteo?.estado === 'confirmado') void cargarTodo?.();
                    }}>Volver a Insumos</Button>
            </div>

            <p role="status" className="empty:hidden">
                {pendiente ? (conteo === undefined ? 'Cargando conteo…' : 'Procesando conteo…') : aviso}
            </p>
            {fallo && (
                <div className="grid gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-rose-900">
                    <p role="alert">{fallo.mensaje}</p>
                    {fallo.reintento ? (
                        <Button variant="outline" className={boton} onClick={() => ejecutar(fallo.reintento)}>
                            {fallo.reintento.accion === obtenerConteoAction ? 'Reintentar consulta' : 'Reintentar la misma operación'}
                        </Button>
                    ) : (fallo.recargar || conteo === undefined) && (
                        <Button variant="outline" className={boton} onClick={() => consultar()}>
                            {conteo ? 'Actualizar revisión' : 'Reintentar consulta'}
                        </Button>
                    )}
                </div>
            )}
            {conteo === null && (
                <div className="grid gap-3">
                    <p>No hay un conteo abierto.</p>
                    <Button className={boton} disabled={bloqueado} onClick={() => ejecutar({
                        accion: iniciarConteoAction,
                        datos: { sesionId: crypto.randomUUID() }
                    })}>Iniciar conteo</Button>
                </div>
            )}
            {conteo && (
                <>
                    <div className="grid gap-1 text-slate-700">
                        <p>Corte del conteo <Fecha instante={conteo.corte} /> (La Paz)</p>
                        <p>{contadas} de {lineas.length} insumos contados</p>
                        {!abierta && (
                            <>
                                <p role="status" className="font-semibold">
                                    {conteo.estado === 'confirmado' ? 'Conteo confirmado' : 'Conteo cancelado'}
                                </p>
                                <p>Cierre <Fecha instante={conteo.cerradoEn} /> · Responsable #{conteo.cerradoPor}</p>
                                <p>Motivo del cierre · {conteo.motivo}</p>
                            </>
                        )}
                    </div>
                    {abierta && (
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                            {revision ? (
                                <>
                                    <Button variant="outline" className={boton} disabled={bloqueado}
                                        onClick={() => setRevision(false)}>Volver a capturas</Button>
                                    {!fallo?.recargar && (
                                        <Button variant="outline" className={boton} disabled={bloqueado}
                                            onClick={() => consultar()}>Actualizar revisión</Button>
                                    )}
                                </>
                            ) : (
                                <>
                                    <label className="grid min-w-0 flex-1 gap-1">Buscar insumo o unidad
                                        <Input type="search" value={busqueda} className="min-h-11 min-w-0 text-base"
                                            onChange={e => setBusqueda(e.target.value)} />
                                    </label>
                                    <Button variant="outline" className={boton} disabled={bloqueado}
                                        onClick={() => consultar(true)}>Revisar diferencias</Button>
                                </>
                            )}
                        </div>
                    )}
                    {revision && abierta && (
                        <p>Verifica el conteo contra el saldo al corte. Si hubo cambios, acuerda con el responsable si se recuenta o se omite la línea.</p>
                    )}
                    {!visibles.length && <p>No hay insumos que coincidan con la búsqueda.</p>}
                    {visibles.map(linea => {
                        const { insumoId, nombre, unidad, captura, conflicto, recuentoPendiente } = linea;
                        const id = `conteo-insumo-${insumoId}`;
                        return (
                            <article key={insumoId} aria-labelledby={id} className="grid min-w-0 gap-2 rounded-lg border border-slate-200 p-3">
                                <h3 id={id} className="font-semibold">{nombre}</h3>
                                <div className="flex flex-wrap gap-x-5 gap-y-1 text-slate-700">
                                    <p>Saldo al corte · {mostrarCantidad(linea.saldoCorte, unidad)}</p>
                                    {captura === null ? <p>Sin contar</p> : (
                                        <>
                                            <p>Conteo · {mostrarCantidad(linea.conteoBase, unidad)}</p>
                                            <p className="font-semibold">Diferencia · {mostrarCantidad(linea.diferencia, unidad)}</p>
                                        </>
                                    )}
                                </div>
                                {conflicto && (
                                    <p className="text-amber-900">
                                        {cambios[conflicto]} Saldo actual · {mostrarCantidad(linea.saldoActual, unidad)}
                                    </p>
                                )}
                                {linea.corte !== conteo.corte && <p>Corte de la línea <Fecha instante={linea.corte} /></p>}
                                {recuentoPendiente && <p className="font-medium">Recuento pendiente</p>}
                                {linea.ajusteId && <p>Ajuste de Kardex #{linea.ajusteId}</p>}
                                {abierta && (
                                    <>
                                        <div className="flex flex-wrap gap-2">
                                            {conflicto && conflicto !== 'baja' && (
                                                <Button variant="outline" className={boton} disabled={bloqueado}
                                                    onClick={() => cambiar(recontarInsumoAction, { insumoId }, 'Corte de la línea actualizado.', true)}>
                                                    {captura === null ? 'Preparar recuento' : 'Recontar y borrar captura'}
                                                </Button>
                                            )}
                                            {!conflicto && !revision && editando !== insumoId && (
                                                <Button variant="outline" className={boton} disabled={bloqueado}
                                                    onClick={() => setEditando(insumoId)}>{captura === null ? 'Capturar' : 'Editar captura'}</Button>
                                            )}
                                            {(captura !== null || recuentoPendiente) && (
                                                <Button variant="outline" className={boton} disabled={bloqueado}
                                                    onClick={() => cambiar(guardarCapturaAction, { insumoId, captura: null }, 'Insumo omitido.', true)}>
                                                    Omitir insumo
                                                </Button>
                                            )}
                                        </div>
                                        {editando === insumoId && !conflicto && !revision && (
                                            <Captura key={conteo.version} linea={linea} bloqueado={bloqueado}
                                                guardar={captura => cambiar(guardarCapturaAction, { insumoId, captura }, 'Captura guardada.', true)} />
                                        )}
                                    </>
                                )}
                            </article>
                        );
                    })}
                    {revision && abierta && (
                        <form onSubmit={cerrar} className="grid gap-3 rounded-lg bg-slate-50 p-3">
                            {requiereRevision && <p>Resuelve los cambios y recuentos pendientes antes de confirmar.</p>}
                            {contadas === 0 && <p>Guarda al menos una captura para poder confirmar.</p>}
                            <label className="grid min-w-0 gap-1">Motivo del cierre
                                <Input required minLength={3} maxLength={500} className="min-h-11 min-w-0 text-base"
                                    value={motivo} onChange={e => setMotivo(e.target.value)} disabled={bloqueado} />
                            </label>
                            <div className="flex flex-wrap gap-2">
                                <Button type="submit" value="confirmar" className={boton}
                                    disabled={bloqueado || contadas === 0 || requiereRevision}>Confirmar y aplicar ajustes</Button>
                                <Button type="submit" value="cancelar" variant="outline" className={boton}
                                    disabled={bloqueado}>Cancelar conteo</Button>
                            </div>
                        </form>
                    )}
                </>
            )}
        </section>
    );
}
