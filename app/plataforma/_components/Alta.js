'use client';

import { useEffect, useRef, useState } from 'react';
import { opcionesAlta, revisarAlta, confirmarAlta, consultarAlta, reanudarAlta } from '@/server/actions/alta.actions';
import { consultarInvitacion, emitirInvitacion, reenviarInvitacion, revocarInvitacion } from '@/server/actions/invitaciones.actions';
import { boton, campo, ejecutar, enlace, fecha, tarjeta } from '../_lib/plataforma';

const planes = { basico: 'Básico', estandar: 'Estándar', premium: 'Premium' };
const pasos = {
    registrada: 'Solicitud aceptada',
    base: 'Base aislada preparada',
    secreto: 'Custodia técnica preparada',
    migrada: 'Migraciones completadas',
    configurada: 'Configuración inicial guardada',
    incorporacion: 'Pendiente de primer propietario',
    activada: 'Activación completada'
};
const motivos = {
    base: 'No se pudo preparar la base del negocio.',
    secreto: 'No se pudo completar la custodia técnica.',
    migracion: 'No se pudieron completar las migraciones.',
    configuracion: 'No se pudo guardar la configuración inicial.',
    asignacion: 'No se pudo asignar el plan.'
};

function Resumen({ datos, origen }) {
    const { nombre, slug, codigo, version, cupos, modalidad, duracionDias, inicio, vencimiento } = datos;
    return <dl className="grid gap-4 sm:grid-cols-2">
        {[
            ['Negocio', nombre],
            ['Dirección calculada', origen.replace('://panel.', '://' + slug + '.')],
            ['Plan', planes[codigo] + ' · versión ' + version],
            ['Cupos', cupos.usuarios + ' usuarios · ' + cupos.terminales + (cupos.terminales === 1 ? ' terminal' : ' terminales')],
            ['Modalidad', modalidad === 'pago' ? 'Pago mensual' : 'Prueba gratuita de ' + duracionDias + (duracionDias === 1 ? ' día' : ' días')],
            ['Inicio de vigencia', inicio ? inicio + ' · vencimiento ' + vencimiento : 'Al completar la activación del negocio (La Paz)']
        ].map(([titulo, valor]) => <div key={titulo}>
            <dt className="text-sm text-slate-600">{titulo}</dt>
            <dd className="font-semibold">{valor}</dd>
        </div>)}
    </dl>;
}

function Progreso({ datos }) {
    const { etapa, intentos, error, activo } = datos;
    const titulo = error ? 'Preparación interrumpida' :
        etapa === 'activada' ? (activo ? 'Listo para operar' : 'Negocio sin acceso operativo') :
        etapa === 'incorporacion' || !intentos ? pasos[etapa] : 'Preparación técnica';
    return <>
        <div role="status">
            <h2 className="text-xl font-bold">{titulo}</h2>
            <p className="text-sm text-slate-600">Actualización del {fecha(datos.actualizadaEn)} (La Paz) · Intentos técnicos {intentos}</p>
        </div>
        {error && <p role="alert" className="rounded-lg bg-red-50 p-3 font-medium text-red-900">
            {motivos[error] ?? 'No se pudo completar la preparación.'} Se conservó el último avance.
        </p>}
        <p>Referencia <span className="font-mono text-sm">{datos.operacionId}</span></p>
        {etapa === 'incorporacion' ? <p>Faltan el primer propietario y la configuración del negocio. La caja sigue cerrada.</p> :
            etapa !== 'activada' && <div className="rounded-lg bg-slate-50 p-3">
                <p>Último avance confirmado · <strong>{pasos[etapa]}</strong></p>
                <p className="text-sm">La preparación se ejecuta por separado. Actualiza el estado para consultar el avance.</p>
            </div>}
    </>;
}

function Formulario({ opciones, revisar, ocupado }) {
    const [prueba, setPrueba] = useState(false);
    function enviar(event) {
        event.preventDefault();
        const campos = new FormData(event.currentTarget);
        const { codigo, version } = opciones.planes[Number(campos.get('plan'))];
        revisar({
            nombre: campos.get('nombre'), slug: campos.get('slug'), codigo, version,
            modalidad: prueba ? 'prueba' : 'pago', ...(prueba && { duracionDias: Number(campos.get('dias')) })
        });
    }
    return <form method="post" onSubmit={enviar}>
        <fieldset disabled={ocupado} className="grid min-w-0 gap-4 text-sm font-medium sm:grid-cols-2">
            <label>Nombre del negocio<input className={campo} name="nombre" required maxLength={100} /></label>
            <label>Subdominio<input className={campo} name="slug" required maxLength={55} autoCapitalize="none"
                spellCheck={false} aria-describedby="ayuda-slug" />
                <span id="ayuda-slug" className="text-slate-600">Usa letras de la a a la z, números y guiones interiores. «panel» está reservado.</span>
            </label>
            <label>Plan y versión<select className={campo + ' w-full'} name="plan" required defaultValue="">
                <option value="" disabled>Elige un plan</option>
                {opciones.planes.map(({ codigo, version }, i) => <option key={codigo + version} value={i}>
                    {planes[codigo]} · versión {version}
                </option>)}
            </select></label>
            <label>Modalidad<select className={campo} onChange={e => setPrueba(e.target.value === 'prueba')}>
                <option value="pago">Pago mensual</option>
                {opciones.prueba && <option value="prueba">Prueba gratuita</option>}
            </select></label>
            {prueba && <label>Días de prueba<input className={campo} type="number" name="dias" required min={1} max={365} /></label>}
            <div className="sm:col-span-2"><button className={boton}>Revisar alta</button></div>
        </fieldset>
    </form>;
}

