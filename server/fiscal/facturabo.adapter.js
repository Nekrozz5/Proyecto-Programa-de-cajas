/** Contrato HTTP de Factura.bo. No guarda ni registra la clave del negocio. */
function crearFacturaBo({ apiKey, entorno = 'sandbox', fetchImpl = fetch }) {
    if (!apiKey || typeof apiKey !== 'string') throw new Error('Falta la clave fiscal del negocio.');
    if (!['sandbox', 'produccion'].includes(entorno)) throw new Error('Entorno fiscal inválido.');
    const base = entorno === 'produccion' ? 'https://api.factura.bo' : 'https://apisandbox.factura.bo';

    async function solicitar(metodo, ruta, cuerpo, idempotencia) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetchImpl(`${base}${ruta}`, {
                method: metodo,
                headers: {
                    'X-API-KEY': apiKey,
                    'Content-Type': 'application/json',
                    ...(idempotencia ? { 'X-Idempotency-Key': idempotencia } : {})
                },
                body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
                signal: controller.signal,
                cache: 'no-store'
            });
            const data = await response.json().catch(() => null);
            return { http: response.status, ok: response.ok && data?.ok === true,
                rechazoExplicito: data?.ok === false, datos: data?.datos || null,
                error: String(data?.error?.message || data?.detail || data?.error || 'Respuesta fiscal inválida').slice(0, 500) };
        } finally {
            clearTimeout(timer);
        }
    }

    return {
        emitir: (factura, clave) => solicitar('POST', '/v1/facturas', factura, clave),
        consultar: (cuf) => solicitar('GET', `/v1/facturas/${encodeURIComponent(cuf)}`),
        consultarSiat: (cuf) => solicitar('GET', `/v1/facturas/${encodeURIComponent(cuf)}/estado-siat`),
        anular: (cuf, motivo, clave) => solicitar('POST', `/v1/facturas/${encodeURIComponent(cuf)}/anular`, { motivo }, clave),
        nota: (datos, clave, sector = 47) => solicitar('POST', sector === 24 ? '/v1/notas/fiscal' : '/v1/notas', datos, clave),
        historial: () => solicitar('GET', '/v1/facturas?limite=100'),
        cuenta: () => solicitar('GET', '/v1/cuenta')
    };
}

module.exports = { crearFacturaBo };
