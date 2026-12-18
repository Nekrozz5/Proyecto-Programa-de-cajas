'use client';

import { useState } from 'react';
import { centavosABolivianos } from '@/lib/dinero';

const campo = 'block min-h-11 w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 py-2';
const importe = centavos => 'Bs ' + centavosABolivianos(centavos).toFixed(2);
const producto = linea => [linea.nombre, ...linea.opciones.map(op => op.nombre)].join(' · ');

function Reparto({ estado, ocupacion, previsualizar, principal, inicial }) {
    const [manual, setManual] = useState(inicial?.modo === 'por_lineas');
    const [personas, setPersonas] = useState(String(inicial?.personas ?? inicial?.partes?.length ??
        Math.min(50, Math.max(2, ocupacion))));
    const cantidad = Number(personas);
    const valido = Number.isInteger(cantidad) && cantidad >= 2 && cantidad <= 50;

    function enviar(evento) {
        evento.preventDefault();
        if (!valido) return;
        const datos = new FormData(evento.currentTarget);
        const decimal = nombre => datos.get(nombre).trim().replace(',', '.');
        const plan = manual ? {
            modo: 'por_lineas',
            partes: Array.from({ length: cantidad }, (_, i) => estado.lineas.flatMap(({ linea }) => {
                const asignada = decimal(linea + '-' + i);
                return asignada ? [{ linea, cantidad: asignada }] : [];
            }))
        } : { modo: 'iguales', personas: cantidad };
        plan.descuentoTotal = decimal('descuento') || '0';
        plan.motivoDescuento = datos.get('motivo').trim();
        previsualizar(plan);
    }

    return <form onSubmit={enviar} className="space-y-4">
        <p role="status">Sin partes pagadas. El primer cobro fija el reparto y el descuento de toda la cuenta.</p>
        <div className="grid gap-3 sm:grid-cols-2">
            <label>Repartir
                <select className={campo} value={manual ? 'por_lineas' : 'iguales'}
                    onChange={e => setManual(e.target.value === 'por_lineas')}>
                    <option value="iguales">En partes iguales</option>
                    <option value="por_lineas">Por producto o cantidad</option>
                </select>
            </label>
            <label>Personas que pagan
                <input className={campo} required type="number" min="2" max="50" value={personas}
                    onChange={e => setPersonas(e.target.value)} />
            </label>
            <label>Descuento de la cuenta (Bs)
                <input className={campo} name="descuento" inputMode="decimal" defaultValue={inicial?.descuentoTotal} />
            </label>
            <label>Motivo del descuento
                <input className={campo} name="motivo" maxLength={500} defaultValue={inicial?.motivoDescuento} />
            </label>
        </div>
        {manual && valido && <>
            <p>Asigna toda la cantidad de cada producto. Usa hasta cuatro decimales y deja en blanco a quien no lo comparte.</p>
            {estado.lineas.map(l => <fieldset key={l.linea} className="min-w-0 border-t">
                <legend className="font-semibold">{l.linea}. {producto(l)} · Libre {l.cantidadLibre}</legend>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {Array.from({ length: cantidad }, (_, i) => <label key={i}>Persona {i + 1}
                        <input className={campo} name={l.linea + '-' + i} inputMode="decimal"
                            defaultValue={inicial?.partes?.[i]?.find(a => a.linea === l.linea)?.cantidad} />
                    </label>)}
                </div>
            </fieldset>)}
        </>}
        <button className={principal} disabled={!valido}>Previsualizar reparto</button>
    </form>;
}

export default function Division({ estado, ocupacion, plan, previsualizar, editar, elegir, principal, secundario }) {
    return <div className="space-y-4">
        <div className="rounded-xl bg-teal-50 p-4 text-teal-950" aria-live="polite">
            <strong className="text-xl">Neto pendiente {importe(estado.pendienteCentavos)}</strong>
            <p>Bruto {importe(estado.brutoCentavos)} · Descuento {importe(estado.descuentoCentavos)} · Pagado {importe(estado.pagadoCentavos)}</p>
            {estado.motivoDescuento && <p>{estado.motivoDescuento}</p>}
        </div>
        <ul className="divide-y" aria-label="Cantidades de la cuenta">
            {estado.lineas.map(l => <li key={l.linea} className="py-2">
                {l.linea}. {producto(l)} · Pagada {l.cantidadPagada} · Libre {l.cantidadLibre}
            </li>)}
        </ul>
        {!estado.partes.length ? <Reparto estado={estado} ocupacion={ocupacion} inicial={plan}
            previsualizar={previsualizar} principal={principal} /> : <>
            {estado.divisionPersistida
                ? <p>Reparto confirmado. La mesa sigue ocupada hasta completar los pagos. No se puede editar, trasladar ni cobrar entera.</p>
                : <div className="space-y-2">
                    <p>Revisa las asignaciones. Cada cobro genera un recibo interno y descuenta el consumo de esa parte.</p>
                    <button className={secundario} onClick={editar}>Cambiar reparto</button>
                </div>}
            <div className="grid gap-3 sm:grid-cols-2">
                {estado.partes.map(p => <section key={p.parte} className="min-w-0 space-y-2 rounded-xl border p-4">
                    <h3 className="font-bold">Persona {p.parte} · {importe(p.netoCentavos)}</h3>
                    {p.descuentoCentavos > 0 && <p>Descuento incluido {importe(p.descuentoCentavos)}</p>}
                    {p.lineas.map(l => <p key={l.linea} className="text-sm">
                        {l.cantidad} × {producto(estado.lineas[l.linea - 1])} · {importe(l.netoCentavos)}
                    </p>)}
                    {p.estado === 'pagada'
                        ? <strong className="text-teal-800">Pagada · Recibo #{p.cobro.nroReciboInterno} · {p.cobro.metodoPago}</strong>
                        : <button className={principal} onClick={() => elegir(p)}>Cobrar persona {p.parte}</button>}
                </section>)}
            </div>
        </>}
    </div>;
}
