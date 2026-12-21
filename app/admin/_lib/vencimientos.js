import { reconciliarAvisosVencimientosAction } from '../../../server/actions/vencimientos.actions';

export async function reconciliarVencimientosDeAvisos(vista, signal) {
    let pagina;
    let reiniciado = false;
    while (!signal.aborted) {
        const cursor = pagina ? { despuesDe: pagina.siguiente, diaLocal: pagina.diaLocal } : {};
        const resultado = await reconciliarAvisosVencimientosAction({ vista, ...cursor });
        if (signal.aborted) return;
        if (!resultado.ok) {
            if (pagina && !reiniciado && resultado.status === 409 &&
                resultado.error === 'Cambió el día local de vencimientos. Reinicia la revisión.') {
                pagina = undefined;
                reiniciado = true;
                continue;
            }
            const cambioSesion = resultado.status === 409 &&
                resultado.error === 'La vista de avisos cambió. Vuelve a cargarla.';
            throw Object.assign(new Error('No se pudieron revisar los avisos de vencimientos.'), {
                status: resultado.status, cambioSesion
            });
        }
        pagina = resultado.data;
        if (pagina.vista !== vista) {
            throw Object.assign(new Error('Cambió la vista de avisos.'), { status: 409 });
        }
        if (pagina.siguiente === null) return;
    }
}
