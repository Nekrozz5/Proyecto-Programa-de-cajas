const { camposExactos, identificar } = require('./alta');

const pasos = Object.freeze(['identidad', 'operacion', 'caja', 'usuarios', 'terminal', 'catalogo', 'finalizar']);

const modalidades = Object.freeze({
    no_perecedero: { nombre: 'Venta de Artículos No Perecederos', vencimiento: false, recetas: false },
    perecedero: { nombre: 'Venta de Productos con Fecha de Vencimiento', vencimiento: true, recetas: false },
    ensamblaje_no_perecedero: { nombre: 'Producción / Ensamblaje con Materiales No Perecederos', vencimiento: false, recetas: true },
    elaboracion_perecedera: { nombre: 'Elaboración con Recetas e Insumos Perecederos', vencimiento: true, recetas: true }
});

const camposPorDecision = {
    identidad: { conservar: [], definir: ['nombre'] },
    operacion: { conservar: [], definir: ['modalidad', 'delivery'] },
    caja: { conservar: [], crear: ['nombre'] },
    usuarios: { omitir: [], crear: ['nombre', 'rol', 'pin'] },
    terminal: { conservar: [], omitir: [], emparejar: ['nombre', 'clavePublica', 'firma'] },
    catalogo: { omitir: [], cargar_muestra: [] },
    finalizar: { confirmar: [] }
};

function textoValido(valor, maximo, minimo = 1) {
    return typeof valor === 'string' && valor.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(valor)
        && valor.trim().length >= minimo && valor.trim().length <= maximo;
}

function interpretarPaso(datos) {
    if (!camposExactos(datos, ['paso', 'operacionId', 'datos']) || !pasos.includes(datos.paso)) return null;
    const id = identificar({ operacionId: datos.operacionId, csrf: null });
    const { paso, datos: entrada } = datos;
    const decisiones = camposPorDecision[paso];
    if (!id || typeof entrada?.decision !== 'string' || !Object.hasOwn(decisiones, entrada.decision)
        || !camposExactos(entrada, ['decision', ...decisiones[entrada.decision]])) return null;
    const { decision, nombre, modalidad, delivery, pin, rol, clavePublica, firma } = entrada;
    if (decisiones[decision].includes('nombre') && !textoValido(nombre, 100, paso === 'caja' ? 2 : 1)) return null;
    if (paso === 'operacion' && decision === 'definir'
        && (typeof modalidad !== 'string' || !Object.hasOwn(modalidades, modalidad) || typeof delivery !== 'boolean')) return null;
    if (paso === 'usuarios' && decision === 'crear'
        && (!['admin', 'user'].includes(rol) || !textoValido(pin, 72))) return null;
    if (paso === 'terminal' && decision === 'emparejar'
        && (typeof clavePublica !== 'string' || clavePublica.length > 4096
            || typeof firma !== 'string' || firma.length > 8192)) return null;
    return { ...id, paso, datos: { ...entrada, ...(nombre !== undefined && { nombre: nombre.trim() }) } };
}

module.exports = { pasos, modalidades, interpretarPaso };
