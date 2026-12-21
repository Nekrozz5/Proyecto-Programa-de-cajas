'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { confirmarPasoAsistenteAction, consultarAsistenteAction } from '@/server/actions/asistente.actions';
import { descartarTerminal, prepararTerminal, recuperarTerminal } from '../_lib/asistente';

const pasos = {
    identidad: 'Identidad del negocio', operacion: 'Configuración operativa', caja: 'Estación de caja',
    usuarios: 'Usuarios', terminal: 'Terminal POS', catalogo: 'Catálogo de muestra', finalizar: 'Activación'
};
const campo = 'mt-1 block min-h-11 w-full rounded-lg border border-slate-400 bg-white px-3';
const principal = 'min-h-11 rounded-lg bg-sky-800 px-4 py-2 font-semibold text-white disabled:opacity-50';
const secundario = 'min-h-11 rounded-lg border border-slate-400 px-4 py-2 font-semibold disabled:opacity-50';
const rutaRecuperacion = '/admin/configuracion?incorporacion=1';
const mensajeConsulta = 'No se pudo consultar el progreso. Vuelve a intentarlo.';
const mensajeTerminal = 'La terminal se confirmó. Reintenta la consulta para guardar su credencial en este navegador.';

function Confirmar({ decision, children, alternativo = false }) {
    return <button type="submit" name="decision" value={decision} formNoValidate={alternativo}
        className={alternativo ? secundario : principal}>{children}</button>;
}

function Nombre({ etiqueta, inicial, minLength = 1 }) {
    return <label>{etiqueta}<input name="nombre" className={campo} minLength={minLength}
        maxLength={100} defaultValue={inicial} required /></label>;
}

function Cupos({ cupos }) {
    return <p className="text-sm text-slate-700">
        Usuarios activos {cupos.usuarios.usados} de {cupos.usuarios.limite} · Terminales activas {cupos.terminales.usados} de {cupos.terminales.limite}
    </p>;
}

function Resumen({ resumen, vigencia }) {
    return <dl className="grid grid-cols-1 gap-2 break-words rounded-lg bg-slate-100 p-4 sm:grid-cols-[max-content_1fr] sm:gap-x-4">
        <dt className="font-semibold">Negocio</dt><dd>{resumen.nombreNegocio}</dd>
        <dt className="font-semibold">Modalidad</dt><dd>{resumen.modalidadNombre}</dd>
        <dt className="font-semibold">Envíos</dt><dd>{resumen.delivery ? 'Habilitados' : 'Deshabilitados'}</dd>
        <dt className="font-semibold">Estación</dt><dd>{resumen.cajaFisicaId ? `Estación #${resumen.cajaFisicaId}` : 'Pendiente'}</dd>
        <dt className="font-semibold">Terminal</dt><dd>{resumen.terminalId ? `Terminal #${resumen.terminalId}` : 'Sin terminal vinculada'}</dd>
        <dt className="font-semibold">Catálogo</dt><dd>{resumen.catalogoExistente ? 'Con datos' : 'Vacío'}</dd>
        {vigencia && <><dt className="font-semibold">Vigencia en La Paz</dt><dd>Desde {vigencia.inicio} hasta {vigencia.vencimiento}</dd></>}
    </dl>;
}

