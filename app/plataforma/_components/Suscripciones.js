'use client';

import { useEffect, useRef, useState } from 'react';
import {
    consultarSuscripcionPlataforma, registrarSuscripcionPlataforma, resumenSuscripcionesPlataforma
} from '@/server/actions/suscripciones.actions';
import { boton, campo, ejecutar, enlace, fecha, tarjeta } from '../_lib/plataforma';
import { aviso, cambios, dia, esVigenciaDePrueba, estados, siguiente } from '../_lib/suscripciones';
import { avisoAltaTrasPrueba, DetallePrueba } from '../_lib/prueba';

const ruta = id => '?vista=suscripciones&id=' + id;
const requiereIngreso = res => res.status === 401 || res.status === 403 && res.motivo !== 'permiso_suscripciones';

function ConsultaComercial({ csrf, bloquear, actividad, tenantId, children }) {
    const [consulta, cambiar] = useState({});
    const [resultado, mostrar] = useState(null);
    const mensaje = useRef(null);
    useEffect(() => {
        mensaje.current?.focus();
        let vigente = true;
        const envio = setTimeout(async () => {
            const res = tenantId ? await ejecutar(consultarSuscripcionPlataforma, { csrf, tenantId }) :
                await ejecutar(resumenSuscripcionesPlataforma, { csrf });
            if (!vigente) return;
            if (requiereIngreso(res)) return bloquear(true);
            if (res.ok) actividad.current = Date.now();
            mostrar(res);
        }, 0);
        return () => { vigente = false; clearTimeout(envio); };
    }, [csrf, bloquear, actividad, tenantId, consulta]);

    function actualizar(nueva = consulta) {
        mostrar(null);
        cambiar({ ...nueva });
    }

    return <>
        {consulta.texto && <p ref={mensaje} tabIndex={-1} role={consulta.error ? 'alert' : 'status'}
            className={consulta.error ? 'text-red-800' : 'text-teal-800'}>{consulta.texto}</p>}
        {!resultado ? <p role="status">Cargando suscripciones…</p> : resultado.ok ?
            children(resultado.data, actualizar) : <div>
                <p role="alert">{resultado.error || 'No se pudo consultar la vigencia.'}</p>
                <button className={enlace} onClick={() => actualizar()}>Reintentar consulta de suscripciones</button>
            </div>}
    </>;
}

export function ResumenComercial({ totalTecnico, ...sesion }) {
    return <section className={tarjeta + ' space-y-4'} aria-labelledby="resumen-comercial">
        <h2 id="resumen-comercial" className="text-xl font-bold">Vigencia comercial</h2>
        <ConsultaComercial {...sesion}>{({ hoy, total, totales, proximos, listado }) => {
            const fechas = listado.filter(n => n.proximoVencimiento).length;
            const porId = new Map(listado.map(n => [n.tenantId, n]));
            return <>
                <p className="text-sm">Al {dia(hoy)} en La Paz · {total} negocios. La gracia se cuenta por separado.</p>
                {total !== totalTecnico && <p role="alert">El directorio cambió entre consultas. <a className={enlace} href="?vista=resumen">Recargar resumen</a></p>}
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    {Object.entries({ vigente: 'Activos comerciales', gracia: 'En gracia', vencida: 'Vencidos',
                        cancelada: 'Cancelados', programada: 'Programados', sin_registro: 'Sin registro' }).map(([estado, nombre]) =>
                        <div key={estado} className="rounded-lg bg-slate-50 p-3">
                            <dt className="text-sm">{nombre}</dt>
                            <dd className="text-2xl font-bold tabular-nums">{totales[estado]}</dd>
                        </div>)}
                </dl>
                <h3 className="font-bold">Próximos vencimientos ({fechas})</h3>
                {!fechas ? <p>Sin vencimientos próximos.</p> : <>
                    <p className="text-sm">Se muestran {proximos.length} de {fechas}, incluidos los periodos futuros.</p>
                    <ol className="grid gap-x-5 sm:grid-cols-2">{proximos.map(({ tenantId, venceEl }) =>
                        <li key={tenantId}><a className={enlace} href={ruta(tenantId)}>{dia(venceEl)} · {porId.get(tenantId).slug}</a></li>)}</ol>
                </>}
                <details>
                    <summary className="cursor-pointer py-3 font-semibold text-teal-800">Listado comercial completo ({total})</summary>
                    <ul aria-label="Listado comercial" className="divide-y divide-slate-200">
                        {listado.map(n => <li key={n.tenantId} className="grid items-center gap-2 py-3 text-sm sm:grid-cols-3">
                            <a className={enlace} href={ruta(n.tenantId)}>{n.slug}</a>
                            <div><strong>{estados[n.estado]}</strong><p>Estado técnico · {n.estadoTecnico}</p></div>
                            <div>{n.proximoVencimiento && <p>Vence el {dia(n.proximoVencimiento)}</p>}
                                {n.programado && <p>{cambios[n.programado.tipo]} el {dia(n.programado.efectivaDesde)}</p>}</div>
                        </li>)}
                    </ul>
                </details>
            </>;
        }}</ConsultaComercial>
    </section>;
}

