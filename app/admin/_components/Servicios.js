'use client';

import { useEffect, useState } from 'react';
import { guardarServicioAction, obtenerServiciosAction } from '../../../server/actions/servicios.actions';

const campo = 'min-h-11 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900';
const boton = 'min-h-11 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold disabled:opacity-50';
const principal = boton + ' border-slate-900 bg-slate-900 text-white hover:bg-slate-800';
const sugeridos = [
    { nombre: 'Agua', tipo: 'variable' },
    { nombre: 'Luz', tipo: 'variable' },
    { nombre: 'Alquiler', tipo: 'fijo' }
];
const tipos = { fijo: 'Fijo', variable: 'Variable', pausado: 'Pausado' };
const bs = valor => 'Bs ' + valor.toFixed(2);
const formatoMes = new Intl.DateTimeFormat('es-BO', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const mesTexto = mes => formatoMes.format(new Date(mes + '-01T00:00:00Z'));

function FormularioServicio({ mes, servicio, cancelar, guardado, actualizar }) {
    const [nombre, setNombre] = useState(servicio.nombre);
    const [tipo, setTipo] = useState(servicio.tipo);
    const [importe, setImporte] = useState(servicio.importe == null ? '' : servicio.importe.toFixed(2));
    const [enCaja, setEnCaja] = useState(servicio.enCaja ?? false);
    const [guardando, setGuardando] = useState(false);
    const [error, setError] = useState(null);
    const edicion = Boolean(servicio.version);
    const sinImporte = tipo === 'pausado' || !importe.trim();

    async function guardar(evento) {
        evento.preventDefault();
        if (guardando) return;
        setGuardando(true);
        setError(null);
        try {
            const res = await guardarServicioAction({
                mes, nombre, tipo, importe: sinImporte ? null : importe.trim(),
                version: servicio.version ?? 0, enCaja: !sinImporte && enCaja
            });
            if (res.ok) guardado(nombre.trim());
            else setError(res);
        } catch {
            setError({ error: 'No se pudo confirmar el guardado. Actualiza la lista para comprobarlo.', status: 409 });
        } finally {
            setGuardando(false);
        }
    }

    return <form onSubmit={guardar} className="rounded-xl border border-sky-200 bg-sky-50 p-4">
        <fieldset disabled={guardando} className="min-w-0 space-y-3">
            <legend className="font-semibold">{edicion ? 'Editar servicio' : 'Agregar servicio'} · {mesTexto(mes)}</legend>
            <div className="grid gap-3 sm:grid-cols-3">
                <label className="min-w-0 font-medium">Servicio
                    <input className={campo} required maxLength={80} placeholder="Ej. Internet" readOnly={edicion}
                        value={nombre} onChange={e => setNombre(e.target.value)} />
                </label>
                <label className="min-w-0 font-medium">Tipo de costo
                    <select className={campo} value={tipo} onChange={e => {
                        setTipo(e.target.value);
                        setEnCaja(false);
                    }}>
                        <option value="fijo">Fijo mensual</option>
                        <option value="variable">Variable por mes</option>
                        {edicion && <option value="pausado">Pausado</option>}
                    </select>
                </label>
                {tipo !== 'pausado' && <label className="min-w-0 font-medium">Importe mensual (Bs)
                    <input className={campo} required={tipo === 'fijo'} inputMode="decimal" value={importe}
                        placeholder={tipo === 'fijo' ? '0,00' : 'Pendiente'} onChange={e => {
                            setImporte(e.target.value);
                            setEnCaja(false);
                        }} />
                </label>}
            </div>
            <p className="text-slate-700">
                {tipo === 'fijo' && 'El importe se repite desde ' + mesTexto(mes) + ' hasta el próximo cambio. Los meses anteriores se conservan.'}
                {tipo === 'variable' && 'El importe solo cuenta para ' + mesTexto(mes) + '. Déjalo vacío si aún no recibiste la factura. El siguiente mes quedará pendiente.'}
                {tipo === 'pausado' && 'Desde ' + mesTexto(mes) + ' se deja de sumar este servicio hasta el próximo cambio.'}
            </p>
            {!sinImporte && <label className="flex min-h-11 items-center gap-2">
                <input type="checkbox" className="size-5 shrink-0" checked={enCaja} onChange={e => setEnCaja(e.target.checked)} />
                Ya registré este importe como gasto operativo de caja en {mesTexto(mes)}.
            </label>}
            {error && <p role="alert" className="text-red-800">{error.error}</p>}
            <div className="flex flex-wrap gap-2">
                {error?.status === 409 ? <button type="button" className={principal} onClick={actualizar}>Actualizar lista</button>
                    : <button type="submit" className={principal}>{guardando ? 'Guardando…' : 'Guardar servicio'}</button>}
                <button type="button" className={boton + ' bg-white'} onClick={cancelar}>Cancelar</button>
            </div>
        </fieldset>
    </form>;
}

export default function Servicios() {
    const [consulta, setConsulta] = useState({});
    const [datos, setDatos] = useState(null);
    const [error, setError] = useState('');
    const [aviso, setAviso] = useState('');
    const [editor, setEditor] = useState(null);

    useEffect(() => {
        let activa = true;
        obtenerServiciosAction(consulta).then(res => {
            if (!activa) return;
            if (res.ok) setDatos(res.data);
            else setError(res.error);
        }).catch(() => {
            if (activa) setError('No se pudieron cargar los servicios. Comprueba tu conexión.');
        });
        return () => { activa = false; };
    }, [consulta]);

    function consultar(mes, mensaje = '') {
        setEditor(null);
        setError('');
        setAviso(mensaje);
        setDatos(null);
        setConsulta(mes ? { mes } : {});
    }

    const mes = datos?.mes || consulta.mes || '';
    const sugerencias = sugeridos.filter(s => !datos?.servicios.some(item => item.nombre.toLowerCase() === s.nombre.toLowerCase()));

    return <section aria-label="Costos de servicios" className="min-w-0 space-y-4 rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-900 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
                <h2 className="text-lg font-bold">Costos de servicios</h2>
                <p className="text-slate-600">Elige el mes desde el que cambia el costo. Los servicios se descuentan en el paquete mensual sin modificar el arqueo.</p>
            </div>
            <div className="flex min-w-0 flex-wrap items-end gap-2">
                <label className="min-w-0 font-medium">Mes de servicios
                    <input type="month" className={campo} value={mes} disabled={!!editor || (!datos && !error)}
                        onChange={e => { if (e.target.value) consultar(e.target.value); }} />
                </label>
                {!editor && datos && <button type="button" className={boton} onClick={() => consultar(mes)}>Actualizar servicios</button>}
            </div>
        </div>
        {aviso && <p role="status" className="font-medium text-emerald-800">{aviso}</p>}
        {error ? <div className="space-y-2"><p role="alert" className="text-red-800">{error}</p>
            <button type="button" className={boton} onClick={() => consultar(mes)}>Reintentar consulta</button>
        </div> : !datos ? <p role="status">Cargando servicios…</p> : <>
            <dl className="grid gap-2 sm:grid-cols-3">
                {[['Fijos', datos.fijos], ['Variables registrados', datos.variables], ['Total del mes', datos.total]].map(([etiqueta, valor], i) =>
                    <div key={etiqueta} className={'rounded-lg p-3 ' + (i === 2 ? 'bg-slate-900 text-white' : 'bg-slate-50')}>
                        <dt>{etiqueta}</dt><dd className="text-lg font-bold tabular-nums">{bs(valor)}</dd>
                    </div>)}
            </dl>
            {datos.pendientes > 0 && <p className="rounded-lg bg-amber-50 p-3 text-amber-900">
                Total parcial. Servicios sin importe para {mesTexto(mes)} ({datos.pendientes}).
            </p>}
            {datos.enCaja > 0 && <p>Ya incluidos en caja {bs(datos.enCaja)} · Gasto adicional {bs(datos.adicionales)}</p>}
            {editor ? <FormularioServicio mes={mes} servicio={editor} cancelar={() => setEditor(null)}
                actualizar={() => consultar(mes)} guardado={nombre => consultar(mes, nombre + ' guardado para ' + mesTexto(mes) + '.')} /> : <>
                {datos.editable && <div className="flex flex-wrap gap-2">
                    {sugerencias.map(s => <button key={s.nombre} type="button" className={boton + ' hover:bg-slate-50'}
                        onClick={() => setEditor(s)}>+ {s.nombre}</button>)}
                    <button type="button" className={principal} onClick={() => setEditor({ nombre: '', tipo: 'variable' })}>Agregar servicio</button>
                </div>}
                {!datos.servicios.length && <p className="text-slate-600">Aún no hay servicios registrados para este mes.</p>}
                <ul className="divide-y divide-slate-200">
                    {datos.servicios.map(s => <li key={s.version} className="flex flex-wrap items-center gap-3 py-2">
                        <div className="min-w-0 flex-1 basis-36">
                            <p className="break-words font-semibold">{s.nombre}</p>
                            <p className="text-xs text-slate-600">{tipos[s.tipo]}{s.tipo !== 'variable' && ' desde ' + mesTexto(s.desde)}
                                {s.enCaja && ' · Incluido en caja'}</p>
                        </div>
                        <span className="font-semibold tabular-nums">{s.tipo === 'pausado' ? '—' : s.importe === null ? 'Pendiente' : bs(s.importe)}</span>
                        {datos.editable && <button type="button" className={boton}
                            aria-label={(s.tipo === 'variable' && s.importe === null ? 'Registrar importe de ' : 'Editar ') + s.nombre}
                            onClick={() => setEditor(s)}>{s.tipo === 'variable' && s.importe === null ? 'Registrar importe' : 'Editar'}</button>}
                    </li>)}
                </ul>
            </>}
        </>}
    </section>;
}
