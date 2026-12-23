import { campo, fecha } from '../_lib/plataforma';

export function FiltrosAuditoria({ destino }) {
    return <>
        {['Desde', 'Hasta', 'Actor', 'Destino'].map((label, i) => (
            <label key={label} className="min-w-0">{label}{i >= 2 && ' (UUID)'}
                <input type={i < 2 ? 'date' : 'text'} name={label.toLowerCase()} className={campo}
                    defaultValue={label === 'Destino' ? destino : ''} />
            </label>
        ))}
    </>;
}

export default function Auditoria({ eventos }) {
    if (!eventos.length) return <p role="status">Sin eventos para estos filtros.</p>;
    return (
        <ol className="divide-y divide-slate-200">
            {eventos.map(evento => (
                <li key={evento.id} className="py-4">
                    <div className="flex flex-wrap items-center gap-3">
                        <strong>{evento.operacion}</strong>
                        <span className={evento.resultado === 'aceptado' ? 'text-teal-800' : 'text-red-800'}>
                            {evento.resultado} · {evento.motivo}
                        </span>
                        <time className="text-sm text-slate-600 sm:ml-auto" dateTime={evento.instante}>{fecha(evento.instante)}</time>
                    </div>
                    <details className="text-sm">
                        <summary className="w-fit cursor-pointer py-3 font-semibold text-teal-800">Identificadores del evento</summary>
                        <dl className="grid gap-2 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
                            {[
                                ['operacion', 'Operación'], ['actor', 'Actor'], ['destino', 'Destino'],
                                ['correlacion', 'Correlación'], ['id', 'Evento']
                            ].map(([clave, etiqueta]) => (
                                <div key={clave}><dt className="font-semibold">{etiqueta}</dt>
                                    <dd className="font-mono">{evento[clave] ?? 'Sin identificar'}</dd></div>
                            ))}
                        </dl>
                    </details>
                </li>
            ))}
        </ol>
    );
}
