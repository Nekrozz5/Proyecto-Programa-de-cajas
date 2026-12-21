'use client';

import { useEffect, useRef, useState } from 'react';
import { asignarPlanPlataforma, consultarPlanesPlataforma, crearVersionPlanPlataforma } from '@/server/actions/planes.actions';
import { boton, campo, ejecutar, enlace, fecha, tarjeta } from '../_lib/plataforma';

const niveles = { ninguna: 'Sin comparación', general: 'Consulta general', completa: 'Consulta con filtros de caja y canal' };
const referencias = { basico: 'Básico', estandar: 'Estándar', premium: 'Premium', desconocida: 'Desconocida' };
const clave = plan => `${plan.codigo}:${plan.version}`;
const titulo = plan => plan ? `${plan.nombre} · versión ${plan.version}` : 'Sin asignación';
const acceso = ({ consultar, filtrar }) => niveles[filtrar ? 'completa' : consultar ? 'general' : 'ninguna'];
const ingresoRequerido = res => res.status === 401 || res.status === 403 && res.motivo !== 'permiso_planes';

function Fecha({ valor }) {
    return <time dateTime={valor}>{fecha(valor)} (La Paz)</time>;
}

function Version({ plan, guardar }) {
    const encabezado = useRef(null);
    useEffect(() => { encabezado.current?.focus(); }, []);

    return (
        <form method="post" className="space-y-4" onSubmit={event => {
            event.preventDefault();
            const datos = new FormData(event.currentTarget);
            const precio = datos.get('precio');
            guardar(crearVersionPlanPlataforma, {
                codigo: plan.codigo, versionEsperada: plan.version, comparacion: datos.get('comparacion'),
                efectivaDesde: new Date(datos.get('vigencia') + 'Z').toISOString(),
                precioMenor: precio === '' ? null : Number(precio), moneda: datos.get('moneda') || null
            });
        }}>
            <h3 ref={encabezado} tabIndex={-1} className="text-lg font-bold">Nueva versión de {plan.nombre}</h3>
            <p className="text-sm">Se creará la versión {plan.version + 1}. Las asignaciones anteriores conservan sus condiciones.</p>
            <div className="grid gap-3 sm:grid-cols-2">
                <label>Comparación de ventas<select name="comparacion" className={campo} defaultValue={plan.comparacion}>
                    {Object.entries(niveles).map(([valor, texto]) => <option key={valor} value={valor}>{texto}</option>)}
                </select></label>
                <label>Disponible desde (UTC)<input name="vigencia" className={campo} type="datetime-local" required
                    min="0001-01-01T00:00" max="9999-12-31T23:59" defaultValue={new Date().toISOString().slice(0, 16)} /></label>
                <label>Precio preliminar en unidades menores<input name="precio" className={campo} type="number" min="0"
                    max={Number.MAX_SAFE_INTEGER} step="1" defaultValue={plan.precioMenor ?? ''} aria-describedby="precio-plan" /></label>
                <label>Moneda<input name="moneda" className={campo} maxLength={3} pattern="[A-Z]{3}"
                    defaultValue={plan.moneda ?? ''} aria-describedby="precio-plan" /></label>
            </div>
            <p id="precio-plan" className="text-sm">Completa ambos campos de precio o déjalos vacíos. Uso interno.</p>
            <button className={boton}>Guardar nueva versión</button>
        </form>
    );
}