const estadosInvitacion = {
    sin_invitacion: 'Sin invitación emitida',
    vigente: 'Invitación vigente',
    revocada: 'Invitación revocada',
    vencida: 'Invitación vencida',
    canjeada: 'Primer propietario confirmado'
};

function Invitacion({ operacionId, csrf, bloquear, actividad }) {
    const [estado, setEstado] = useState(null);
    const [mensaje, setMensaje] = useState('');
    const [carga, setCarga] = useState(false);
    const pendiente = useRef(false);
    async function pedir(accion, campos = {}) {
        if (pendiente.current) return;
        pendiente.current = true;
        setCarga(true);
        setMensaje('');
        const res = await ejecutar(accion, { operacionId, csrf, ...campos });
        pendiente.current = false;
        setCarga(false);
        if (res.status === 401 || res.status === 403) return bloquear(true);
        if (!res.ok) {
            setEstado(null);
            setMensaje(res.error || 'Vuelve a consultar la invitación.');
            return;
        }
        actividad.current = Date.now();
        setEstado(res.data.estado);
        if (accion === emitirInvitacion || accion === reenviarInvitacion) {
            setMensaje('Entrega simulada en el buzón privado de pruebas.');
        }
    }

    return <section className="space-y-3 rounded-lg border border-slate-300 p-4">
        <h2 className="text-lg font-bold">Invitación del primer propietario</h2>
        {estado && <p role="status">{estadosInvitacion[estado]}</p>}
        {mensaje && <p role="status">{mensaje}</p>}
        {estado === 'sin_invitacion' && <form method="post" onSubmit={event => {
            event.preventDefault();
            pedir(emitirInvitacion, { destinatario: new FormData(event.currentTarget).get('destinatario') });
        }} className="flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1">Correo del destinatario<input className={campo + ' w-full'} name="destinatario"
                type="email" autoComplete="off" maxLength={254} required disabled={carga} /></label>
            <button className={boton} disabled={carga}>Emitir invitación</button>
        </form>}
        <div className="flex flex-wrap gap-3">
            <button className={enlace} disabled={carga} onClick={() => pedir(consultarInvitacion)}>Consultar invitación</button>
            {['vigente', 'vencida', 'revocada'].includes(estado) &&
                <button className={enlace} disabled={carga} onClick={() => pedir(reenviarInvitacion)}>Reenviar invitación</button>}
            {['vigente', 'vencida'].includes(estado) &&
                <button className={enlace} disabled={carga} onClick={() => pedir(revocarInvitacion)}>Revocar invitación</button>}
        </div>
    </section>;
}

