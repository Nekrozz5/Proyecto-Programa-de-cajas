import { contarAvisosAction } from '../../../server/actions/avisos.actions';
import { reconciliarAlertasStockAction } from '../../../server/actions/reposicion.actions';

function datosDe(resultado) {
    if (!resultado.ok) throw Object.assign(new Error('Falló la actualización de avisos.'), { status: resultado.status });
    return resultado.data;
}

export async function reconciliarStockDeAvisos(vista, signal) {
    const vistaEsperada = vista ?? datosDe(await contarAvisosAction()).vista;
    let despuesDe = null;
    do {
        if (signal.aborted) return;
        const resultado = await reconciliarAlertasStockAction({
            vista: vistaEsperada, ...(despuesDe !== null && { despuesDe })
        });
        if (signal.aborted) return;
        const pagina = datosDe(resultado);
        if (pagina.vista !== vistaEsperada) {
            throw Object.assign(new Error('Cambió la vista de avisos.'), { status: 409 });
        }
        despuesDe = pagina.siguiente;
    } while (despuesDe !== null);
}
