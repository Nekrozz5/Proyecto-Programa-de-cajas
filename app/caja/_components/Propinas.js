'use client';

import { useEffect, useRef, useState } from 'react';
import { bolivianosACentavos, centavosABolivianos, cocienteYRestoCentavos } from '@/lib/dinero';
import {
    obtenerPropinasTurnoAction, listarBeneficiariosPropinaAction, registrarOperacionPropinaAction
} from '../../../server/actions/propinas.actions';
import { custodiaPropinas } from '../_lib/propinas';

const boton = 'rounded-lg bg-sky-700 px-3 py-2 font-semibold text-white hover:bg-sky-800 disabled:opacity-50';
const dinero = valor => `Bs ${valor.toFixed(2)}`;
const medio = valor => valor === 'qr' ? 'QR' : 'efectivo';
const fechaLocal = valor => new Date(valor).toLocaleString('es-BO', { timeZone: 'America/La_Paz' });

function Saldos({ titulo, saldo }) {
    return (
        <div className="rounded-lg bg-slate-50 p-3">
            <h4 className="font-semibold">{titulo}</h4>
            Efectivo {dinero(saldo.efectivo)} · QR {dinero(saldo.qr)}
        </div>
    );
}

function Registro({ fila, equipo, enviar, bloqueado }) {
    const [seleccion, setSeleccion] = useState([]);
    const [motivo, setMotivo] = useState('');
    const [confirmado, setConfirmado] = useState(false);
    const liquidar = fila.estado === 'pendiente';
    // El servidor entrega el equipo por ID numérico ascendente y calcula las cuotas definitivas.
    const personas = equipo.filter(p => seleccion.includes(p.id));
    const partes = personas.length ? cocienteYRestoCentavos(bolivianosACentavos(fila.importe), 1, personas.length) : null;
    const valido = liquidar ? partes?.cociente > 0 : motivo.trim().length >= 3;
    const nombre = id => `${equipo.find(p => String(p.id) === String(id))?.nombre ?? 'Usuario'} (#${id})`;

    function registrar(e) {
        e.preventDefault();
        if (!confirmado || !valido || bloqueado) return;
        enviar({
            clave: crypto.randomUUID(), ventaId: fila.ventaId, version: fila.version,
            ...(liquidar ? { tipo: 'liquidar', beneficiarios: seleccion } : { tipo: 'compensar', motivo: motivo.trim() })
        });
    }

    return (
        <article aria-label={`Propina de venta #${fila.ventaId}`} className="min-w-0 space-y-3 rounded-lg border border-slate-200 p-3">
            <div>
                <h4 className="font-bold">Venta #{fila.ventaId} · {fila.estado}</h4>
                <p>Productos {dinero(fila.montoTotal)} · Propina {dinero(fila.importe)} en {medio(fila.medio)}</p>
                <p className="text-xs text-slate-600">{fechaLocal(fila.fecha)} · Recibió {nombre(fila.receptorId)}</p>
            </div>
            {fila.historial.length === 0 && <p>Sin liquidaciones.</p>}
            {fila.historial.map(op => (
                <div key={op.clave} className="border-l-2 border-sky-300 pl-3">
                    <strong>{op.tipo === 'liquidar' ? 'Liquidación' : 'Compensación'} #{op.version}</strong>
                    <p className="text-xs">{fechaLocal(op.fecha)} · {nombre(op.actorId)}</p>
                    {op.motivo && <p>{op.motivo}</p>}
                    {op.reparto.map(c => <p key={c.usuarioId}>{nombre(c.usuarioId)} · {dinero(c.importe)}</p>)}
                </div>
            ))}
            {fila.estado === 'anulada' ? (
                <p>Anulada por {nombre(fila.anuladoPor)} · {fechaLocal(fila.fechaAnulacion)} · {fila.motivoAnulacion}</p>
            ) : (
                <form onSubmit={registrar}>
                    <fieldset disabled={bloqueado} className="min-w-0 space-y-2">
                        <legend className="font-semibold">{liquidar ? 'Repartir por igual' : 'Compensar el último reparto completo'}</legend>
                        {liquidar ? (
                            <>
                                <p>Los centavos sobrantes se asignan de uno en uno por ID ascendente.</p>
                                <div className="flex flex-wrap gap-2">
                                    {equipo.map(p => (
                                        <label key={p.id} className="flex min-w-0 items-center gap-2 rounded-md border p-2">
                                            <input type="checkbox" checked={seleccion.includes(p.id)} onChange={e => {
                                                setConfirmado(false);
                                                setSeleccion(e.target.checked ? [...seleccion, p.id] : seleccion.filter(id => id !== p.id));
                                            }} />
                                            <span>{p.nombre} (#{p.id})</span>
                                        </label>
                                    ))}
                                </div>
                                {personas.length > 0 && (valido ? (
                                    <p aria-live="polite">{personas.map((p, i) =>
                                        `#${p.id} · ${dinero(centavosABolivianos(partes.cociente + (i < partes.resto ? 1 : 0)))}`
                                    ).join(' / ')}</p>
                                ) : <p role="alert">Se requiere al menos un centavo por beneficiario.</p>)}
                            </>
                        ) : (
                            <label className="block">Motivo de la compensación
                                <input required minLength={3} maxLength={500} className="mt-1 w-full rounded-lg border p-2"
                                    value={motivo} onChange={e => { setMotivo(e.target.value); setConfirmado(false); }} />
                            </label>
                        )}
                        <label className="flex items-center gap-2 py-1">
                            <input type="checkbox" disabled={!valido} checked={confirmado} onChange={e => setConfirmado(e.target.checked)} />
                            Confirmo el {liquidar ? 'pago' : 'reintegro'} de {dinero(fila.importe)} en {medio(fila.medio)}
                        </label>
                        <button type="submit" className={boton} disabled={!confirmado || !valido}>
                            {liquidar ? 'Registrar liquidación' : 'Registrar compensación'}
                        </button>
                    </fieldset>
                </form>
            )}
        </article>
    );
}

export default function Propinas({ turno }) {
    const [detalle, setDetalle] = useState(null);
    const [estado, setEstado] = useState('');
    const [error, setError] = useState('');
    const [aviso, setAviso] = useState('');
    const [incierta, setIncierta] = useState(null);
    const ocupado = useRef(false);
    const botonConsulta = useRef(null);

    useEffect(() => {
        if (!estado && (error || aviso)) botonConsulta.current?.focus();
    }, [estado, error, aviso]);

    async function consultar() {
        if (ocupado.current) return;
        ocupado.current = true;
        setEstado('Cargando propinas…');
        setError('');
        setDetalle(null);
        try {
            const respuesta = await obtenerPropinasTurnoAction(turno.id);
            if (!respuesta.ok) return setError(respuesta.error);
            const filas = respuesta.data;
            const equipo = filas.length ? await listarBeneficiariosPropinaAction() : { ok: true, data: [] };
            if (!equipo.ok) return setError(equipo.error);
            setDetalle({ filas, equipo: equipo.data });
        } catch {
            setError('No se pudo consultar el turno. Verifica la conexión.');
        } finally {
            ocupado.current = false;
            setEstado('');
        }
    }

    async function enviar(solicitud) {
        if (ocupado.current) return;
        ocupado.current = true;
        setEstado('Registrando operación…');
        setAviso('');
        setError('');
        try {
            const respuesta = await registrarOperacionPropinaAction(solicitud);
            if (!respuesta.ok && respuesta.status >= 500) throw new Error();
            setIncierta(null);
            if (!respuesta.ok) {
                setError(respuesta.error);
                return;
            }
            setAviso(respuesta.data.repetida
                ? 'Operación ya registrada. No repitas la entrega de dinero.'
                : 'Operación registrada. Revisa el historial.');
        } catch {
            setIncierta(solicitud);
            setError(`Respuesta pendiente para la venta #${solicitud.ventaId}. Reintenta con la misma clave sin repetir la entrega.`);
            return;
        } finally {
            ocupado.current = false;
            setEstado('');
        }
        await consultar();
    }

    return (
        <section aria-label="Propinas del turno" className="min-w-0 space-y-3 text-sm text-slate-800 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-base font-bold">Propinas · Turno #{turno.id}</h3>
                <button ref={botonConsulta} type="button" className={boton} disabled={Boolean(estado)}
                    onClick={() => {
                        if (incierta) return enviar(incierta);
                        setAviso('');
                        consultar();
                    }}>
                    {incierta ? 'Reintentar operación' : error ? 'Reintentar consulta' : detalle ? 'Actualizar propinas' : 'Ver propinas'}
                </button>
            </div>
            <div role="status">{aviso} {estado}</div>
            {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-900">{error}</p>}
            {detalle && (detalle.filas.length === 0 ? <p>Sin propinas en este turno.</p> : (
                <>
                    <div className="grid gap-2 sm:grid-cols-2">
                        <Saldos titulo="En custodia ahora" saldo={custodiaPropinas(detalle.filas)} />
                        {turno.estado === 'cerrada' && (
                            <Saldos titulo="En custodia al cierre" saldo={custodiaPropinas(detalle.filas, Number(turno.veces_reabierta ?? 0))} />
                        )}
                    </div>
                    <p>Registra únicamente pagos y reintegros realizados. El sistema no transfiere dinero. Las operaciones posteriores al cierre conservan el arqueo guardado.</p>
                    {detalle.filas.map(fila => (
                        <Registro key={fila.ventaId} fila={fila} equipo={detalle.equipo}
                            enviar={enviar} bloqueado={Boolean(estado || error || incierta)} />
                    ))}
                </>
            ))}
        </section>
    );
}