function CamposPaso({ estado }) {
    const { pasoPendiente, opciones, resumen } = estado;
    const [rol, setRol] = useState('user');

    switch (pasoPendiente) {
        case 'identidad':
            return <>
                {opciones.identidadEditable ? <>
                    <Nombre etiqueta="Nombre del negocio" inicial={resumen.nombreNegocio} />
                    <Confirmar decision="definir">Guardar nombre</Confirmar>
                </> : <p className="break-words">Nombre guardado · <strong>{opciones.nombreActual}</strong></p>}
                {opciones.nombreActual && <Confirmar alternativo={opciones.identidadEditable} decision="conservar">Conservar nombre</Confirmar>}
            </>;
        case 'operacion':
            return <>
                <p>Modalidad actual · {resumen.modalidadNombre || 'Pendiente'} · Envíos {resumen.delivery ? 'habilitados' : 'deshabilitados'}</p>
                {opciones.modalidades.length > 0 && <>
                    <label>Modalidad de trabajo<select className={campo} name="modalidad" required defaultValue="">
                        <option value="" disabled>Elige una modalidad</option>
                        {opciones.modalidades.map(m => <option key={m.id} value={m.id}>{m.nombre}</option>)}
                    </select></label>
                    <label className="flex min-h-11 items-center gap-2"><input type="checkbox" name="delivery" /> Habilitar envíos</label>
                    <Confirmar decision="definir">Guardar modalidad</Confirmar>
                </>}
                {opciones.conservarOperacion ? <Confirmar alternativo decision="conservar">Conservar ajustes operativos</Confirmar> :
                    <p role="status">La modalidad guardada requiere revisión.</p>}
            </>;
        case 'caja':
            return resumen.cajaFisicaId ? <>
                <p>Estación activa #{resumen.cajaFisicaId}.</p>
                <Confirmar decision="conservar">Conservar estación</Confirmar>
            </> : <>
                <p>Todavía no hay una estación de caja activa.</p>
                <Nombre etiqueta="Nombre de la estación" minLength={2} />
                <Confirmar decision="crear">Crear estación</Confirmar>
            </>;
        case 'usuarios':
            return <>
                {resumen.cupos.usuarios.permiteAlta ? <>
                    <Nombre etiqueta="Nombre de usuario" />
                    <label>Rol<select className={campo} name="rol" value={rol} onChange={event => setRol(event.target.value)}>
                        <option value="user">Cajero</option><option value="admin">Administrador</option>
                    </select></label>
                    <label>{rol === 'user' ? 'PIN de cajero' : 'Contraseña de administrador'}
                        <input key={rol} name="pin" type="password" className={campo} autoComplete="new-password"
                            inputMode={rol === 'user' ? 'numeric' : 'text'} minLength={rol === 'user' ? 4 : 8}
                            maxLength={72} aria-describedby="politica-credencial" required />
                    </label>
                    <p id="politica-credencial" className="text-sm text-slate-700">{rol === 'user' ?
                        'Elige un PIN de al menos cuatro dígitos.' : 'Elige al menos ocho caracteres con una letra y un número.'}</p>
                    <Confirmar decision="crear">Crear usuario</Confirmar>
                </> : <p>El plan no tiene plazas disponibles para otro usuario.</p>}
                <Confirmar alternativo decision="omitir">Continuar sin agregar usuario</Confirmar>
            </>;
        case 'terminal':
            return <>
                {resumen.terminalId ? <>
                    <p>Terminal activa #{resumen.terminalId}.</p>
                    <Confirmar decision="conservar">Conservar terminal activa</Confirmar>
                </> : resumen.cupos.terminales.permiteAlta ? <>
                    <p>{resumen.terminalObligatoria ? 'Hay cajeros activos. Vincula una terminal para habilitar su acceso.' :
                        'Todavía no hay una terminal vinculada.'} Abre el asistente en el navegador que usarás en caja.</p>
                    <Nombre etiqueta="Nombre de la terminal" />
                    <Confirmar decision="emparejar">Vincular este navegador</Confirmar>
                </> : <p role="status">El plan no tiene plazas disponibles para otra terminal.</p>}
                {!resumen.terminalObligatoria && !resumen.terminalId &&
                    <Confirmar alternativo decision="omitir">Continuar sin terminal</Confirmar>}
            </>;
        case 'catalogo':
            return <>
                <p>{resumen.catalogoExistente ? 'El catálogo ya tiene datos y se conservará.' :
                    'El catálogo está vacío. Si eliges cargar la muestra, se agregará un artículo de Bs 10 en la categoría Ejemplos.'}</p>
                {!resumen.catalogoExistente && <Confirmar decision="cargar_muestra">Cargar artículo de ejemplo</Confirmar>}
                <Confirmar alternativo decision="omitir">Continuar sin muestra</Confirmar>
            </>;
        case 'finalizar':
            return <>
                <p>Revisa los datos guardados antes de activar el negocio.</p>
                <Resumen resumen={resumen} />
                {resumen.faltantes.length ? <p role="alert">Por resolver: {resumen.faltantes.map(p => pasos[p]).join(', ')}.</p> :
                    <Confirmar decision="confirmar">Completar configuración</Confirmar>}
            </>;
    }
}

