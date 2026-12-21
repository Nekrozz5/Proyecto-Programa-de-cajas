'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { boton, campo, ejecutar, enlace, fecha } from './plataforma';

const avisoDatos = 'Describe lo necesario. Evita contraseñas, códigos, datos de terceros, documentos y evidencia de caja.';
const tipos = {
    crear: 'Solicitud', comentar: 'Mensaje del solicitante', responder: 'Respuesta visible',
    cerrar: 'Cierre', reabrir: 'Reapertura', asignar: 'Asignación', nota: 'Nota interna'
};

export function estadoCaso(estado) {
    return estado === 'abierto' ? 'Abierto' : 'Cerrado';
}

export function useLecturaSoporte(consultar, revision = 0) {
    const [solicitud, pedir] = useState({ cursores: [], revision });
    const peticion = solicitud.revision === revision ? solicitud : null;
    const [respuesta, resolver] = useState(null);
    useEffect(() => {
        let vigente = true;
        const envio = setTimeout(async () => {
            const res = await consultar({ cursor: peticion?.cursores.at(-1) ?? null });
            if (vigente) resolver({ peticion, consultar, revision, res });
        }, 0);
        return () => { vigente = false; clearTimeout(envio); };
    }, [consultar, peticion, revision]);

    const res = respuesta?.peticion === peticion && respuesta?.consultar === consultar && respuesta.revision === revision
        ? respuesta.res : null;
    const cursores = peticion?.cursores ?? [];
    const ir = cursores => pedir({ cursores, revision });
    return {
        res, datos: res?.ok ? res.data : null, pagina: cursores.length + 1,
        actualizar: () => ir([]),
        reintentar: () => ir(cursores),
        anterior: () => ir(cursores.slice(0, -1)),
        siguiente: () => ir([...cursores, res.data.siguiente])
    };
}

export function LecturaSoporte({ lectura, nombre, children }) {
    const { res, datos, pagina, actualizar, reintentar, anterior, siguiente } = lectura;
    return <>
        <div className="flex flex-wrap items-center gap-x-4">
            <button type="button" className={enlace} disabled={!res} onClick={actualizar}>Actualizar {nombre}</button>
            {!res && <p role="status">Cargando {nombre}…</p>}
            {datos && <p role="status" className="text-sm text-slate-600">Página {pagina}</p>}
        </div>
        {res && !res.ok && <>
            <p role="alert" className="text-red-800">{res.error || 'No se pudo completar la consulta.'}</p>
            <div className="flex flex-wrap gap-x-4">
                <button type="button" className={enlace} onClick={reintentar}>Reintentar {nombre}</button>
                {pagina > 1 && <button type="button" className={enlace} onClick={actualizar}>Volver a la primera página</button>}
            </div>
        </>}
        {datos && children(datos)}
        {datos && (pagina > 1 || datos.siguiente) && <nav aria-label={'Paginación de ' + nombre} className="flex flex-wrap gap-4">
            <button type="button" className={enlace} disabled={pagina === 1} onClick={anterior}>Anterior</button>
            <button type="button" className={enlace} disabled={!datos.siguiente} onClick={siguiente}>Siguiente</button>
        </nav>}
    </>;
}

export function HistorialSoporte({ datos, interno = false }) {
    return <>
        <p className="text-sm text-slate-700">{interno ? 'Eventos internos' : 'Eventos visibles'}: {datos.total}</p>
        {!datos.elementos.length && <p role="status">Todavía no hay actividad interna.</p>}
        <ol className="divide-y divide-slate-200">
            {datos.elementos.map(evento => <li key={evento.id} className="space-y-1 py-3">
                <p className="flex flex-wrap items-baseline gap-x-3">
                    <strong>{tipos[evento.tipo]}</strong>
                    <span>{evento.autor === 'soporte' ? 'Soporte técnico' : 'Solicitante'}</span>
                    <time className="text-sm text-slate-600" dateTime={evento.instante}>{fecha(evento.instante)}</time>
                </p>
                {evento.texto != null && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{evento.texto}</p>}
            </li>)}
        </ol>
    </>;
}

