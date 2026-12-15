'use client';

import { useCaja } from '../_context/CajaContext';

export default function IndicadorConectividad() {
    const { estaOffline, sincronizacion } = useCaja();
    const { tickets, otras, progreso, error, reintentar } = sincronizacion;
    const pendientes = tickets.filter(v => v.estado === 'pendiente');
    const fallidas = tickets.filter(v => v.estado === 'con_error');
    const confirmadas = tickets.filter(v => v.estado === 'sincronizada');
    const completa = !estaOffline && !error && !progreso && !otras &&
        confirmadas.length > 0 && confirmadas.length === tickets.length;
    const boton = 'rounded border border-current px-2 py-1 font-semibold disabled:opacity-50';

    return (
        <section aria-label="Ventas sin conexión" className="mb-3 space-y-2 text-right text-sm text-slate-700">
            <div role="status" aria-live="polite" className="flex flex-wrap justify-end gap-2">
                {estaOffline ? <span className="font-medium text-red-700">Sin conexión</span> :
                    progreso ? <span>Sincronizando {progreso.actual} de {progreso.total} ventas…</span> :
                    completa ? <span className="font-medium text-emerald-700">Sincronización completada</span> :
                    <span>En línea</span>}
                {pendientes.length > 0 && <span>{pendientes.length} pendiente{pendientes.length === 1 ? '' : 's'}</span>}
                {fallidas.length > 0 && <span className="font-bold text-red-700">{fallidas.length} fallida{fallidas.length === 1 ? '' : 's'}</span>}
                {confirmadas.length > 0 && <span>{confirmadas.length} confirmada{confirmadas.length === 1 ? '' : 's'}</span>}
            </div>
            {error && <div role="alert">{error} <button type="button" className={boton} onClick={() => reintentar()}>Reintentar lectura</button></div>}
            {otras > 0 && <p>Hay ventas locales sin confirmar de otro operador o sin identidad. Revisa la sesión de origen.</p>}
            {fallidas.map(v => (
                <div key={v.claveVenta} className="rounded-lg border border-amber-300 bg-amber-50 p-2 text-amber-950">
                    Ticket {v.claveVenta.slice(0, 8)} · Turno #{v.cajaId} · {v.errorMensaje || 'Revisar venta local.'}{' '}
                    {v.proximoIntento && 'Hay un reintento automático previsto. '}
                    <button type="button" disabled={estaOffline || Boolean(progreso)} className={boton}
                        onClick={() => reintentar(v.claveVenta)}>Reintentar ticket {v.claveVenta.slice(0, 8)}</button>
                </div>
            ))}
            {(pendientes.length > 0 || confirmadas.length > 0) && (
                <details>
                    <summary className="cursor-pointer">Ver tickets locales</summary>
                    <ul className="max-h-36 overflow-auto">
                        {[...pendientes, ...confirmadas].map(v => (
                            <li key={v.claveVenta}>
                                {v.claveVenta.slice(0, 8)} · Turno #{v.cajaId} · {v.estado === 'pendiente' ? 'Pendiente' :
                                    v.movimientoId ? `Confirmada #${v.movimientoId}` : 'Sincronizada previamente'}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </section>
    );
}