export default function Alta({ tenantId, origen, csrf, bloquear, actividad }) {
    const [opciones, setOpciones] = useState(null);
    const [datos, setDatos] = useState(null);
    const [mensaje, setMensaje] = useState('');
    const [carga, setCarga] = useState('Cargando…');
    const [recuperar, setRecuperar] = useState(null);
    const pendiente = useRef(null);
    const ocupado = useRef(false);
    const inicio = useRef(null);
    const revision = datos?.etapa === 'revision';

    async function pedir(accion, entrada, texto) {
        if (ocupado.current) return;
        ocupado.current = true;
        setCarga(texto);
        setMensaje('');
        const res = await ejecutar(accion, { ...entrada, csrf });
        ocupado.current = false;
        if (!inicio.current) return;
        setCarga('');
        inicio.current.focus();
        if (res.status === 401 || res.status === 403) return bloquear(true);
        if (res.ok) {
            pendiente.current = null;
            actividad.current = Date.now();
            setRecuperar(null);
            if (accion === opcionesAlta) setOpciones(res.data);
            else setDatos(res.data);
            return;
        }
        if (accion === revisarAlta || (accion === confirmarAlta && [400, 409].includes(res.status))) {
            pendiente.current = null;
            setDatos(null);
            history.replaceState(history.state, '', location.search);
            setMensaje(res.status === 400 && entrada.slug.trim().toLowerCase() === 'panel' ? 'El subdominio «panel» está reservado. Elige otro.' :
                res.status === 409 ? 'La dirección o el plan ya no están disponibles. Revisa de nuevo.' :
                res.status === 400 ? 'Revisa el nombre, el subdominio y las condiciones del plan.' :
                    'No se pudo revisar el alta. Vuelve a intentarlo.');
            return;
        }
        if (accion === consultarAlta && [400, 404].includes(res.status)) {
            setRecuperar(null);
            if (res.status === 404 && pendiente.current && pendiente.current.operacionId === entrada.operacionId) {
                setDatos(pendiente.current);
                setMensaje('La solicitud aún no figura en el registro. Puedes confirmar con la misma referencia.');
                return;
            }
            if (res.status === 404 && entrada.operacionId) setRecuperar(entrada);
            setMensaje(entrada.tenantId ? 'Este negocio no tiene una solicitud de alta.' : 'No se encontró una solicitud con esa referencia.');
            return;
        }
        // Tras un corte en una escritura solo se permite consultar su resultado.
        setDatos(null);
        setRecuperar(accion === opcionesAlta ? {} : entrada.tenantId ? entrada : { operacionId: entrada.operacionId });
        setMensaje(accion === opcionesAlta ? 'No se pudieron cargar los planes.' : 'No se pudo verificar el estado del alta.');
    }

    function cargar(id) {
        if (id.operacionId || id.tenantId) pedir(consultarAlta, id, 'Consultando el alta…');
        else pedir(opcionesAlta, {}, 'Cargando planes…');
    }

    useEffect(() => {
        const envio = setTimeout(() => {
            const operacionId = location.hash.slice(1);
            cargar(tenantId ? { tenantId } : operacionId ? { operacionId } : {});
        }, 0);
        return () => clearTimeout(envio);
    }, [tenantId]);

    function confirmar() {
        const { operacionId, nombre, slug, codigo, version, modalidad, duracionDias } = datos;
        pendiente.current = datos;
        // Conservar solo el UUID en el fragmento antes del POST, incluso si se pierde el acuse.
        history.replaceState(history.state, '', '#' + operacionId);
        pedir(confirmarAlta, { operacionId, nombre, slug, codigo, version, modalidad,
            ...(modalidad === 'prueba' && { duracionDias }) }, 'Confirmando solicitud…');
    }

    return <section className={tarjeta + ' space-y-5'}>
        <div ref={inicio} tabIndex={-1} className="outline-none">
            <p className="text-sm font-medium text-teal-800">Laboratorio · Entregas simuladas</p>
            {carga && <p role="status">{carga}</p>}
            {mensaje && <p className="mt-2 text-red-800" role="alert">{mensaje}</p>}
        </div>
        {recuperar && <>
            {recuperar.operacionId && <p>Referencia {recuperar.operacionId}</p>}
            <button className={boton} disabled={!!carga} onClick={() => cargar(recuperar)}>Reintentar consulta</button>
        </>}
        {opciones && <div hidden={!!datos || !!recuperar}>
            {opciones.planes.length ? <Formulario opciones={opciones} ocupado={!!carga}
                revisar={campos => pedir(revisarAlta, { ...campos, operacionId: crypto.randomUUID() }, 'Revisando datos…')} /> :
                <><p role="status">Sin planes disponibles para el alta.</p>
                    <button className={enlace} disabled={!!carga} onClick={() => cargar({})}>Actualizar planes</button></>}
        </div>}
        {datos && <>
            {revision ? <h2 className="text-xl font-bold">Revisa la solicitud</h2> : <Progreso datos={datos} />}
            <Resumen datos={datos} origen={origen} />
            {revision && <p>Al confirmar se reserva la dirección. El negocio seguirá suspendido hasta completar la activación.</p>}
            {datos.etapa === 'incorporacion' && !datos.error &&
                <Invitacion key={datos.operacionId} operacionId={datos.operacionId} csrf={csrf}
                    bloquear={bloquear} actividad={actividad} />}
            <div className="flex flex-wrap gap-3">
                {revision ? <>
                    <button className={boton} disabled={!!carga} onClick={confirmar}>Confirmar alta</button>
                    <button className={enlace} disabled={!!carga} onClick={() => {
                        pendiente.current = null;
                        history.replaceState(history.state, '', location.search);
                        setMensaje('');
                        setDatos(null);
                        inicio.current.focus();
                    }}>Editar datos</button>
                </> : <>
                    {datos.error && <button className={boton} disabled={!!carga} onClick={() =>
                        pedir(reanudarAlta, { operacionId: datos.operacionId }, 'Reanudando…')}>Reanudar preparación</button>}
                    <button className={enlace} disabled={!!carga} onClick={() => cargar({ operacionId: datos.operacionId })}>Actualizar estado</button>
                    <a className={enlace} href={'?vista=ficha&id=' + datos.tenantId}>Ver ficha</a>
                </>}
            </div>
        </>}
        <a className={enlace} href="?vista=negocios">Volver a negocios</a>
    </section>;
}
