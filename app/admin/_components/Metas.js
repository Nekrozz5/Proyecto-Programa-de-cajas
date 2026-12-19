'use client';

import { useEffect, useRef, useState } from 'react';
import { obtenerMetasAction, guardarMetaAction } from '../../../server/actions/metas.actions';

const estados = { futuro: 'Futuro', en_curso: 'En curso (periodo parcial)', cerrado: 'Periodo cerrado' };
const boton = 'min-h-[44px] rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-sky-600';
const campo = 'min-h-[44px] w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-sky-600';
const bs = importe => `Bs ${importe.toFixed(2)}`;

function instante(valor) {
    return <time dateTime={valor}>{new Date(valor).toLocaleString('es-BO', { timeZone: 'America/La_Paz' })}</time>;
}

function PeriodoMeta({ periodo, bloqueado, guardar }) {
    const { tipo, desde, hastaExclusivo, estado, objetivo, editable, version, versiones,
        ventasNetas, ventasNetasActualizadas, porcentaje, falta, excedente } = periodo;
    const [importe, setImporte] = useState(objetivo === null ? '' : String(objetivo));
    const titulo = tipo === 'diaria' ? 'Meta diaria' : 'Meta mensual';

    return (
        <section aria-label={titulo} className="min-w-0 space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3 sm:p-4 break-words">
            <div>
                <h3 className="font-semibold text-slate-900">{titulo}</h3>
                <p className="text-xs text-slate-600">Desde {desde} · hasta {hastaExclusivo} (exclusivo)</p>
                <p className="text-sm font-medium text-slate-700">{estados[estado]}</p>
            </div>
            <dl className="space-y-1 text-sm">
                <div className="flex flex-wrap justify-between gap-x-2"><dt>Objetivo</dt><dd className="font-semibold">{objetivo === null ? 'Sin meta definida' : bs(objetivo)}</dd></div>
                <div className="flex flex-wrap justify-between gap-x-2"><dt>{estado === 'cerrado' && objetivo !== null ? 'Ventas netas al cierre' : 'Ventas netas'}</dt><dd className="font-semibold">{bs(ventasNetas)}</dd></div>
                {estado === 'cerrado' && objetivo !== null && <div className="flex flex-wrap justify-between gap-x-2"><dt>Ventas netas actualizadas</dt><dd>{bs(ventasNetasActualizadas)}</dd></div>}
                {objetivo !== null && <>
                    <div className="flex flex-wrap justify-between gap-x-2"><dt>Avance</dt><dd className="font-bold text-slate-900">{porcentaje} %</dd></div>
                    <div className="flex flex-wrap justify-between gap-x-2"><dt>Faltan</dt><dd>{bs(falta)}</dd></div>
                    <div className="flex flex-wrap justify-between gap-x-2"><dt>Excedente</dt><dd>{bs(excedente)}</dd></div>
                </>}
            </dl>
            {objetivo !== null && <progress aria-label={`Avance de ${titulo.toLowerCase()}`} className="h-2 w-full accent-emerald-600" max={100} value={Math.max(0, Math.min(100, porcentaje))} />}
            {versiones.length > 0 && <details className="rounded-lg border border-slate-200 bg-white p-3 text-sm">
                <summary className="cursor-pointer font-semibold focus-visible:outline-2 focus-visible:outline-sky-600">Historial de versiones ({versiones.length})</summary>
                <ol className="mt-2 space-y-3">
                    {versiones.map(v => <li key={v.version} className="border-t border-slate-100 pt-2">
                        <p className="font-semibold">Versión {v.version} · {bs(v.objetivo)}{v.version === version ? ' (última)' : ''}</p>
                        <p>Responsable: usuario #{v.usuarioId}</p>
                        <p>Registrada: {instante(v.registradaEn)}</p>
                        <p>Vigente desde: {instante(v.vigenteDesde)}</p>
                    </li>)}
                </ol>
            </details>}
            {versiones.length > 0 && <p className="text-xs text-slate-600">{estado === 'futuro' ? 'Última versión programada desde' : 'Última versión aplicable desde'} {instante(versiones[0].vigenteDesde)}</p>}
            {editable && <form className="space-y-2" onSubmit={evento => {
                evento.preventDefault();
                guardar({ tipo, fecha: desde, objetivo: importe.trim().replace(',', '.'), versionEsperada: version });
            }}>
                <label className="block text-sm font-medium" htmlFor={`importe-meta-${tipo}`}>Objetivo {tipo === 'diaria' ? 'diario' : 'mensual'} (Bs)</label>
                <input id={`importe-meta-${tipo}`} className={campo} inputMode="decimal" required value={importe} disabled={bloqueado} onChange={evento => setImporte(evento.target.value)} />
                <button type="submit" disabled={bloqueado} className={`${boton} bg-slate-900 text-white`}>{objetivo === null ? `Crear ${titulo.toLowerCase()}` : `Editar ${titulo.toLowerCase()}`}</button>
            </form>}
            {!editable && <p className="text-xs text-slate-600">{estado === 'cerrado' ? 'Periodo histórico, solo consulta.' : 'Acceso de solo lectura.'}</p>}
        </section>
    );
}

