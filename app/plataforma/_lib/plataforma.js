export const campo = 'mt-1 block w-full min-w-0 rounded-lg border border-slate-400 bg-white px-3 py-2.5 text-base font-normal text-slate-900 focus:outline-teal-700';
export const boton = 'min-h-11 rounded-lg bg-teal-800 px-4 py-2 font-semibold text-white hover:bg-teal-900 disabled:opacity-50';
export const enlace = 'min-h-11 inline-flex items-center gap-2 font-semibold text-teal-800 underline underline-offset-4 hover:text-teal-950 disabled:text-slate-400';
export const tarjeta = 'rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7';

export function fecha(valor) {
    return new Date(valor).toLocaleString('es-BO', {
        timeZone: 'America/La_Paz', dateStyle: 'medium', timeStyle: 'medium'
    });
}

export async function ejecutar(accion, datos) {
    try {
        return await accion(datos);
    } catch {
        return { ok: false, status: 503 };
    }
}

export function avisarCierre() {
    if ('BroadcastChannel' in window) {
        const canal = new BroadcastChannel('admicash-sesion');
        canal.postMessage('cerrada');
        canal.close();
    }
}
