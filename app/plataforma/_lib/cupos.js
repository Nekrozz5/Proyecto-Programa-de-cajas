// Presentación compartida. Solo recibe los dos agregados resueltos por el servidor.
export function Plazas({ usuarios, terminales }) {
    return <div className="space-y-3 text-sm text-slate-700">
        <dl className="grid gap-3 sm:grid-cols-2">
            {[
                ['Usuarios activos', usuarios],
                ['Terminales activas', terminales]
            ].map(([titulo, cupo]) => (
                <div key={titulo} className={'rounded-lg border p-4 ' + (cupo.permiteAlta
                    ? 'border-slate-200 bg-slate-50' : 'border-amber-300 bg-amber-50')}>
                    <dt className="font-semibold">{titulo}</dt>
                    <dd className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                        <strong className="text-2xl tabular-nums text-slate-950">
                            {cupo.usados}{cupo.limite !== null && ' de ' + cupo.limite}
                        </strong>
                        <span>{cupo.limite === null ? 'Sin límite asignado' :
                            cupo.exceso ? `Exceso de ${cupo.exceso} · Libera ${cupo.exceso + 1} para otra alta` :
                            !cupo.permiteAlta ? 'Sin plazas libres' :
                            cupo.disponibles === 1 ? '1 plaza libre' : `${cupo.disponibles} plazas libres`}</span>
                    </dd>
                </div>
            ))}
        </dl>
        <p>Para liberar una plaza, da de baja a un usuario o revoca una terminal activa.
            Las cajas físicas y los códigos sin canjear no ocupan plazas.</p>
        <p>Al bajar de plan se conservan las cuentas, las terminales y el historial. Cada categoría
            admite altas, reactivaciones o canjes cuando su consumo queda por debajo del límite.</p>
    </div>;
}