const efectos = {
    alta: 'Inicia un mes de servicio.',
    renovar: 'Añade un mes desde el vencimiento anterior, incluso en gracia.',
    cancelar: 'Impide nuevas aperturas y la comparación desde esa fecha. Conserva los turnos en curso.',
    reactivar: 'Inicia un nuevo mes después de una cancelación o del fin de la gracia.'
};

function Gestion({ ficha, negocio, csrf, bloquear, actividad, actualizar }) {
    const [previa, revisar] = useState(null);
    const [ocupada, ocupar] = useState(false);
    const [incierta, reintentar] = useState(false);
    const [error, informar] = useState('');
    const confirmacion = useRef(null);
    const enviando = useRef(false);
    const ultima = ficha.historial[0];
    const desde = ultima?.efectivaDesde > ficha.hoy ? ultima.efectivaDesde : ficha.hoy;
    useEffect(() => { if (previa) confirmacion.current?.focus(); }, [previa]);

    async function confirmar() {
        if (enviando.current) return;
        enviando.current = true;
        ocupar(true);
        informar('');
        const res = await ejecutar(registrarSuscripcionPlataforma, { csrf, ...previa });
        enviando.current = false;
        ocupar(false);
        if (requiereIngreso(res)) return bloquear(true);
        if (res.ok) {
            actividad.current = Date.now();
            return actualizar({ texto: cambios[res.data.tipo] + ' registrada para el ' + dia(res.data.efectivaDesde) + '.' });
        }
        if (res.status === 409 || res.motivo === 'permiso_suscripciones') {
            return actualizar({ error: true, texto: res.error + ' Revisa la ficha actualizada antes de confirmar.' });
        }
        reintentar(!res.status || res.status >= 500);
        informar(res.error || 'No se recibió confirmación. Reintenta la misma operación.');
    }

    return <section className={tarjeta + ' space-y-3'}>
        <h3 className="text-lg font-bold">Registrar cambio</h3>
        <p className="text-sm">Las fechas se aplican a las 00:00 de La Paz. Una renovación no confirma ningún pago.</p>
        <form method="post" onSubmit={event => {
            event.preventDefault();
            const datos = new FormData(event.currentTarget);
            revisar({ tenantId: ficha.tenantId, revisionEsperada: ficha.revision, operacionId: crypto.randomUUID(),
                tipo: datos.get('tipo'), efectivaDesde: datos.get('fecha') });
        }}>
            <fieldset disabled={!!previa} className="grid items-end gap-3 sm:grid-cols-3">
                <label>Operación<select className={campo} name="tipo" required defaultValue="">
                    <option value="" disabled>Selecciona un cambio</option>
                    {Object.entries(cambios).filter(([tipo]) => ultima ? tipo !== 'alta' : tipo === 'alta')
                        .map(([tipo, titulo]) => <option key={tipo} value={tipo}>{titulo}</option>)}
                </select></label>
                <label>Fecha efectiva<input className={campo} type="date" required name="fecha" min={desde} max="9998-12-31" defaultValue={desde} /></label>
                <button className={boton}>Revisar cambio</button>
            </fieldset>
        </form>
        {previa && <div className="space-y-2 rounded-lg bg-slate-50 p-4">
            <h4 ref={confirmacion} tabIndex={-1} className="font-bold">{cambios[previa.tipo]} · {negocio.slug} · {dia(previa.efectivaDesde)}</h4>
            <p>{efectos[previa.tipo]} El estado técnico se conserva.</p>
            {error && <p role="alert" className="text-red-800">{error}</p>}
            <div className="flex flex-wrap gap-3">
                <button className={boton} disabled={ocupada} onClick={confirmar}>
                    {ocupada ? 'Registrando…' : incierta ? 'Reintentar el mismo cambio' : 'Confirmar cambio'}
                </button>
                {!incierta && <button className={enlace} disabled={ocupada} onClick={() => { revisar(null); informar(''); }}>Volver a editar</button>}
            </div>
        </div>}
    </section>;
}

