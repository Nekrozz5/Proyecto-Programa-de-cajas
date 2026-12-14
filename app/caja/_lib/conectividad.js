'use client';

export async function verificarConexion() {
    try {
        const respuesta = await fetch('/api/health', {
            method: 'GET',
            cache: 'no-store',
            signal: AbortSignal.timeout(5000)
        });
        return respuesta.ok;
    } catch {
        return false;
    }
}
