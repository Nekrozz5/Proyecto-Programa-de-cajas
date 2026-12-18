'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    previsualizarDevolucionAction, registrarDevolucionAction
} from '../../../server/actions/devoluciones.actions';

const bs = monto => `Bs ${monto.toFixed(2)}`;

function Resumen({ datos, articulos }) {
    return (
        <section className="space-y-3">
            <ul className="divide-y">
                {datos.lineas.map(l => {
                    const articulo = articulos.find(a => a.detalleId === l.detalleId);
                    return (
                        <li key={l.detalleId} className="py-2">
                            <strong>{l.cantidad} × {articulo.nombre}</strong> · #{l.detalleId}
                            {articulo.modificadores && <p>{articulo.modificadores}</p>}
                            <p>{l.reponer ? 'Con reposición' : 'Sin reposición'} · {bs(l.monto)}</p>
                        </li>
                    );
                })}
            </ul>
            <div className="rounded-lg bg-slate-100 p-4 space-y-1 tabular-nums">
                <p className="text-base font-bold">Reembolso de {bs(datos.monto)}</p>
                {datos.destinos.filter(p => p.monto > 0).map(p => (
                    <p key={p.pagoId}>
                        {p.metodo === 'qr' ? 'QR' : 'Efectivo'} · {bs(p.monto)} · Pago #{p.pagoId}
                        {p.confirmacionExterna === 'sin_confirmar' && (
                            <strong className="block text-amber-900">QR sin confirmación externa. Verifica el pago con el banco.</strong>
                        )}
                    </p>
                ))}
            </div>
            <p>El registro es interno. El sistema no transfiere dinero ni entrega efectivo.</p>
        </section>
    );
}