export default function Suscripciones({ negocio, ...sesion }) {
    return <div className="space-y-4">
        <div className="flex flex-wrap gap-x-5">
            <a className={enlace} href={'?vista=ficha&id=' + negocio.tenantId}>Volver a la ficha</a>
            <a className={enlace} href={'?vista=cobros-negocio&id=' + negocio.tenantId}>Ir a cobros manuales</a>
        </div>
        <h2 className="text-2xl font-bold">{negocio.nombre} · {negocio.slug}</h2>
        <ConsultaComercial {...sesion} tenantId={negocio.tenantId}>{(ficha, actualizar) => <>
            <section className={tarjeta + ' space-y-2'}>
                <h3 className="text-lg font-bold">Vigencia comercial · {estados[ficha.estado]}</h3>
                <p>Estado técnico · {ficha.estadoTecnico}</p>
                <p>Motivo · {aviso(ficha)}</p>
                {esVigenciaDePrueba(ficha) ? <>
                    {ficha.prueba && <DetallePrueba prueba={ficha.prueba} resumido />}
                    {ficha.estado === 'prueba' ?
                        <a className={enlace} href={'?vista=prueba&id=' + ficha.tenantId}>Periodos de prueba gratuitos</a> :
                        <p>{avisoAltaTrasPrueba(ficha.puedeGestionar)}</p>}
                </> : <>
                    {ficha.venceEl && ficha.venceEl !== ficha.proximaFecha && <p>Vencimiento del periodo · {dia(ficha.venceEl)}</p>}
                    <p className="font-semibold text-teal-800">Próxima fecha · {siguiente(ficha)}</p>
                </>}
                {ficha.programado && <p>Cambio programado · {cambios[ficha.programado.tipo]} el {dia(ficha.programado.efectivaDesde)}</p>}
                <p className="text-sm">Consulta del {dia(ficha.hoy)} en La Paz · Revisión {ficha.revision}</p>
            </section>
            {ficha.puedeGestionar && ficha.estado !== 'prueba' && <Gestion {...sesion} ficha={ficha} negocio={negocio} actualizar={actualizar} />}
            <section className={tarjeta + ' space-y-3'}>
                <h3 className="text-lg font-bold">Historial de la suscripción</h3>
                {!ficha.historial.length ? <p>Sin cambios registrados.</p> : <>
                    <p className="text-sm">Últimas {ficha.historial.length} decisiones · Horas de La Paz</p>
                    <ol className="divide-y divide-slate-200">{ficha.historial.map((e, i) =>
                        <li key={e.revision} className="space-y-1 py-3">
                            <strong>#{e.revision} · {cambios[e.tipo]} desde el {dia(e.efectivaDesde)}</strong>
                            {e.venceEl && <p>Vencimiento del periodo · {dia(e.venceEl)}</p>}
                            <p className="text-sm">Registrada el {fecha(e.registradaEn)} · {e.revision === ficha.revisionEfectiva ?
                                'Efectiva' : e.efectivaDesde <= ficha.hoy ? 'Anterior' :
                                    ficha.historial[i - 1]?.efectivaDesde === e.efectivaDesde ?
                                        'Sustituida para esa fecha' : 'Programada'}</p>
                        </li>)}</ol>
                </>}
            </section>
        </>}</ConsultaComercial>
    </div>;
}