function datosDelPaso(paso, decision, form) {
    switch (decision) {
        case 'definir': return paso === 'identidad' ? { nombre: form.get('nombre') } :
            { modalidad: form.get('modalidad'), delivery: form.has('delivery') };
        case 'crear': return paso === 'caja' ? { nombre: form.get('nombre') } :
            { nombre: form.get('nombre'), rol: form.get('rol'), pin: form.get('pin') };
        default: return {};
    }
}

export default function Asistente({ recuperacion = false }) {
    const [estado, setEstado] = useState(null);
    const [error, setError] = useState(null);
    const [ocupado, setOcupado] = useState(null);
    const [incierto, setIncierto] = useState(false);
    const [avisoTerminal, setAvisoTerminal] = useState(false);
    const ocupadoRef = useRef(false);
    const operacion = useRef(null);
    const titulo = useRef(null);

    const aceptarEstado = useCallback(async data => {
        try {
            await recuperarTerminal(data);
            setAvisoTerminal(false);
        } catch {
            setAvisoTerminal(true);
        }
        setEstado(data);
        if (operacion.current?.paso !== data.pasoPendiente || data.estado === 'completado') {
            operacion.current = null;
            setIncierto(false);
        }
    }, []);

    const leer = useCallback(async () => {
        const respuesta = await consultarAsistenteAction();
        if (respuesta.ok) {
            await aceptarEstado(respuesta.data);
        } else {
            if (respuesta.codigo === 'sin_acceso' || respuesta.codigo === 'no_disponible') setEstado(null);
            setError(respuesta);
        }
        return respuesta;
    }, [aceptarEstado]);

    const ejecutar = useCallback(async (tipo, tarea) => {
        if (ocupadoRef.current) return;
        ocupadoRef.current = true;
        setOcupado(tipo);
        setError(null);
        try {
            await tarea();
        } finally {
            ocupadoRef.current = false;
            setOcupado(null);
        }
    }, []);

    const consultar = useCallback(() => ejecutar('consulta', async () => {
        try { await leer(); } catch { setError({ error: mensajeConsulta }); }
    }), [ejecutar, leer]);

    useEffect(() => {
        const inicio = setTimeout(consultar, 0);
        return () => clearTimeout(inicio);
    }, [consultar]);

    const paso = estado?.pasoPendiente;
    const estadoActual = estado?.estado;
    useEffect(() => { if (estadoActual) titulo.current?.focus(); }, [paso, estadoActual]);

    async function enviar(comando) {
        operacion.current = comando;
        let respuesta;
        try { respuesta = await confirmarPasoAsistenteAction(comando); } catch { /* Respuesta de transporte incierta. */ }
        if (respuesta?.ok) {
            operacion.current = null;
            setIncierto(false);
            await aceptarEstado(respuesta.data);
            return;
        }
        if (!respuesta || respuesta.status === 503) {
            setIncierto(true);
            const consulta = await leer().catch(() => null);
            if (operacion.current && ![401, 403, 404, 409].includes(consulta?.status)) setError({ error: comando.paso === 'finalizar' ?
                'La activación está pendiente de confirmación. Reintenta la misma solicitud.' :
                'Falta confirmar el resultado. Puedes volver a consultar o reintentar la misma solicitud.' });
            return;
        }
        operacion.current = null;
        setIncierto(false);
        if (respuesta.codigo === 'sin_acceso' || respuesta.codigo === 'no_disponible') setEstado(null);
        if (comando.datos.decision === 'emparejar' && (respuesta.status === 400 ||
            ['cupo_agotado', 'terminal_existente', 'paso_desordenado', 'operacion_repetida'].includes(respuesta.codigo))) {
            await descartarTerminal(comando.operacionId).catch(() => {});
        }
        setError(respuesta);
    }

    function confirmar(event) {
        event.preventDefault();
        const submitter = event.nativeEvent.submitter;
        if (!submitter) return;
        const form = new FormData(event.currentTarget);
        const decision = submitter.value;
        return ejecutar('envio', async () => {
            let comando;
            try {
                const reciboFinal = estado.pasos.find(p => p.paso === 'finalizar');
                const operacionId = reciboFinal?.operacionId ?? crypto.randomUUID();
                const campos = decision === 'emparejar' ? await prepararTerminal(operacionId, form.get('nombre').trim()) :
                    datosDelPaso(paso, decision, form);
                comando = { paso, operacionId, datos: { decision, ...campos } };
            } catch {
                setError({ error: 'Este navegador no pudo preparar la solicitud. Si vas a vincular una terminal, revisa que permita guardar datos del sitio.' });
                return;
            }
            await enviar(comando);
        });
    }

    if (!estado && !error) return <p role="status">Consultando progreso de la configuración…</p>;

    const completado = estadoActual === 'completado';
    const pendiente = estadoActual === 'confirmacion_pendiente';
    const pasosConfirmados = estado?.pasos.filter(p => p.paso !== 'finalizar' || completado).length ?? 0;
    return <section aria-label="Asistente de configuración inicial" className="mx-auto min-w-0 max-w-xl space-y-4">
        {error && <p role={error.codigo === 'no_disponible' ? 'status' : 'alert'} className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-950">
            {error.codigo === 'no_disponible' ? 'Este negocio no tiene una configuración inicial disponible.' : error.error}
        </p>}
        {avisoTerminal && <p role="alert">{mensajeTerminal}</p>}
        {estado && <>
            <div className="space-y-1">
                <p className="text-sm text-slate-700">{pasosConfirmados} de {Object.keys(pasos).length} pasos confirmados</p>
                <progress aria-label="Progreso de configuración" className="block w-full accent-sky-800" max={Object.keys(pasos).length} value={pasosConfirmados} />
            </div>
            <h2 ref={titulo} tabIndex={-1} className="text-xl font-semibold">
                {completado ? 'Configuración completada' : pendiente ? 'Confirmación pendiente' : pasos[paso]}
            </h2>
            <Cupos cupos={estado.resumen.cupos} />
            {completado ? <>
                <Resumen resumen={estado.resumen} vigencia={estado.vigencia} />
                {!avisoTerminal && <a href="/caja/pos" className={`${principal} inline-flex items-center`}>Ir al punto de venta</a>}
                <a href="/admin/configuracion" className={`${secundario} ml-2 inline-flex items-center`}>Administrar negocio</a>
            </> : <form key={paso} onSubmit={confirmar}>
                <fieldset disabled={Boolean(ocupado || incierto)} className="grid min-w-0 gap-3 rounded-xl border border-slate-300 p-4">
                    {pendiente ? <>
                        <p>El servidor guardó la revisión. Vuelve a confirmar para completar la activación.</p>
                        {!incierto && <Confirmar decision="confirmar">Reintentar activación</Confirmar>}
                    </> : <CamposPaso estado={estado} />}
                </fieldset>
            </form>}
        </>}
        {ocupado && <p role="status">{ocupado === 'consulta' ? 'Consultando progreso…' : 'Confirmando paso…'}</p>}
        {(incierto || !completado || avisoTerminal) && <div className="flex flex-wrap gap-2">
            {incierto && <button type="button" className={principal} disabled={Boolean(ocupado)}
                onClick={() => ejecutar('envio', () => enviar(operacion.current))}>
                {operacion.current?.paso === 'finalizar' ? 'Reintentar activación' : 'Reintentar el mismo paso'}
            </button>}
            <button type="button" className={secundario} disabled={Boolean(ocupado)} onClick={consultar}>
                {error ? 'Reintentar consulta' : 'Actualizar progreso'}
            </button>
        </div>}
        {!recuperacion && error?.codigo === 'sin_acceso' && <a href="/activar" className="block font-semibold underline">Volver a ingresar</a>}
        {!recuperacion && !completado && (paso === 'finalizar' || error) &&
            <a href={rutaRecuperacion} className="block min-h-11 py-2 font-semibold underline">Recuperar desde administración</a>}
        {recuperacion && !completado && <a href="/admin/configuracion" className="block min-h-11 py-2 font-semibold underline">Volver a configuración del negocio</a>}
    </section>;
}