function GestionPlanes({ ficha, negocio, csrf, bloquear, actividad, actualizar }) {
    const [seleccion, seleccionar] = useState('');
    const [editor, editar] = useState(null);
    const [previa, preparar] = useState(null);
    const [pendiente, dejarPendiente] = useState(null);
    const [ocupada, ocupar] = useState(false);
    const [error, informarError] = useState('');
    const enviando = useRef(false);
    const confirmacion = useRef(null);
    const { catalogo, plan, asignadaEn, anteriores, permisos, simulacion } = ficha;
    const opciones = catalogo.filter(p => p.disponible && (!plan || clave(p) !== clave(plan)));

    useEffect(() => { if (previa) confirmacion.current?.focus(); }, [previa]);

    async function enviar(operacion) {
        if (enviando.current) return;
        enviando.current = true;
        ocupar(true);
        informarError('');
        const res = await ejecutar(operacion.accion, operacion.datos);
        enviando.current = false;
        ocupar(false);
        if (ingresoRequerido(res)) return bloquear(true);
        if (res.ok) {
            actividad.current = Date.now();
            const mensaje = operacion.accion === asignarPlanPlataforma
                ? `Asignación registrada el ${fecha(res.data.asignadaEn)} (La Paz).`
                : `${titulo(res.data)} guardada.`;
            return actualizar({ mensaje });
        }
        if (res.status === 409) {
            return actualizar({ error: 'Las condiciones consultadas cambiaron. Revisa la ficha actualizada y vuelve a confirmar.' });
        }
        if (res.motivo === 'permiso_planes') return actualizar({ error: res.error });
        dejarPendiente(res.status === 503 ? operacion : null);
        informarError(res.error || 'La respuesta se interrumpió. Reintenta la misma operación.');
    }

    function guardar(accion, datos) {
        return enviar({ accion, datos: { ...datos, csrf, operacionId: crypto.randomUUID() } });
    }

    return <div className="space-y-5">
        <section className={tarjeta + ' space-y-2'} aria-labelledby="plan-vigente">
            <h3 id="plan-vigente" className="text-lg font-bold">Asignación actual</h3>
            <p className="font-semibold">{titulo(plan)}</p>
            {asignadaEn ? <p className="text-sm">Asignada el <Fecha valor={asignadaEn} /> · Revisión {ficha.revision}</p> :
                <p className="text-sm">Se mantienen los permisos locales. Referencia histórica {referencias[ficha.referencia] ?? 'sin registro'}.</p>}
            <p>Acceso efectivo a Comparación de ventas · {acceso(ficha.acceso)}</p>
        </section>
        <section aria-labelledby="catalogo-planes" className="space-y-3">
            <h3 id="catalogo-planes" className="text-lg font-bold">Comparar planes</h3>
            <p className="text-sm">Condiciones preliminares. {simulacion ? 'Capacidades en simulación.' : 'En este entorno siguen vigentes los permisos operativos actuales.'}</p>
            {catalogo.length === 0 && <p role="status">Sin versiones disponibles en el catálogo.</p>}
            <div className="grid gap-3 lg:grid-cols-3">
                {Object.keys(referencias).filter(codigo => codigo !== 'desconocida').map(codigo => {
                    const versiones = catalogo.filter(p => p.codigo === codigo);
                    if (!versiones.length) return null;
                    return <div key={codigo} className={tarjeta + ' min-w-0 space-y-3'}>
                        <h4 className="text-lg font-bold">{versiones[0].nombre}</h4>
                        <ul className="divide-y divide-slate-200">
                            {versiones.map(p => <li key={p.version} className="py-2 text-sm">
                                <p className="font-semibold">Versión {p.version} · {niveles[p.comparacion]}</p>
                                <p>{p.disponible ? 'Disponible desde ' : 'Futura desde '}<Fecha valor={p.efectivaDesde} /></p>
                                <p>{p.precioMenor === null ? 'Sin precio configurado' : `${p.precioMenor} unidades menores · ${p.moneda}`}</p>
                            </li>)}
                        </ul>
                        {permisos.versionar && <button type="button" className={enlace} disabled={ocupada || !!pendiente}
                            onClick={() => { editar(versiones[0]); preparar(null); informarError(''); }}>
                            Editar condiciones de {versiones[0].nombre}
                        </button>}
                    </div>;
                })}
            </div>
        </section>
        {editor && <section className={tarjeta}>
            <fieldset disabled={ocupada || !!pendiente}>
                <Version key={clave(editor)} plan={editor} guardar={guardar} />
                <button className={enlace} onClick={() => { editar(null); informarError(''); }}>Cancelar edición</button>
            </fieldset>
        </section>}
        {permisos.asignar && <section className={tarjeta + ' space-y-4'} aria-labelledby="asignar-plan">
            <h3 id="asignar-plan" className="text-lg font-bold">Cambiar asignación</h3>
            {!opciones.length ? <p role="status">Sin otras versiones listas para asignar.</p> :
                <form method="post" className="space-y-3" onSubmit={event => {
                    event.preventDefault();
                    editar(null);
                    informarError('');
                    const destino = opciones.find(p => clave(p) === seleccion);
                    if (destino) preparar({ ...destino, revisadaEn: new Date().toISOString() });
                }}>
                    <fieldset className="space-y-3" disabled={ocupada || !!pendiente}>
                        <label>Plan y versión<select className={campo} required value={seleccion} onChange={event => {
                            seleccionar(event.target.value);
                            preparar(null);
                            informarError('');
                        }}>
                            <option value="">Seleccionar</option>
                            {opciones.map(p => <option key={clave(p)} value={clave(p)}>{titulo(p)}</option>)}
                        </select></label>
                        <button className={boton}>Revisar cambio</button>
                    </fieldset>
                </form>}
            {previa && <div className="space-y-3 rounded-lg border border-teal-300 bg-teal-50 p-4">
                <h4 ref={confirmacion} tabIndex={-1} className="font-bold">Confirmar cambio de plan</h4>
                <dl className="space-y-2 text-sm">
                    <div><dt className="font-semibold">Negocio</dt><dd>{negocio.nombre} ({negocio.slug})</dd></div>
                    <div><dt className="font-semibold">Cambio</dt><dd>{titulo(plan)} → {titulo(previa)}</dd></div>
                    <div><dt className="font-semibold">Versión disponible desde</dt><dd><Fecha valor={previa.efectivaDesde} /></dd></div>
                    <div><dt className="font-semibold">Fecha prevista de asignación</dt>
                        <dd><Fecha valor={previa.revisadaEn} /> · Se aplica al confirmar y se registra la hora del servidor.</dd></div>
                    <div><dt className="font-semibold">Consecuencia en Comparación de ventas</dt>
                        <dd>{acceso(ficha.acceso)} → {acceso(previa.acceso)}</dd></div>
                </dl>
                <p className="text-sm">Se conserva la base del negocio, sus datos históricos, el cierre de turnos, la conciliación y las correcciones de integridad.</p>
                <fieldset disabled={ocupada || !!pendiente} className="flex flex-wrap gap-x-4">
                    <button className={boton} onClick={() => guardar(asignarPlanPlataforma, {
                        tenantId: ficha.tenantId, codigo: previa.codigo, version: previa.version, revisionEsperada: ficha.revision
                    })}>Confirmar asignación</button>
                    <button className={enlace} onClick={() => { preparar(null); informarError(''); }}>Cancelar cambio</button>
                </fieldset>
            </div>}
        </section>}
        {ocupada && <p role="status">Guardando…</p>}
        {error && <div className={tarjeta}>
            <p role="alert" className="text-red-800">{error}</p>
            {pendiente && <button className={enlace} disabled={ocupada} onClick={() => enviar(pendiente)}>Reintentar guardado</button>}
        </div>}
        {anteriores.length > 0 && <section className={tarjeta} aria-labelledby="historial-plan">
            <h3 id="historial-plan" className="text-lg font-bold">Asignaciones anteriores (hasta 10)</h3>
            <ul className="mt-2 divide-y divide-slate-200">
                {anteriores.map(a => <li key={a.revision} className="py-2">
                    <strong>{titulo(a.plan)}</strong> · Revisión {a.revision} · <Fecha valor={a.asignadaEn} />
                </li>)}
            </ul>
        </section>}
    </div>;
}

