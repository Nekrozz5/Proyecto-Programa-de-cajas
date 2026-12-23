'use client';

import { Fragment, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { consultarDiferenciasAction } from '@/server/actions/diferencias.actions';
import { agruparCierresPorOperador, filtrosInicialesDiferencias } from '../_lib/diferencias';

const medios = [
    { id: 'efectivo', nombre: 'Efectivo', importe: 'diferenciaEfectivo', fueraDeEscala: 'diferenciaEfectivoFueraDeEscala' },
    { id: 'qr', nombre: 'QR', importe: 'diferenciaQr', fueraDeEscala: 'diferenciaQrFueraDeEscala' }
];
const signos = [{ id: 'faltante', nombre: 'Faltante' }, { id: 'sobrante', nombre: 'Sobrante' }];
const importeBs = new Intl.NumberFormat('es-BO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function mostrarBs(valor) {
    if (valor === null) return '—';
    return `${valor < 0 ? '−' : ''}Bs ${importeBs.format(Math.abs(valor))}`;
}

function nombrePersona(nombre, id) {
    return nombre || (id ? `Usuario #${id}` : 'Sin registro');
}

function FiltroSelect({ id, etiqueta, valor, cambiar, todos, opciones }) {
    return <div className="grid min-w-0 gap-1 text-sm font-medium">
        <label htmlFor={id}>{etiqueta}</label>
        <select id={id} value={valor} onChange={e => cambiar(e.target.value)}
            className="min-h-11 w-full min-w-0 rounded-md border border-slate-300 bg-white px-2">
            {todos && <option value="">{todos}</option>}
            {opciones.map(({ id, nombre }) => <option key={id} value={id}>{nombre}</option>)}
        </select>
    </div>;
}

function ResumenMedio({ medio, resumen }) {
    return <div className="min-w-0 rounded-md border border-slate-200 bg-slate-50 p-3">
        <h5 className="font-semibold">{medio}</h5>
        <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 break-words text-sm tabular-nums">
            <dt>Diferencias / declarados</dt><dd>{resumen.frecuencia} / {resumen.declarados}</dd>
            <dt>Faltantes</dt><dd>{resumen.faltantes}</dd>
            <dt>Sobrantes</dt><dd>{resumen.sobrantes}</dd>
            <dt>Neto</dt><dd className="font-semibold">{mostrarBs(resumen.neto)}</dd>
            <dt>Valor absoluto</dt><dd className="font-semibold">{mostrarBs(resumen.absoluto)}</dd>
            {resumen.sinDato > 0 && <><dt>Sin declarar</dt><dd>{resumen.sinDato}</dd></>}
            {resumen.fueraDeEscala > 0 && <><dt>Fuera de escala</dt><dd>{resumen.fueraDeEscala}</dd></>}
        </dl>
    </div>;
}

function DetalleCierre({ cierre, mediosVisibles }) {
    const [dia, hora] = cierre.fechaCierre.split(' ');
    return <li className="min-w-0 space-y-2 rounded-md border border-slate-200 p-3 text-sm">
        <p className="font-semibold">Turno #{cierre.turnoId} · Versión {cierre.version + 1} · {cierre.vigente ? 'Vigente' : 'Histórico'}</p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 break-words">
            <dt>Fecha de cierre</dt>
            <dd><time dateTime={`${dia}T${hora}`}>{dia.split('-').reverse().join('/')} {hora.slice(0, 8)}</time></dd>
            <dt>Caja física</dt><dd>{cierre.cajaFisicaNombre || 'Sin estación registrada'}</dd>
            <dt>Operador</dt><dd>{nombrePersona(cierre.operadorNombre, cierre.operadorId)}</dd>
            <dt>Cerrado por</dt><dd>{nombrePersona(cierre.cerradoPorNombre, cierre.cerradoPorId)}</dd>
            {cierre.eventoReaperturaAnteriorId && <>
                <dt>Reabierto antes por</dt><dd>{nombrePersona(cierre.reabiertoPorNombre, cierre.reabiertoPorId)}</dd>
            </>}
            {cierre.eventoReaperturaPosteriorId && <>
                <dt>Reabierto después por</dt><dd>{nombrePersona(cierre.sustituidoPorNombre, cierre.sustituidoPorId)}</dd>
            </>}
            {mediosVisibles.map(medio => <Fragment key={medio.id}>
                <dt>{medio.nombre}</dt>
                <dd>{cierre[medio.fueraDeEscala] !== null
                    ? `Fuera de escala (${cierre[medio.fueraDeEscala]} Bs)`
                    : cierre[medio.importe] === null ? 'Sin declarar' : mostrarBs(cierre[medio.importe])}</dd>
            </Fragment>)}
        </dl>
    </li>;
}

function FilaOperador({ grupo, medio }) {
    const nombre = nombrePersona(grupo.nombre, grupo.operadorId);
    const mediosVisibles = medios.filter(opcion => medio === 'todos' || medio === opcion.id);
    const { resumen } = grupo;
    return <li className="min-w-0 space-y-3 rounded-lg border border-slate-200 p-3">
        <h4 className="break-words font-semibold">{nombre}</h4>
        {resumen ? <>
            <p className="text-sm">Turnos con cierre vigente <strong>{resumen.turnos}</strong>
                {medio === 'todos' && <> · Turnos con diferencias <strong>{resumen.turnosConDiferencia} / {resumen.turnos}</strong></>}
            </p>
            <div className="grid gap-2 md:grid-cols-2">
                {mediosVisibles.map(opcion => <ResumenMedio key={opcion.id} medio={opcion.nombre} resumen={resumen[opcion.id]} />)}
            </div>
        </> : <p className="text-sm text-slate-600">Solo cierres históricos en esta consulta.</p>}
        <details>
            <summary className="min-h-11 cursor-pointer break-words py-3 text-sm font-semibold text-sky-800">
                Ver cierres de {nombre} ({grupo.cierres.length})
            </summary>
            <ul aria-label={`Cierres de ${nombre}`} className="space-y-2">
                {grupo.cierres.map(cierre => <DetalleCierre key={`${cierre.turnoId}:${cierre.version}`}
                    cierre={cierre} mediosVisibles={mediosVisibles} />)}
            </ul>
        </details>
    </li>;
}

function InformeDiferencias({ usuarios, cajasFisicas }) {
    const [filtros, setFiltros] = useState(filtrosInicialesDiferencias);
    const [consulta, setConsulta] = useState(filtros);
    const [resultado, setResultado] = useState(null);
    const [operadoresVistos, setOperadoresVistos] = useState(() => new Map());

    useEffect(() => {
        if (!consulta) return;
        let solicitud = 0;

        async function buscar() {
            const id = ++solicitud;
            setResultado(null);
            if (document.hidden) return;
            const { operadorId, cajaFisicaId, ...periodoYTipos } = consulta;
            let respuesta;
            try {
                respuesta = await consultarDiferenciasAction({
                    ...periodoYTipos, operadorId: operadorId || null, cajaFisicaId: cajaFisicaId || null
                });
            } catch {
                respuesta = { ok: false };
            }
            if (id !== solicitud) return;
            if (respuesta.ok) {
                setOperadoresVistos(vistos => {
                    const siguientes = new Map(vistos);
                    for (const cierre of respuesta.data.cierres) {
                        siguientes.set(cierre.operadorId, nombrePersona(cierre.operadorNombre, cierre.operadorId));
                    }
                    return siguientes;
                });
            } else if ([401, 403].includes(respuesta.status)) {
                setOperadoresVistos(new Map());
            }
            setResultado({ consulta, respuesta });
        }

        buscar();
        document.addEventListener('visibilitychange', buscar);
        return () => {
            ++solicitud;
            document.removeEventListener('visibilitychange', buscar);
        };
    }, [consulta]);

    function cambiar(campo, valor) {
        setConsulta(null);
        setResultado(null);
        setFiltros(anteriores => ({ ...anteriores, [campo]: valor }));
    }

    function restablecer() {
        const iniciales = filtrosInicialesDiferencias();
        setFiltros(iniciales);
        setConsulta(iniciales);
    }

    const operadores = new Map(usuarios.map(({ id, nombre }) => [String(id), nombre]));
    for (const [id, nombre] of operadoresVistos) {
        if (!operadores.has(id)) operadores.set(id, nombre);
    }
    const respuesta = resultado?.consulta === consulta ? resultado.respuesta : null;
    const grupos = respuesta?.ok ? agruparCierresPorOperador(respuesta.data) : [];
    return <div className="mt-3 space-y-3">
        <form className="space-y-3" onSubmit={event => { event.preventDefault(); setConsulta({ ...filtros }); }}>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                <label className="grid min-w-0 gap-1 text-sm font-medium">
                    Desde <Input type="date" required max={filtros.hasta || undefined} className="min-h-11 min-w-0"
                        value={filtros.desde} onChange={e => cambiar('desde', e.target.value)} />
                </label>
                <label className="grid min-w-0 gap-1 text-sm font-medium">
                    Hasta <Input type="date" required min={filtros.desde || undefined} className="min-h-11 min-w-0"
                        value={filtros.hasta} onChange={e => cambiar('hasta', e.target.value)} />
                </label>
                <FiltroSelect id="diferencias-operador" etiqueta="Operador" valor={filtros.operadorId} todos="Todos los operadores"
                    cambiar={valor => cambiar('operadorId', valor)}
                    opciones={Array.from(operadores, ([id, nombre]) => ({ id, nombre }))} />
                <FiltroSelect id="diferencias-caja" etiqueta="Caja física" valor={filtros.cajaFisicaId} todos="Todas las cajas"
                    cambiar={valor => cambiar('cajaFisicaId', valor)} opciones={cajasFisicas} />
                <FiltroSelect id="diferencias-signo" etiqueta="Signo" valor={filtros.tipo} cambiar={valor => cambiar('tipo', valor)}
                    opciones={[{ id: 'todos', nombre: 'Todos los signos' }, ...signos]} />
                <FiltroSelect id="diferencias-medio" etiqueta="Medio" valor={filtros.medio} cambiar={valor => cambiar('medio', valor)}
                    opciones={[{ id: 'todos', nombre: 'Todos los medios' }, ...medios]} />
            </div>
            <div className="flex flex-wrap gap-2">
                <Button type="submit" className="min-h-11">Consultar</Button>
                <Button type="button" variant="outline" className="min-h-11" onClick={restablecer}>Restablecer filtros</Button>
            </div>
        </form>
        <p className="text-sm text-slate-600">
            Fechas de cierre en hora de Bolivia. El signo selecciona cierres y el resumen cuenta solo los vigentes.
        </p>
        {!consulta && <p role="status">Consulta para aplicar los filtros.</p>}
        {consulta && !respuesta && <p role="status">Consultando diferencias…</p>}
        <div aria-busy={Boolean(consulta && !respuesta)}>
            {respuesta && !respuesta.ok && <div className="space-y-2">
                <p role="alert" className="text-sm text-red-800">{[400, 401, 403].includes(respuesta.status)
                    ? respuesta.error : 'No se pudieron consultar las diferencias de caja.'}</p>
                <Button type="button" variant="outline" className="min-h-11"
                    onClick={() => setConsulta({ ...consulta })}>Reintentar consulta</Button>
            </div>}
            {respuesta?.ok && (grupos.length > 0
                ? <ul aria-label="Resultados por operador" className="space-y-2">
                    {grupos.map(grupo => <FilaOperador key={grupo.operadorId} grupo={grupo} medio={consulta.medio} />)}
                </ul>
                : <p role="status">No hay cierres para estos filtros.</p>)}
        </div>
    </div>;
}

export default function Diferencias({ usuarios = [], cajasFisicas = [] }) {
    const [abierto, setAbierto] = useState(false);
    return <section aria-labelledby="titulo-diferencias" className="min-w-0 rounded-lg border border-slate-200 p-3 sm:p-4">
        <h3 id="titulo-diferencias" className="text-base font-bold text-slate-900">Diferencias por operador</h3>
        <Button type="button" variant="outline" aria-expanded={abierto} className="mt-2 min-h-11"
            onClick={() => setAbierto(!abierto)}>{abierto ? 'Ocultar diferencias' : 'Ver diferencias'}</Button>
        {abierto && <InformeDiferencias usuarios={usuarios} cajasFisicas={cajasFisicas} />}
    </section>;
}
