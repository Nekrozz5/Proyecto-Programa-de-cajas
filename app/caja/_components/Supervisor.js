'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { configurarPinSupervisorAction, revocarPinSupervisorAction } from '../../../server/actions/supervisor.actions';

const campo = 'mt-1 block w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:ring-2 focus:ring-sky-500';
const boton = 'rounded-lg bg-slate-800 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';

function Pin({ etiqueta }) {
    return (
        <label className="block min-w-0 font-semibold">
            {etiqueta}
            <input name="pin" type="password" autoComplete="off" inputMode="numeric" pattern="[0-9]{6,8}"
                minLength={6} maxLength={8} required className={campo} />
        </label>
    );
}

export function Supervisor({ supervisor, firma, sinRed, habilitado, descuento, total, solicitar }) {
    const { estado, error } = supervisor;
    const [completo, setCompleto] = useState(false);
    const ocupado = Boolean(estado?.solicitando);
    const formulario = useRef(null);

    // Un PIN que aún no se envió tampoco debe servir para una venta editada.
    useLayoutEffect(() => {
        const pin = formulario.current?.elements.pin;
        if (pin) pin.value = '';
        setCompleto(false);
    }, [firma, sinRed]);

    useLayoutEffect(() => {
        if (error) formulario.current?.elements.pin?.focus();
    }, [error]);

    if (estado?.enviado) return null;
    if (estado?.autorizacionId) {
        return (
            <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">
                Descuento aprobado para este cobro. {sinRed ? 'Recupera la conexión para cobrar.' : 'Si editas la venta, pide otra aprobación.'}
            </p>
        );
    }
    return (
        <form ref={formulario} aria-label="Aprobación de supervisor" autoComplete="off" aria-busy={ocupado}
            className="space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-slate-800"
            onSubmit={evento => {
                evento.preventDefault();
                const { responsable, pin } = evento.currentTarget.elements;
                const valor = pin.value;
                pin.value = '';
                setCompleto(false);
                if (!ocupado && habilitado && !sinRed) solicitar(responsable.value.trim(), valor);
            }}>
            <p className="font-bold">Aprobación de supervisor</p>
            <p>Descuento Bs {descuento.toFixed(2)} · Total Bs {total.toFixed(2)}</p>
            {sinRed ? <p role="status">Se necesita conexión para aprobar y cobrar.</p> : (
                <fieldset disabled={ocupado} className="grid min-w-0 gap-3 sm:grid-cols-2"
                    onChange={evento => {
                        const { responsable, pin } = evento.target.form.elements;
                        setCompleto(Boolean(responsable.value.trim()) && pin.validity.valid);
                    }}>
                    <label className="min-w-0 font-semibold">
                        Usuario del supervisor
                        <input name="responsable" required autoCapitalize="none" spellCheck={false} className={campo} />
                    </label>
                    <Pin etiqueta="PIN de aprobación (6 a 8 dígitos)" />
                </fieldset>
            )}
            {error && <p role="alert" className="font-semibold text-rose-800">{error}</p>}
            {!habilitado && <p>Completa el motivo y revisa los importes antes de solicitar la aprobación.</p>}
            <button type="submit" disabled={sinRed || !habilitado || !completo || ocupado} className={boton}>
                {ocupado ? 'Verificando…' : 'Solicitar aprobación'}
            </button>
        </form>
    );
}

export function GestionPinSupervisor({ sinRed }) {
    const [revocar, setRevocar] = useState(false);
    const [mensaje, setMensaje] = useState('');
    const [ocupado, setOcupado] = useState(false);
    const formulario = useRef(null);

    async function gestionar(evento) {
        evento.preventDefault();
        if (ocupado || sinRed) return;
        const { password, pin } = evento.currentTarget.elements;
        setOcupado(true);
        setMensaje('');
        try {
            const respuesta = revocar
                ? revocarPinSupervisorAction({ password: password.value })
                : configurarPinSupervisorAction({ password: password.value, pin: pin.value });
            evento.currentTarget.reset();
            const res = await respuesta;
            setMensaje(res.ok ? (revocar ? 'PIN revocado.' : 'PIN guardado por 90 días.') : res.error);
        } catch {
            setMensaje('No se pudo confirmar el cambio. Comprueba la conexión.');
        } finally {
            setOcupado(false);
        }
    }

    return (
        <details className="rounded-lg border p-3 text-sm" onToggle={e => {
            if (!e.currentTarget.open) {
                formulario.current?.reset();
                setMensaje('');
                setRevocar(false);
            }
        }}>
            <summary className="cursor-pointer font-semibold">Gestionar mi PIN de aprobación</summary>
            <form ref={formulario} autoComplete="off" onSubmit={gestionar}>
                <fieldset className="mt-3 min-w-0 space-y-3" disabled={ocupado || sinRed}>
                    <p>El cambio invalida las aprobaciones pendientes. El PIN solo sirve para descuentos excepcionales.</p>
                    <label className="block font-semibold">
                        Contraseña actual
                        <input type="password" name="password" required autoComplete="off" className={campo} />
                    </label>
                    {!revocar && <Pin etiqueta="Nuevo PIN de aprobación (6 a 8 dígitos)" />}
                    <label className="flex items-center gap-2">
                        <input type="checkbox" checked={revocar} onChange={e => {
                            setRevocar(e.target.checked);
                            setMensaje('');
                        }} />
                        Revocar mi PIN
                    </label>
                    <button type="submit" className={boton}>
                        {ocupado ? 'Procesando…' : revocar ? 'Confirmar revocación' : 'Guardar PIN'}
                    </button>
                </fieldset>
                <p role="status">{sinRed ? 'Se necesita conexión.' : mensaje}</p>
            </form>
        </details>
    );
}