export default function Metas({ revision }) {
    const [consulta, setConsulta] = useState({});
    const [fechaBorrador, setFechaBorrador] = useState(null);
    const [respuesta, setRespuesta] = useState(null);
    const [pendiente, setPendiente] = useState(null);
    const [guardando, setGuardando] = useState(false);
    const [aviso, setAviso] = useState(null);
    const ejecutando = useRef(false);
    const cargando = respuesta?.consulta !== consulta || respuesta?.revision !== revision;
    const datos = cargando ? null : respuesta?.datos;
    const error = cargando ? null : respuesta?.error;
    const fechaSinConsultar = datos && fechaBorrador !== null && fechaBorrador !== datos.fecha;

    useEffect(() => {
        let activa = true;
        async function cargar() {
            let resultado;
            try {
                const res = await obtenerMetasAction(consulta);
                resultado = res.ok ? { datos: res.data } : { error: res.error };
            } catch {
                resultado = { error: 'No se pudieron consultar las metas. Comprueba la conexión.' };
            }
            if (activa) setRespuesta({ ...resultado, consulta, revision });
        }
        cargar();
        return () => { activa = false; };
    }, [consulta, revision]);

    function consultar(fecha) {
        setFechaBorrador(null);
        setConsulta(fecha ? { fecha } : {});
    }

    async function guardar(cambio) {
        if (ejecutando.current) return;
        ejecutando.current = true;
        setGuardando(true);
        setAviso(null);
        let operacion = pendiente;
        try {
            operacion = operacion || { ...cambio, clave: crypto.randomUUID() };
        } catch {
            setAviso({ error: true, texto: 'No se pudo iniciar el guardado. Vuelve a intentarlo desde una conexión segura.' });
            ejecutando.current = false;
            setGuardando(false);
            return;
        }
        setPendiente(operacion);
        try {
            const res = await guardarMetaAction(operacion);
            if (res.ok) {
                setPendiente(null);
                setAviso({ texto: `Meta guardada. Versión ${res.data.version}.` });
                consultar(consulta.fecha);
            } else if ([400, 401, 403, 409].includes(res.status)) {
                setPendiente(null);
                setAviso({ error: true, texto: res.error });
                if (res.status !== 400) consultar(consulta.fecha);
            } else {
                setAviso({ error: true, texto: 'No se confirmó el cambio. Reintenta el mismo guardado.' });
            }
        } catch {
            setAviso({ error: true, texto: 'No se confirmó el cambio. Reintenta el mismo guardado.' });
        } finally {
            ejecutando.current = false;
            setGuardando(false);
        }
    }

    return (
        <section aria-label="Metas de venta" className="min-w-0 space-y-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
            <div>
                <h2 className="text-lg font-bold">Metas de venta</h2>
                <p className="text-sm text-slate-600">Todas las cajas y canales del negocio. Los objetivos diario y mensual se evalúan por separado en hora de Bolivia.</p>
            </div>
            <form className="flex flex-wrap items-end gap-2" onSubmit={evento => {
                evento.preventDefault();
                consultar(fechaBorrador ?? consulta.fecha);
            }}>
                <label className="block min-w-0 w-full sm:w-auto text-sm font-medium">
                    Fecha de referencia
                    <input type="date" className={`${campo} block`} min="1000-01-01" max="9999-11-30" value={fechaBorrador ?? consulta.fecha ?? datos?.fecha ?? ''} onChange={evento => { setFechaBorrador(evento.target.value); setAviso(null); }} disabled={!!pendiente} />
                </label>
                <button type="submit" className={boton} disabled={!!pendiente}>Consultar metas</button>
                <button type="button" className={boton} disabled={!!pendiente} onClick={() => consultar()}>Hoy</button>
            </form>
            {aviso && <p role={aviso.error ? 'alert' : 'status'} className={aviso.error ? 'text-sm text-red-800' : 'text-sm text-emerald-800'}>{aviso.texto}</p>}
            {guardando && <p role="status">Guardando meta…</p>}
            {pendiente && !guardando && <button type="button" className={boton} onClick={() => guardar(pendiente)}>Reintentar guardado</button>}
            {cargando && <p role="status">Cargando metas de venta…</p>}
            {error && <div role="alert" className="space-y-2 text-sm text-red-800">
                <p>{error}</p>
                <button type="button" className={boton} disabled={!!pendiente} onClick={() => consultar(consulta.fecha)}>Reintentar consulta</button>
            </div>}
            {fechaSinConsultar && <p role="status">Consulta las metas de la fecha seleccionada.</p>}
            {datos && !fechaSinConsultar && <>
                <p className="text-xs text-slate-600 break-words">Referencia {datos.fecha} · Corte en Bolivia {instante(datos.corte)}</p>
                <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
                    {[datos.diaria, datos.mensual].map(periodo => <PeriodoMeta key={`${periodo.tipo}:${periodo.desde}:${periodo.version}`} periodo={periodo} bloqueado={!!pendiente} guardar={guardar} />)}
                </div>
            </>}
        </section>
    );
}
