'use client';

import { useEffect, useRef, useState } from 'react';
import { consultarSuscripcionPlataforma, registrarSuscripcionPlataforma, resumenSuscripcionesPlataforma } from '@/server/actions/suscripciones.actions';
import { boton, campo, ejecutar, enlace, fecha, tarjeta } from '../_lib/plataforma';
import { aviso, cambios, dia, esVigenciaDePrueba, estados, siguiente } from '../_lib/suscripciones';
import { avisoAltaTrasPrueba, CondicionesPrueba, DetallePrueba } from '../_lib/prueba';

const titulos = { conceder_prueba: 'Conceder prueba gratuita', convertir_prueba: 'Convertir a plan' };
const ruta = id => '?vista=prueba&id=' + id;

function ConsultaPrueba({ csrf, bloquear, actividad, tenantId, children }) {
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
            if (res.status === 401 || res.status === 403 && res.motivo !== 'permiso_suscripciones') return bloquear(true);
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
        {!resultado ? <p role="status">Cargando suscripciones…</p> : resultado.ok ? children(resultado.data, actualizar) : <div>
            <p role="alert">{resultado.error || 'No se pudo consultar la vigencia.'}</p>
            <button className={enlace} onClick={() => actualizar()}>Reintentar consulta de suscripciones</button>
        </div>}
    </>;
}

