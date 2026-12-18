const campo = 'block min-h-11 w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 py-2';

function nombreMesa(mesa) {
    return mesa.zona + ' · Mesa ' + mesa.numero;
}

export default function Traslados({ origen, mesas, intento, confirmar, recargar, volver, principal, secundario }) {
    if (intento) {
        const ids = [intento.mesaId, intento.destinoId];
        return <div className="space-y-3">
            <p role="alert">Resultado del traslado sin confirmar. Recupera el mismo intento antes de continuar.</p>
            {mesas && <ul aria-label="Estado actual de las mesas">
                {ids.map(id => {
                    const mesa = mesas.find(fila => fila.mesaId === id);
                    return <li key={id}>{mesa
                        ? nombreMesa(mesa) + (mesa.estado === 'libre' ? ' · Libre' : ' · Ocupada')
                        : 'Mesa no disponible'}</li>;
                })}
            </ul>}
            <button type="button" className={principal} onClick={() => confirmar()}>Recuperar traslado</button>
        </div>;
    }
    if (!mesas) {
        return <button type="button" className={secundario} onClick={recargar}>Reintentar consulta de destinos</button>;
    }
    const destinos = mesas.filter(mesa => mesa.estado === 'libre' && mesa.mesaId !== origen.mesaId);
    if (!destinos.length) {
        return <div className="space-y-3">
            <p role="status">No hay mesas libres para trasladar esta cuenta.</p>
            <button type="button" className={secundario} onClick={recargar}>Actualizar destinos</button>
        </div>;
    }

    function enviar(evento) {
        evento.preventDefault();
        const datos = new FormData(evento.currentTarget);
        const motivo = datos.get('motivo').trim();
        if (!motivo) {
            const campoMotivo = evento.currentTarget.elements.namedItem('motivo');
            campoMotivo.value = '';
            campoMotivo.reportValidity();
            return;
        }
        confirmar({ destinoId: datos.get('destinoId'), motivo });
    }

    return <form className="space-y-3" onSubmit={enviar}>
        <label className="block">Mesa de destino
            <select name="destinoId" defaultValue="" className={campo} required>
                <option value="" disabled>Selecciona una mesa libre</option>
                {destinos.map(mesa => <option key={mesa.mesaId} value={mesa.mesaId}>{nombreMesa(mesa)}</option>)}
            </select>
        </label>
        <label className="block">Motivo del traslado
            <textarea name="motivo" className={campo} required maxLength={500} rows={2} />
        </label>
        <div className="flex flex-wrap gap-2">
            <button className={principal}>Confirmar traslado</button>
            <button type="button" className={secundario} onClick={volver}>Cancelar traslado</button>
        </div>
    </form>;
}