export default function Planes({ negocio, csrf, bloquear, actividad }) {
    const [consulta, setConsulta] = useState({});
    const [resultado, setResultado] = useState(null);
    const aviso = useRef(null);
    const { tenantId } = negocio;

    useEffect(() => { aviso.current?.focus(); }, [consulta]);

    useEffect(() => {
        let vigente = true;
        const envio = setTimeout(async () => {
            const res = await ejecutar(consultarPlanesPlataforma, { tenantId, csrf });
            if (!vigente) return;
            if (ingresoRequerido(res)) return bloquear(true);
            if (res.ok) actividad.current = Date.now();
            setResultado(res);
        }, 0);
        return () => { vigente = false; clearTimeout(envio); };
    }, [actividad, bloquear, consulta, csrf, tenantId]);

    function actualizar(nuevoAviso = consulta) {
        setResultado(null);
        setConsulta({ ...nuevoAviso });
    }

    return <section className="space-y-4" aria-labelledby="nombre-negocio-plan">
        <a className={enlace} href={'?vista=ficha&id=' + tenantId}>Volver a la ficha</a>
        <h2 id="nombre-negocio-plan" className="text-2xl font-bold">{negocio.nombre}</h2>
        {consulta.mensaje && <p ref={aviso} tabIndex={-1} role="status" className="text-teal-800">{consulta.mensaje}</p>}
        {consulta.error && <p ref={aviso} tabIndex={-1} role="alert" className="text-red-800">{consulta.error}</p>}
        {!resultado && <p role="status">Cargando planes…</p>}
        {resultado && !resultado.ok && <div className={tarjeta}>
            <p role="alert" className="text-red-800">{resultado.error || 'No se pudieron cargar los planes.'}</p>
            <button className={enlace} onClick={() => actualizar()}>Reintentar consulta de planes</button>
        </div>}
        {resultado?.ok && <GestionPlanes ficha={resultado.data} negocio={negocio} csrf={csrf}
            bloquear={bloquear} actividad={actividad} actualizar={actualizar} />}
    </section>;
}