export default function Devoluciones({ ventaId, conectado, actualizarHistorial, alCerrar }) {
    const dialogo = useRef(null);
    const titulo = useRef(null);
    const enCurso = useRef(false);
    const [actividad, setActividad] = useState('Consultando saldo…');
    const [error, setError] = useState('');
    const [vista, setVista] = useState(null);
    const [seleccion, setSeleccion] = useState({});
    const [motivo, setMotivo] = useState('');
    const [pendiente, setPendiente] = useState(null);
    const [resultado, setResultado] = useState(null);
    const [saldoFinal, setSaldoFinal] = useState(null);
    const cotizada = vista?.lineas.length > 0;
    const disponibles = vista?.articulos.filter(a => a.disponible > 0) ?? [];
    const lineas = disponibles.filter(a => seleccion[a.detalleId]?.cantidad?.trim()).map(({ detalleId }) => ({
        detalleId, cantidad: seleccion[detalleId].cantidad.trim().replace(',', '.'),
        reponer: seleccion[detalleId].reponer ?? false
    }));

    const consultar = useCallback(async (pedido = [], soloSaldo = false) => {
        if (enCurso.current) return;
        enCurso.current = true;
        setActividad(pedido.length ? 'Calculando reembolso…' : 'Consultando saldo…');
        setError('');
        try {
            const res = await previsualizarDevolucionAction({ ventaId, lineas: pedido });
            if (!res.ok) {
                setError(res.error);
            } else if (soloSaldo) {
                setSaldoFinal(res.data.saldo);
            } else {
                setVista(res.data);
                if (!pedido.length) setSeleccion({});
            }
        } catch {
            setError('No se pudo consultar el saldo. Comprueba la conexión y vuelve a intentar.');
        } finally {
            enCurso.current = false;
            setActividad('');
        }
    }, [ventaId]);

    useEffect(() => {
        const elemento = dialogo.current;
        elemento.showModal();
        consultar();
        return () => elemento.close();
    }, [consultar]);

    useEffect(() => {
        if (!actividad) titulo.current.focus();
    }, [actividad]);

    function editar(detalleId, cambio) {
        setSeleccion(actual => ({ ...actual, [detalleId]: { ...actual[detalleId], ...cambio } }));
        setError('');
    }

    async function registrar() {
        if (enCurso.current || !conectado || resultado) return;
        if (!pendiente && !globalThis.crypto?.randomUUID) {
            setError('No se puede crear la clave de devolución. Usa una conexión segura.');
            return;
        }
        const solicitud = pendiente ?? {
            ventaId, motivo: motivo.trim(), clave: crypto.randomUUID(), revision: vista.revision,
            lineas: vista.lineas.map(({ detalleId, cantidad, reponer }) => ({ detalleId, cantidad, reponer }))
        };
        enCurso.current = true;
        setActividad('Registrando devolución…');
        setError('');
        setPendiente(solicitud);
        try {
            const res = await registrarDevolucionAction(solicitud);
            if (!res.ok && [400, 401, 403, 404, 409].includes(res.status)) {
                setError(res.error);
                if (!pendiente || ![401, 403].includes(res.status)) {
                    setPendiente(null);
                    setVista(null);
                }
                return;
            }
            if (!res.ok || res.data?.clave !== solicitud.clave || res.data.estado !== 'registrada_internamente' ||
                !res.data.movimientoId || String(res.data.ventaId) !== String(ventaId)) {
                throw new Error();
            }
            setResultado(res.data);
            setPendiente(null);
        } catch {
            setError('Resultado incierto. No repitas la entrega. Recupera el resultado con la misma clave.');
            return;
        } finally {
            enCurso.current = false;
            setActividad('');
        }
    }

    // Un fallo al refrescar nunca debe volver a enviar la devolución confirmada.
    useEffect(() => {
        if (resultado) consultar([], true);
    }, [resultado, consultar]);

    function cerrar() {
        dialogo.current.close();
        alCerrar();
        // Recargar el turno puede desmontar el historial mientras espera los datos.
        if (resultado || pendiente) actualizarHistorial();
    }

    const registrando = Boolean(pendiente && actividad);
    const bloqueado = !conectado || Boolean(actividad);
    return (
        <dialog ref={dialogo} aria-labelledby="titulo-devolucion"
            onCancel={evento => {
                evento.preventDefault();
                if (!pendiente) cerrar();
            }}
            className="m-auto max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-lg rounded-xl bg-white p-0 text-sm text-slate-800 shadow-xl backdrop:bg-slate-950/50">
            <div className="space-y-4 p-4 sm:p-6 [overflow-wrap:anywhere]">
                <h2 ref={titulo} tabIndex={-1} id="titulo-devolucion" className="text-lg font-bold outline-none">
                    Devolución · Venta #{ventaId}
                </h2>
                {actividad && <p role="status">{actividad}</p>}
                {!conectado && <p role="alert">Conéctate para continuar.</p>}
                {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-900">{error}</p>}
                {resultado ? (
                    <>
                        <p role="status" className="rounded-lg bg-emerald-50 p-3 font-semibold text-emerald-900">
                            Egreso interno #{resultado.movimientoId} registrado.
                            {resultado.repetida && ' Resultado recuperado. No vuelvas a entregar dinero.'}
                        </p>
                        <Resumen datos={resultado} articulos={vista.articulos} />
                        {saldoFinal !== null && <p>Saldo restante de {bs(saldoFinal)}</p>}
                    </>
                ) : cotizada ? (
                    <>
                        <Resumen datos={vista} articulos={vista.articulos} />
                        <p>Motivo · {motivo.trim()}</p>
                        {pendiente ? (
                            <p>Clave {pendiente.clave}. Si cierras, concilia el egreso en el historial antes de iniciar otra devolución.</p>
                        ) : (
                            <p>Al autorizar, esta venta y el egreso quedarán bloqueados para anulación.</p>
                        )}
                        <div className="flex flex-wrap gap-2">
                            {!pendiente && <Button variant="outline" onClick={() => {
                                setVista({ ...vista, lineas: [] });
                                setError('');
                            }}>Editar selección</Button>}
                            <Button disabled={bloqueado} onClick={registrar} className="min-h-11">
                                {pendiente ? 'Recuperar resultado' : 'Autorizar devolución'}
                            </Button>
                        </div>
                    </>
                ) : vista && (
                    !disponibles.length || !vista.saldo ? <p role="status">Sin saldo devolvible en esta venta.</p> : (
                        <form className="space-y-4" onSubmit={evento => {
                            evento.preventDefault();
                            if (lineas.length && motivo.trim().length >= 3 && !bloqueado) consultar(lineas);
                        }}>
                            <p>Saldo de la venta <strong>{bs(vista.saldo)}</strong>. Deja en blanco lo que conservas. Usa hasta cuatro decimales.</p>
                            <fieldset disabled={bloqueado} className="min-w-0 space-y-3">
                                {disponibles.map(a => (
                                    <div key={a.detalleId} className="space-y-2 rounded-lg border p-3">
                                        <p className="font-semibold">{a.nombre} · #{a.detalleId}</p>
                                        {a.modificadores && <p>{a.modificadores}</p>}
                                        <p>Disponible {a.disponible} de {a.cantidad} · Saldo {bs(a.saldo)}</p>
                                        <label className="block">
                                            Cantidad a devolver
                                            <Input inputMode="decimal" autoComplete="off" className="mt-1 min-h-11"
                                                aria-label={`Cantidad de ${a.nombre} #${a.detalleId}`}
                                                value={seleccion[a.detalleId]?.cantidad ?? ''}
                                                onChange={e => editar(a.detalleId, { cantidad: e.target.value })} />
                                        </label>
                                        {a.admiteReposicion ? (
                                            <label className="flex min-h-11 items-center gap-2">
                                                <input type="checkbox" className="size-5"
                                                    checked={seleccion[a.detalleId]?.reponer ?? false}
                                                    onChange={e => editar(a.detalleId, { reponer: e.target.checked })} />
                                                Reponer al inventario o cupo
                                            </label>
                                        ) : <p>Sin reposición por falta de consumo o cupo atribuible.</p>}
                                    </div>
                                ))}
                                <label className="block">
                                    Motivo de devolución (3 a 500 caracteres)
                                    <Input className="mt-1 min-h-11" required maxLength={500} value={motivo}
                                        onChange={e => setMotivo(e.target.value)} />
                                </label>
                            </fieldset>
                            <Button type="submit" className="min-h-11"
                                disabled={bloqueado || !lineas.length || motivo.trim().length < 3}>
                                Previsualizar reembolso
                            </Button>
                        </form>
                    )
                )}
                <div className="flex flex-wrap justify-end gap-2">
                    {error && !pendiente && <Button disabled={bloqueado} variant="outline" onClick={() => consultar([], Boolean(resultado))}>
                        Reintentar consulta
                    </Button>}
                    <Button variant="outline" className="min-h-11" disabled={registrando} onClick={cerrar}>
                        {pendiente ? 'Cerrar y conciliar' : 'Cerrar'}
                    </Button>
                </div>
            </div>
        </dialog>
    );
}
