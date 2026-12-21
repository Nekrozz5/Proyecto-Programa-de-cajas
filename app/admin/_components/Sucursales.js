'use client';

import { useRef, useState } from 'react';
import { useAdmin } from '../_context/AdminContext';
import {
    crearSedeAction, cambiarAccesoSedeAction, desactivarSedeAction, resumenSedesAction
} from '@/server/actions/sucursales.actions';

const bloque = 'min-w-0 space-y-3 rounded-xl border border-slate-200 bg-white p-4';
const campo = 'block w-full min-w-0 rounded-lg border border-slate-400 p-2';
const boton = 'min-h-11 rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white disabled:opacity-60';
const importe = valor => Number(valor).toFixed(2);

function Saldos({ resumen }) {
    const filas = resumen.porSede.map(fila => ({
        ...fila, titulo: resumen.alcance.find(s => s.id === fila.sedeId).codigo
    }));
    if (filas.length > 1) filas.push({ ...resumen.total, sedeId: null, titulo: 'Consolidado' });
    return <div className="grid gap-3 sm:grid-cols-2" aria-live="polite">
        {filas.map(fila => <article className="rounded-lg bg-slate-100 p-3" key={fila.sedeId ?? 'total'}>
            <h3 className="font-bold">{fila.titulo}</h3>
            <p>{fila.tickets} tickets · {fila.anulados} anulados</p>
            <p>Ventas netas Bs {importe(fila.ventas)} · CMV Bs {importe(fila.cmv)}</p>
            <p>Flujo efectivo Bs {importe(fila.efectivo)} · QR Bs {importe(fila.qr)}</p>
            <h4 className="mt-2 font-semibold">Existencias actuales</h4>
            <ul>{resumen.existenciasActuales.filter(i => i.sedeId === fila.sedeId).map(i =>
                <li key={i.insumoId}>Insumo #{i.insumoId} · {i.unidades} unidades · Bs {importe(i.valor)}</li>)}</ul>
        </article>)}
    </div>;
}

export default function Sucursales() {
    const { datos, cargarTodo, setMensaje, setAdminAutenticado } = useAdmin();
    const { usuario, estaciones, sedes, usuarios, gestiona, consolidar, operativa } = datos;
    const activa = sedes.find(s => s.id === usuario.sedeId);
    const [seleccion, seleccionar] = useState(activa.id);
    const destino = sedes.find(s => s.id === seleccion);
    const [resumen, mostrar] = useState(null);
    const [error, avisar] = useState('');
    const [ocupado, bloquear] = useState(false);
    const enviando = useRef(false);
    const permitidas = sedes.filter(s => s.consolidar);

    async function ejecutar(accion, mensaje) {
        if (enviando.current) return;
        enviando.current = true;
        bloquear(true);
        mostrar(null);
        avisar('');
        try {
            const res = await accion();
            if (!res.ok) {
                if (res.status === 401) setAdminAutenticado(null);
                throw new Error(res.status === 409
                    ? 'Revisa el código, el nombre de estación y los turnos o recursos pendientes.'
                    : res.error);
            }
            if (!mensaje) mostrar(res.data);
            else {
                setMensaje(mensaje);
                await cargarTodo();
            }
        } catch (err) {
            avisar(err.message || 'Comprueba el resultado al recuperar la conexión.');
        } finally {
            enviando.current = false;
            bloquear(false);
        }
    }

    function consultar(evento) {
        evento.preventDefault();
        const f = new FormData(evento.currentTarget);
        const ids = f.getAll('sedes');
        void ejecutar(() => resumenSedesAction({
            desde: f.get('desde') || null, hasta: f.get('hasta') || null,
            ...(ids.length ? { sedes: ids } : {})
        }));
    }

    return <div className="space-y-4 break-words text-sm">
        <section className={bloque}>
            <h2 className="text-lg font-semibold">Sede activa · {activa.nombre} ({activa.codigo})</h2>
            <p>{usuario.nombre} · Para operar en otra sede, cierra tu turno e inicia sesión allí.</p>
            <ul>{estaciones.map(e => <li key={e.id}>{e.nombre} · {e.turno_abierto_id
                ? `Turno #${e.turno_abierto_id} · ${e.operador_abierto}` : 'Sin turno abierto'}</li>)}</ul>
            <button className="min-h-11 underline" disabled={ocupado} onClick={() => cargarTodo()}>Actualizar sede</button>
        </section>
        {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-red-900">{error}</p>}
        {operativa && <section className={bloque}>
            <h2 className="font-bold">Saldos por sede</h2>
            <form onSubmit={consultar} onChange={() => mostrar(null)}>
                <fieldset className="min-w-0 space-y-3" disabled={ocupado}>
                    <legend>Movimientos en horario de Bolivia. Sin fechas se incluye todo el historial.</legend>
                    <div className="grid gap-2 sm:grid-cols-2">
                        <label>Desde<input className={campo} type="date" name="desde" /></label>
                        <label>Hasta<input className={campo} type="date" name="hasta" /></label>
                    </div>
                    {consolidar && <fieldset>
                        <legend>Selecciona las sedes que quieras consolidar. Sin selección se consulta la activa.</legend>
                        {permitidas.map(s => <label key={s.id} className="flex min-h-11 items-center gap-2">
                            <input type="checkbox" name="sedes" value={s.id} />{s.nombre} ({s.codigo})
                        </label>)}
                    </fieldset>}
                    <button className={boton}>Consultar saldos</button>
                </fieldset>
            </form>
            {resumen && <Saldos resumen={resumen} />}
        </section>}
        {gestiona && <>
            <fieldset disabled={ocupado} className={bloque}>
                <legend className="font-bold">Responsables y accesos</legend>
                <label className="block">Sede que vas a administrar
                    <select className={campo} value={seleccion} onChange={e => seleccionar(e.target.value)}>
                        {sedes.map(s => <option key={s.id} value={s.id}>{s.nombre} ({s.codigo})</option>)}
                    </select>
                </label>
                <p>La selección mantiene la sede activa del turno. Retirar acceso invalida la sesión sin trasladar el turno.</p>
                {usuarios.map(u => {
                    const asignado = u.sedes.includes(seleccion);
                    return <div key={u.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
                        <span>{u.nombre} · {u.rol === 'admin' ? 'Administrador' : 'Cajero'}</span>
                        <button className={boton} aria-label={`${asignado ? 'Retirar' : 'Asignar'} acceso de ${u.nombre} en ${destino.nombre}`}
                            onClick={() => ejecutar(() => cambiarAccesoSedeAction({
                                sedeId: seleccion, usuarioId: u.id, activo: !asignado
                            }), 'Acceso actualizado.')}>{asignado ? 'Retirar acceso' : 'Asignar acceso'}</button>
                    </div>;
                })}
                <p>La consolidación requiere tu permiso en cada sede. Cambiarlo en la sede activa exige volver a iniciar sesión.</p>
                <button className={boton} onClick={() => ejecutar(() => cambiarAccesoSedeAction({
                    sedeId: seleccion, usuarioId: usuario.id, activo: true, consolidar: !destino.consolidar
                }), 'Permiso actualizado.')}>{destino.consolidar ? 'Retirar' : 'Permitir'} mi consolidación en {destino.nombre}</button>
                {!destino.principal && <details key={seleccion}>
                    <summary className="cursor-pointer py-3 text-red-800">Dar de baja {destino.nombre}</summary>
                    <button className={boton} onClick={() => ejecutar(() => desactivarSedeAction({ sedeId: seleccion }),
                        'Sede desactivada.')}>Confirmar baja de {destino.nombre}</button>
                </details>}
            </fieldset>
            <form className={bloque} onSubmit={e => {
                e.preventDefault();
                const datos = Object.fromEntries(new FormData(e.currentTarget));
                void ejecutar(() => crearSedeAction(datos), 'Sede y estación creadas.');
            }}>
                <fieldset className="min-w-0 space-y-3" disabled={ocupado}>
                    <legend className="font-bold">Nueva sucursal</legend>
                    <label className="block">Código (mayúsculas, números, guion o guion bajo)
                        <input className={campo} required name="codigo" pattern="[A-Z0-9_\-]{1,32}" maxLength={32} /></label>
                    <label className="block">Nombre de la sede<input className={campo} required name="nombre" minLength={2} maxLength={120} /></label>
                    <label className="block">Estación inicial<input className={campo} required name="estacion" minLength={2} maxLength={120} /></label>
                    <button className={boton}>Crear sede</button>
                </fieldset>
            </form>
        </>}
    </div>;
}
