const PREFIJO = 'pos:favoritos:v1:';
const UUID_TENANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizarIdFavorito(valor) {
    if (typeof valor === 'string' && /^[1-9]\d*$/.test(valor)) return valor;
    return Number.isSafeInteger(valor) && valor > 0 ? String(valor) : null;
}

export function claveFavoritosPos(usuario) {
    const operador = normalizarIdFavorito(usuario?.id);
    if (typeof usuario?.tenantId !== 'string' || !UUID_TENANT.test(usuario.tenantId) || !operador) return null;
    return `${PREFIJO}${usuario.tenantId.toLowerCase()}:${operador}`;
}

export function leerFavoritos(clave) {
    const contenido = window.localStorage.getItem(clave);
    try {
        const ids = JSON.parse(contenido);
        return Array.isArray(ids) ? [...new Set(ids.map(normalizarIdFavorito).filter(Boolean))] : [];
    } catch (error) {
        if (error instanceof SyntaxError) return [];
        throw error;
    }
}

export function guardarFavoritos(clave, ids) {
    window.localStorage.setItem(clave, JSON.stringify(ids));
}
