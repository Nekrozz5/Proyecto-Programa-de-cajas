export const MARCA_PREDETERMINADA = {
    logo_url: '',
    color_primario: '#0284C7',
    color_secundario: '#0F172A'
};

// Comprueba también valores históricos antes de que el navegador solicite el recurso.
export function urlLogoPermitida(valor) {
    const logo = typeof valor === 'string' ? valor.trim() : '';
    let url;
    try {
        url = new URL(logo);
    } catch {
        return '';
    }
    const dominio = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/;
    if (!/^https:\/\/[^/?#:@]+(?:[/?#]|$)/i.test(logo) || /[\s\x00-\x1f\x7f\\<>"']/.test(logo)
        || !url || !dominio.test(url.hostname) || /\.(?:localhost|local|internal|lan|home|arpa)$/.test(url.hostname)
        || url.href.length > 500) return '';
    return url.href;
}

function colorSeguro(valor, respaldo) {
    return typeof valor === 'string' && /^#[0-9a-f]{6}$/i.test(valor) ? valor.toUpperCase() : respaldo;
}

export function coloresMarca(config = {}) {
    return {
        color_primario: colorSeguro(config?.color_primario, MARCA_PREDETERMINADA.color_primario),
        color_secundario: colorSeguro(config?.color_secundario, MARCA_PREDETERMINADA.color_secundario)
    };
}

function luminancia(color) {
    const canales = color.slice(1).match(/../g).map(par => {
        const srgb = Number.parseInt(par, 16) / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
    return canales[0] * 0.2126 + canales[1] * 0.7152 + canales[2] * 0.0722;
}

export function contrasteInsuficiente(config) {
    const { color_primario, color_secundario } = coloresMarca(config);
    const primario = luminancia(color_primario);
    const secundario = luminancia(color_secundario);
    return (Math.max(primario, secundario) + 0.05) / (Math.min(primario, secundario) + 0.05) < 4.5;
}

function textoSobre(color) {
    const luz = luminancia(color) + 0.05;
    return luz / 0.05 >= 1.05 / luz ? '#000000' : '#FFFFFF';
}

export function estiloMarca(config) {
    const { color_primario, color_secundario } = coloresMarca(config);
    return {
        '--brand-primary': color_primario,
        '--brand-secondary': color_secundario,
        '--brand-on-primary': textoSobre(color_primario),
        '--brand-on-secondary': textoSobre(color_secundario)
    };
}