function useEnvioSoporte({ alCompletar, alConflicto }) {
    const enCurso = useRef(false);
    const [pendiente, setPendiente] = useState(null);
    const [ocupado, setOcupado] = useState(false);
    const [respuesta, setRespuesta] = useState(null);

    async function enviar(accion, datos) {
        if (enCurso.current) return;
        enCurso.current = true;
        const intento = pendiente ?? { accion, datos: { ...datos, operacionId: crypto.randomUUID() } };
        setRespuesta(null);
        setOcupado(true);
        const res = await ejecutar(intento.accion, intento.datos);
        setOcupado(false);
        enCurso.current = false;
        setPendiente(!res.ok && [429, 503].includes(res.status) ? intento : null);
        setRespuesta(res);
        if (res.ok) alCompletar(res.data);
        if (res.status === 409) alConflicto?.();
        return res;
    }

    return { ocupado, pendiente, respuesta, enviar };
}

function ResultadoEnvio({ respuesta, pendiente, ocupado, confirmacion }) {
    if (ocupado) return <p role="status">Enviando…</p>;
    if (!respuesta) return null;
    if (respuesta.ok) return <p role="status" className="text-emerald-800">{confirmacion}</p>;
    return <p role="alert" className="text-red-800">
        {respuesta.error || 'No se pudo confirmar el envío.'}
        {pendiente && ' Reintenta aquí para conservar el mismo envío.'}
        {respuesta.status === 409 && ' Revisa el estado actual del caso.'}
    </p>;
}

export function FormularioSoporte({ enviar, alCompletar, alConflicto, titulo, etiqueta, botonEnviar,
    confirmacion, conAsunto = false, habilitado = true }) {
    const advertencia = useId();
    const [asunto, setAsunto] = useState('');
    const [texto, setTexto] = useState('');
    const [validacion, setValidacion] = useState('');
    const operacion = useEnvioSoporte({ alCompletar, alConflicto });
    const { pendiente, ocupado } = operacion;

    async function guardar(event) {
        event.preventDefault();
        if (!habilitado && !pendiente) return;
        setValidacion('');
        const campos = conAsunto ? { asunto: asunto.trim(), texto: texto.trim() } : { texto: texto.trim() };
        if (!pendiente && (!campos.texto || [...campos.texto].length > 2000 ||
            conAsunto && (!campos.asunto || [...campos.asunto].length > 120))) {
            setValidacion(conAsunto ? 'Escribe un asunto de hasta 120 caracteres y un mensaje de hasta 2000.' :
                'Escribe un mensaje de hasta 2000 caracteres.');
            return;
        }
        if ((await operacion.enviar(enviar, campos))?.ok) {
            setAsunto('');
            setTexto('');
        }
    }

    return <div className="space-y-2">
        {(habilitado || pendiente || ocupado) && <form method="post" onSubmit={guardar} className="space-y-3">
            <h3 className="font-semibold">{titulo}</h3>
            <p id={advertencia} className="text-sm text-slate-700">{avisoDatos}</p>
            {conAsunto && <label className="block font-medium">Asunto
                <input className={campo} required maxLength={240} value={asunto} readOnly={Boolean(pendiente || ocupado)}
                    onChange={event => setAsunto(event.target.value)} />
            </label>}
            <label className="block font-medium">{etiqueta}
                <textarea className={campo} required rows={4} maxLength={4000} aria-describedby={advertencia}
                    value={texto} readOnly={Boolean(pendiente || ocupado)} onChange={event => setTexto(event.target.value)} />
            </label>
            <button className={boton} disabled={ocupado}>{pendiente ? 'Reintentar envío' : botonEnviar}</button>
        </form>}
        {validacion && <p role="alert" className="text-red-800">{validacion}</p>}
        <ResultadoEnvio {...operacion} confirmacion={confirmacion} />
    </div>;
}

export function ControlSoporte({ enviar, alCompletar, alConflicto, etiqueta, confirmacion, habilitado }) {
    const operacion = useEnvioSoporte({ alCompletar, alConflicto });
    return <div className="space-y-2">
        {(habilitado || operacion.pendiente || operacion.ocupado) && <button type="button" className={boton}
            disabled={operacion.ocupado} onClick={() => operacion.enviar(enviar, {})}>
            {operacion.pendiente ? 'Reintentar: ' + etiqueta : etiqueta}
        </button>}
        <ResultadoEnvio {...operacion} confirmacion={confirmacion} />
    </div>;
}
