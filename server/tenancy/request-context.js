const { NextResponse } = require('next/server');
const { ErrorEntrada, clasificarHost, exigirOrigen, esRutaPlataforma, rutaPeticion } = require('./host-plataforma');
const { hayConflictoPanel } = require('./tenant-registry');
const {
    obtenerContextoTenantDesdeRequest,
    ejecutarConContextoTenant
} = require('./tenant-context');

// Página, API y acción deben entregar las cabeceras del servidor y el método real
// (POST para acciones). Este control de entrada no concede identidad ni permisos.
async function exigirEntradaPlataforma(request) {
    const entrada = clasificarHost(request.headers);
    const ruta = rutaPeticion(request);
    if (!entrada.panel || (ruta && ruta !== '/' && !esRutaPlataforma(ruta))) throw new ErrorEntrada(404);
    exigirOrigen(request, entrada);
    try {
        if (await hayConflictoPanel() === false) return { origen: entrada.origen };
    } catch {
        // Un control inaccesible tampoco acredita que el nombre esté libre.
    }
    throw new ErrorEntrada(503, 'Servicio no disponible.');
}

/** Ejecuta toda la lógica de una Route Handler dentro del tenant resuelto. */
async function ejecutarRequestEnTenant(request, fn) {
    try {
        const contexto = await obtenerContextoTenantDesdeRequest(request);
        return await ejecutarConContextoTenant(contexto, () => fn(contexto));
    } catch (error) {
        const status = error instanceof ErrorEntrada || (error?.status >= 400 && error?.status < 500)
            ? error.status : 500;
        return NextResponse.json(
            { ok: false, error: status === 500 ? 'Error interno del servidor.' : error.message },
            {
                status,
                headers: {
                    'Cache-Control': 'private, no-store, no-cache, must-revalidate, proxy-revalidate',
                    'Pragma': 'no-cache',
                    'Expires': '0'
                }
            }
        );
    }
}

module.exports = { ejecutarRequestEnTenant, exigirEntradaPlataforma };