export function ResumenPruebas({ totalTecnico, ...sesion }) {
    return <section className={tarjeta + ' space-y-4'} aria-labelledby="resumen-comercial">
        <h2 id="resumen-comercial" className="text-xl font-bold">Vigencia comercial</h2>
        <ConsultaPrueba {...sesion}>{({ hoy, total, totales, proximos, listado }) => {
            const fechas = listado.filter(n => n.proximoVencimiento).length;
            const enPrueba = listado.filter(n => n.estado === 'prueba');
            const porId = new Map(listado.map(n => [n.tenantId, n]));
            const link = negocio => negocio.estado === 'prueba' ? ruta(negocio.tenantId) : '?vista=suscripciones&id=' + negocio.tenantId;
            return <>
                <p className="text-sm">Al {dia(hoy)} en La Paz · {total} negocios.</p>
                {total !== totalTecnico && <p role="alert">El directorio cambió entre consultas. <a className={enlace} href="?vista=resumen">Recargar resumen</a></p>}
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                    {Object.entries({ vigente: 'Activos comerciales', prueba: 'En prueba', gracia: 'En gracia', vencida: 'Vencidos',
                        cancelada: 'Cancelados', programada: 'Programados', sin_registro: 'Sin registro' }).filter(([estado]) => Object.hasOwn(totales, estado)).map(([estado, nombre]) =>
                        <div key={estado} className="rounded-lg bg-slate-50 p-3">
                            <dt className="text-sm">{nombre}</dt><dd className="text-2xl font-bold tabular-nums">{totales[estado]}</dd>
                        </div>)}
                </dl>
                <h3 className="font-bold">Negocios en prueba</h3>
                {enPrueba.length ? <ul aria-label="Negocios en prueba" className="divide-y divide-slate-200">
                    {enPrueba.map(n => <li key={n.tenantId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                        <a className={enlace} href={ruta(n.tenantId)}>{n.slug}</a>
                        <span>Finaliza el {dia(n.proximoVencimiento)} a las 00:00 de La Paz</span>
                    </li>)}
                </ul> : <p>Sin negocios en prueba.</p>}
                <h3 className="font-bold">Próximos vencimientos ({fechas})</h3>
                {!fechas ? <p>Sin vencimientos próximos.</p> : <>
                    <p className="text-sm">Se muestran {proximos.length} de {fechas}, incluidos los periodos futuros.</p>
                    <ol className="grid gap-x-5 sm:grid-cols-2">{proximos.map(({ tenantId, venceEl }) =>
                        <li key={tenantId}><a className={enlace} href={link(porId.get(tenantId))}>{dia(venceEl)} · {porId.get(tenantId).slug}</a></li>)}</ol>
                </>}
                <details>
                    <summary className="cursor-pointer py-3 font-semibold text-teal-800">Listado comercial completo ({total})</summary>
                    <ul aria-label="Listado comercial" className="divide-y divide-slate-200">
                        {listado.map(n => <li key={n.tenantId} className="grid items-center gap-2 py-3 text-sm sm:grid-cols-3">
                            <a className={enlace} href={link(n)}>{n.slug}</a>
                            <div><strong>{estados[n.estado]}</strong><p>Estado técnico · {n.estadoTecnico}</p></div>
                            <div>{n.proximoVencimiento && <p>Vence el {dia(n.proximoVencimiento)}</p>}
                                {n.programado && <p>{cambios[n.programado.tipo]} el {dia(n.programado.efectivaDesde)}</p>}</div>
                        </li>)}
                    </ul>
                </details>
            </>;
        }}</ConsultaPrueba>
    </section>;
}

export function VistaPrueba({ negocio, ...sesion }) {
    return <div className="space-y-4">
        <a className={enlace} href={'?vista=ficha&id=' + negocio.tenantId}>Volver a la ficha</a>
        <h2 className="text-2xl font-bold">{negocio.nombre} · {negocio.slug}</h2>
        <ConsultaPrueba {...sesion} tenantId={negocio.tenantId}>{(ficha, actualizar) => <>
            <Prueba {...sesion} ficha={ficha} negocio={negocio} actualizar={actualizar} />
            {ficha.estado !== 'prueba' && <a className={enlace} href={'?vista=suscripciones&id=' + negocio.tenantId}>Suscripciones y vencimientos</a>}
            {ficha.prueba?.conversion && <p>Historial de la suscripción · #1 · Alta desde el {dia(ficha.prueba.conversion.efectivaDesde)}</p>}
        </>}</ConsultaPrueba>
    </div>;
}

export default function Prueba({ ficha, negocio, csrf, bloquear, actividad, actualizar }) {
    const [previa, revisar] = useState(null);
    const [ocupada, ocupar] = useState(false);
    const [incierta, marcarIncierta] = useState(false);
    const [error, informar] = useState('');
    const [recuperada, recuperar] = useState(false);
    const confirmacion = useRef(null);
    const enviando = useRef(false);
    const clave = 'admicash:prueba:' + ficha.tenantId;

    // La sesión del navegador conserva solo la decisión comercial pendiente.
    // El CSRF siempre proviene de la sesión de plataforma actual.
    useEffect(() => {
        try {
            const guardada = JSON.parse(sessionStorage.getItem(clave));
            if (!guardada || guardada.tenantId !== ficha.tenantId || !Object.hasOwn(titulos, guardada.tipo)) return;
            const registrada = guardada.operacionId === ficha.prueba?.pruebaId ||
                guardada.operacionId === ficha.prueba?.conversion?.operacionId;
            if (registrada) {
                sessionStorage.removeItem(clave);
                recuperar(true);
            } else if (ficha.puedeGestionar) {
                revisar(guardada);
                marcarIncierta(true);
            }
        } catch { /* La lectura de ficha permite recuperar una decisión confirmada igualmente. */ }
    }, [clave, ficha]);
    useEffect(() => { if (previa) confirmacion.current?.focus(); }, [previa]);

    function preparar(tipo, extras) {
        revisar({ tipo, tenantId: ficha.tenantId, revisionEsperada: 0, operacionId: crypto.randomUUID(), ...extras });
    }

    async function confirmar() {
        if (enviando.current) return;
        enviando.current = true;
        ocupar(true);
        informar('');
        try { sessionStorage.setItem(clave, JSON.stringify(previa)); } catch { /* Reintento disponible en memoria. */ }
        const res = await ejecutar(registrarSuscripcionPlataforma, { ...previa, csrf });
        enviando.current = false;
        ocupar(false);
        if (res.status === 401 || res.status === 403 && res.motivo !== 'permiso_suscripciones') return bloquear(true);
        if (res.ok || res.status === 409 || res.motivo === 'permiso_suscripciones') {
            try { sessionStorage.removeItem(clave); } catch { /* El historial conserva la decisión. */ }
            if (res.ok) {
                actividad.current = Date.now();
                return actualizar({ texto: res.data.tipo === 'conceder_prueba' ?
                    'Prueba concedida hasta el ' + dia(res.data.fin) + ' a las 00:00 de La Paz.' :
                    'Prueba convertida a plan desde el ' + dia(res.data.efectivaDesde) + '.' });
            }
            return actualizar({ error: true, texto: res.error + ' Revisa la ficha actualizada antes de confirmar.' });
        }
        const sinConfirmacion = !res.status || res.status >= 500;
        marcarIncierta(sinConfirmacion);
        if (!sinConfirmacion) {
            try { sessionStorage.removeItem(clave); } catch { /* El servidor valida la operación. */ }
        }
        informar(res.error || 'No se recibió confirmación. Reintenta la misma operación.');
    }

    if (!Object.hasOwn(ficha, 'elegiblePrueba')) return <p role="alert">Pruebas gratuitas no disponibles en este control.</p>;
    const esPruebaActual = esVigenciaDePrueba(ficha);
    return <section className={tarjeta + ' space-y-3'} aria-labelledby="prueba-gratuita">
        <h3 id="prueba-gratuita" className="text-lg font-bold">Periodos de prueba gratuitos</h3>
        {recuperada && <p role="status">Decisión recuperada del historial del negocio.</p>}
        {ficha.prueba ? <>
            {!esPruebaActual && <>
                <h4 className="font-bold">Vigencia comercial · {estados[ficha.estado]}</h4>
                <p>{aviso(ficha)} {siguiente(ficha)}.</p>
                <h4 className="font-bold">Historial de la prueba gratuita</h4>
            </>}
            <DetallePrueba prueba={ficha.prueba} />
            <p>Concedida el {fecha(ficha.prueba.concedidaEn)} (La Paz).</p>
            {ficha.prueba.conversion && <p>Conversión registrada el {fecha(ficha.prueba.conversion.registradaEn)} (La Paz).
                Revisión de asignación {ficha.prueba.conversion.revisionPlan} · Alta desde el {dia(ficha.prueba.conversion.efectivaDesde)}
                {' · '}Vencimiento original {dia(ficha.prueba.conversion.venceEl)}.</p>}
        </> : <p>Sin prueba concedida.</p>}
        {(ficha.elegiblePrueba || ficha.estado === 'prueba') && <CondicionesPrueba />}
        {esPruebaActual && ficha.estado === 'vencida' && <p>La prueba terminó sin gracia. {avisoAltaTrasPrueba(ficha.puedeGestionar)}</p>}
        {!ficha.puedeGestionar ? <p>Consulta de solo lectura.</p> : <>
            {ficha.elegiblePrueba && <form onSubmit={evento => {
                evento.preventDefault();
                preparar('conceder_prueba', { duracionDias: Number(new FormData(evento.currentTarget).get('duracion')) });
            }}>
                <fieldset disabled={!!previa} className="grid items-end gap-3 sm:grid-cols-2">
                    <label>Duración en días<input className={campo} type="number" name="duracion" required min="1" max="365" step="1" /></label>
                    <button className={boton}>Revisar concesión</button>
                </fieldset>
            </form>}
            {!ficha.elegiblePrueba && !ficha.prueba && <p>El negocio no reúne las condiciones para una prueba (activo y sin suscripción previa).</p>}
            {ficha.estado === 'prueba' && <>
                {ficha.convertible ? <>
                    <p>Asignación actual · Revisión {ficha.revisionPlan}. <a className={enlace} href={'?vista=planes&id=' + ficha.tenantId}>Consultar plan asignado</a></p>
                    <button className={boton} disabled={!!previa} onClick={() => preparar('convertir_prueba', {
                        pruebaId: ficha.prueba.pruebaId, revisionPlan: ficha.revisionPlan
                    })}>Revisar conversión</button>
                </> : <p>Para convertir, el negocio debe estar activo y tener un <a className={enlace} href={'?vista=planes&id=' + ficha.tenantId}>plan asignado</a>.</p>}
            </>}
        </>}
        {previa && ficha.puedeGestionar && <div className="space-y-3 rounded-lg bg-slate-50 p-4">
            <h4 ref={confirmacion} tabIndex={-1} className="font-bold">{titulos[previa.tipo]} · {negocio.slug}</h4>
            {previa.tipo === 'conceder_prueba' ? <p>Se concederán {previa.duracionDias} días civiles desde la fecha de confirmación del servidor. Solo se permite una prueba por negocio.</p> :
                <p>Se iniciará un mes de servicio desde la confirmación del servidor con la asignación revisión {previa.revisionPlan}. Los días gratuitos restantes se extinguen y el historial se conserva.</p>}
            {incierta && <p role="status">Hay una decisión sin confirmar. Reintenta con el mismo identificador.</p>}
            {error && <p role="alert" className="text-red-800">{error}</p>}
            <div className="flex flex-wrap gap-3">
                <button className={boton} disabled={ocupada} onClick={confirmar}>{ocupada ? 'Registrando…' : incierta ? 'Reintentar la misma decisión' : previa.tipo === 'conceder_prueba' ? 'Conceder prueba' : 'Confirmar conversión'}</button>
                {!incierta && <button className={enlace} disabled={ocupada} onClick={() => { revisar(null); informar(''); }}>Volver a editar</button>}
            </div>
        </div>}
        {!previa && <button className={enlace} onClick={() => actualizar({})}>Actualizar prueba gratuita</button>}
    </section>;
}
