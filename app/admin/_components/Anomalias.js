import { useId } from 'react';

const fechaBolivia = new Intl.DateTimeFormat('es-BO', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'America/La_Paz'
});
const porcentaje = new Intl.NumberFormat('es-BO', { style: 'percent', maximumFractionDigits: 2 });
export const ID_HISTORIAL_ANOMALIAS = 'historial-acciones';

function Fecha({ valor }) {
    return <time dateTime={valor}>{fechaBolivia.format(new Date(valor))}</time>;
}

function Dato({ titulo, children }) {
    return <div><dt className="text-slate-600">{titulo}</dt><dd className="font-medium">{children}</dd></div>;
}

function usuario(id) {
    return id ? `Usuario #${id}` : 'Sin registro separado';
}

function bolivianos(centavos) {
    const digitos = centavos.padStart(3, '0');
    return `Bs ${digitos.slice(0, -2)},${digitos.slice(-2)}`;
}

export default function Anomalias({ aviso, puedeResolver, ocupado, guardando, error, alResolver, alAbrirHistorial, boton }) {
    const idMotivo = useId();
    const { periodo, valorObservado, umbral, base, casos, casosOmitidos, revision } = aviso.anomalia;
    const esAnulacion = aviso.origen === 'anulacion';

    return (
        <div className="space-y-3 [overflow-wrap:anywhere]">
            <p className="text-slate-600">
                Periodo en hora de Bolivia · Desde <Fecha valor={periodo.desde} /> hasta antes de <Fecha valor={periodo.hasta} />
            </p>
            <dl className="grid gap-2 sm:grid-cols-2">
                <Dato titulo="Valor observado">
                    {valorObservado} {esAnulacion ? 'anulaciones' : 'ventas con descuento en el umbral o por encima'}
                    {base.muestra > 0 && ` (${porcentaje.format(valorObservado / base.muestra)} de la muestra)`}
                </Dato>
                <Dato titulo="Umbral">
                    {esAnulacion ? `Al menos ${umbral.casosMinimos} anulaciones` :
                        `Descuento ≥ ${porcentaje.format(umbral.descuentoMinimoPuntosBase / 10_000)} en al menos ${umbral.casosMinimos} venta, con ${umbral.muestraMinima} ventas comparables como mínimo`}
                </Dato>
                <Dato titulo="Base de cálculo">
                    {base.muestra} {esAnulacion ? 'ventas en la muestra' : 'ventas comparables en la muestra'}
                    <span className="block font-normal">
                        Emitidas en el periodo · {base.ventasPeriodo}
                    </span>
                    <span className="block font-normal">
                        {esAnulacion ? `Anuladas con emisión fuera del periodo · ${base.anuladasFueraDeCohorte}`
                            : `Ventas no evaluables · ${base.ventasNoEvaluables}`}
                    </span>
                </Dato>
            </dl>
            <details className="rounded-md border border-slate-200 p-2">
                <summary className="cursor-pointer font-medium focus-visible:outline-2 focus-visible:outline-sky-700">
                    Operaciones observadas ({casos.length})
                </summary>
                <ul className="mt-2 space-y-2" aria-label="Operaciones observadas">
                    {casos.map(caso => (
                        <li key={caso.movimientoId} className="rounded-md bg-white p-2">
                            <p className="font-semibold">Venta #{caso.movimientoId} · <Fecha valor={caso.instante} /></p>
                            <dl className="mt-1 grid gap-1 sm:grid-cols-2">
                                <Dato titulo="Vendedor">{usuario(caso.vendedorId)}</Dato>
                                <Dato titulo="Ejecutor">{usuario(caso.ejecutorId)}</Dato>
                                <Dato titulo="Aprobador">{usuario(caso.aprobadorId)}</Dato>
                                {!esAnulacion && (
                                    <Dato titulo="Descuento aplicado">
                                        {bolivianos(caso.descuentoCentavos)} de {bolivianos(caso.brutoCentavos)}
                                    </Dato>
                                )}
                                <Dato titulo="Referencia de historial">{caso.origenHistorial}:{caso.idHistorial}</Dato>
                            </dl>
                        </li>
                    ))}
                </ul>
                {casosOmitidos > 0 && <p className="mt-2">La base incluye {casosOmitidos} operaciones adicionales que no se muestran.</p>}
            </details>
            <a href={`/admin/arqueos#${ID_HISTORIAL_ANOMALIAS}`} onClick={alAbrirHistorial}
                className="inline-flex min-h-[44px] items-center text-sky-800 underline focus-visible:outline-2 focus-visible:outline-sky-700">
                Consultar historial en Arqueos
            </a>
            <p className="text-slate-600">Señal para revisión operativa. Los permisos se gestionan por separado.</p>
            {revision && (
                <dl className="grid gap-2 border-t border-slate-200 pt-2">
                    <Dato titulo="Revisado por">{usuario(revision.actorId)}</Dato>
                    <Dato titulo="Motivo de revisión">{revision.motivo}</Dato>
                </dl>
            )}
            {puedeResolver && !aviso.resueltoEn && (
                <form className="space-y-2 border-t border-slate-200 pt-2" onSubmit={evento => {
                    evento.preventDefault();
                    if (!ocupado) alResolver(aviso.id, new FormData(evento.currentTarget).get('motivo'));
                }}>
                    <label className="block font-medium" htmlFor={idMotivo}>Motivo de revisión</label>
                    <input type="text" id={idMotivo} name="motivo" required maxLength={500} readOnly={ocupado}
                        aria-describedby={`${idMotivo}-ayuda${error ? ` ${idMotivo}-error` : ''}`}
                        className="min-h-[44px] w-full rounded-md border border-slate-400 bg-white px-2 focus-visible:outline-2 focus-visible:outline-sky-700" />
                    <p id={`${idMotivo}-ayuda`} className="text-slate-600">Escribe de 3 a 500 caracteres en una línea.</p>
                    {error && <p id={`${idMotivo}-error`} role="alert" className="text-red-800">{error}</p>}
                    <button type="submit" className={boton} aria-disabled={ocupado}>
                        {guardando ? 'Guardando revisión…' : 'Resolver aviso'}
                    </button>
                </form>
            )}
        </div>
    );
}
