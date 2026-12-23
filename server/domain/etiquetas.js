const { validarCodigoBarras, resolverLectura } = require('./barras');
const { bolivianosACentavos } = require('../../lib/dinero');

const MAX_COPIAS = 1000;
const LONGITUD_COMERCIAL = Object.freeze({ EAN8: 8, UPCA: 12, EAN13: 13 });

function errorEtiqueta(status, mensaje) {
    return Object.assign(new Error(mensaje), { status });
}

function validarSimbologia(simbologia) {
    if (typeof simbologia !== 'string' || (simbologia !== 'CODE128' && !Object.hasOwn(LONGITUD_COMERCIAL, simbologia))) {
        throw errorEtiqueta(400, 'Simbología de etiqueta no admitida.');
    }
}

function validarCodigoEtiqueta(codigo, simbologia) {
    validarSimbologia(simbologia);
    validarCodigoBarras(codigo);
    if (simbologia === 'CODE128') return codigo;

    if (!/^\d+$/.test(codigo) || codigo.length !== LONGITUD_COMERCIAL[simbologia]) {
        throw errorEtiqueta(400, `El código ${simbologia} debe contener ${LONGITUD_COMERCIAL[simbologia]} dígitos.`);
    }

    let suma = 0;
    for (let i = codigo.length - 2, peso = 3; i >= 0; i--, peso = 4 - peso) {
        suma += Number(codigo[i]) * peso;
    }
    if (Number(codigo.at(-1)) !== (10 - suma % 10) % 10) {
        throw errorEtiqueta(400, 'Dígito de control comercial inválido.');
    }
    return codigo;
}

function idProducto(valor, status = 400) {
    const texto = typeof valor === 'number' && Number.isSafeInteger(valor) ? String(valor) : valor;
    if (typeof texto !== 'string' || !/^[1-9]\d{0,18}$/.test(texto) || BigInt(texto) > 9223372036854775807n) {
        throw errorEtiqueta(status, 'ID de producto inválido.');
    }
    return texto;
}

// El prefijo distingue los candidatos locales de los identificadores comerciales numéricos.
// La reserva definitiva solo puede realizarse en la base, bajo una restricción única.
function proponerCodigoInterno(productoId, reservados) {
    const base = `POS-${productoId}`;
    let codigo = base;
    for (let sufijo = 1; reservados.has(codigo); sufijo++) {
        codigo = `${base}-${sufijo}`;
    }
    return codigo;
}

function normalizarSolicitud(solicitud) {
    const { productos, incluirPrecio = false } = solicitud || {};
    if (!Array.isArray(productos) || !productos.length || productos.length > MAX_COPIAS || typeof incluirPrecio !== 'boolean') {
        throw errorEtiqueta(400, 'Selecciona productos y una opción de precio válida.');
    }
    const seleccionados = new Set();
    let totalCopias = 0;
    const items = Array.from(productos, item => {
        const { productoId, copias, simbologia = 'CODE128', generarCodigo = false } = item || {};
        const id = idProducto(productoId);
        if (seleccionados.has(id)) throw errorEtiqueta(400, 'Producto repetido en la selección.');
        seleccionados.add(id);
        if (!Number.isInteger(copias) || copias < 1 || copias > MAX_COPIAS || typeof generarCodigo !== 'boolean') {
            throw errorEtiqueta(400, 'La cantidad de copias o la opción de generación es inválida.');
        }
        totalCopias += copias;
        if (totalCopias > MAX_COPIAS) throw errorEtiqueta(400, `El lote admite hasta ${MAX_COPIAS} copias.`);
        validarSimbologia(simbologia);
        return { productoId: id, copias, simbologia, generarCodigo };
    });
    return { productos: items, incluirPrecio, totalCopias };
}

// El catálogo debe ser una instantánea del servidor del negocio, incluidas las bajas.
// Las asignaciones pendientes son solo propuestas. Hasta confirmarlas no hay etiquetas imprimibles.
function planificarEtiquetas(solicitud, catalogo) {
    const { productos, incluirPrecio, totalCopias } = normalizarSolicitud(solicitud);
    if (!Array.isArray(catalogo)) throw errorEtiqueta(503, 'Catálogo de códigos no disponible.');

    const porId = new Map();
    const porCodigo = new Map();
    for (const producto of catalogo) {
        if (!producto || (producto.codigo_barras !== null && typeof producto.codigo_barras !== 'string')) {
            throw errorEtiqueta(503, 'Catálogo de códigos no disponible.');
        }
        const id = idProducto(producto.id, 503);
        if (porId.has(id)) throw errorEtiqueta(503, 'Catálogo de productos inconsistente.');
        porId.set(id, producto);
        if (producto.codigo_barras !== null) {
            const coincidencias = porCodigo.get(producto.codigo_barras) || [];
            coincidencias.push(producto);
            porCodigo.set(producto.codigo_barras, coincidencias);
        }
    }
    const reservados = new Set(porCodigo.keys());

    const etiquetas = [];
    const asignacionesPendientes = [];
    for (const { productoId: id, copias, simbologia, generarCodigo } of productos) {
        const producto = porId.get(id);
        if (!producto) throw errorEtiqueta(404, 'Producto no encontrado.');
        if (producto.activo !== 1 || producto.esta_vigente === false) {
            throw errorEtiqueta(409, `El producto #${id} está inactivo o fuera de vigencia.`);
        }
        if (producto.disponible === false) {
            throw errorEtiqueta(409, `El producto #${id} no está disponible para la lectura en caja.`);
        }
        if (producto.esta_vigente !== true || typeof producto.tiene_modificadores !== 'boolean' ||
            typeof producto.nombre !== 'string' || !producto.nombre.trim()) {
            throw errorEtiqueta(503, 'Catálogo de productos inconsistente.');
        }
        let precioCentavos = null;
        if (incluirPrecio) {
            try {
                precioCentavos = bolivianosACentavos(producto.precio);
            } catch {
                throw errorEtiqueta(409, 'El precio del catálogo no se puede expresar en centavos.');
            }
        }

        const codigo = producto.codigo_barras;
        if (codigo === null) {
            if (!generarCodigo) throw errorEtiqueta(409, `El producto #${id} no tiene código asignado. Actualiza el catálogo y vuelve a seleccionarlo.`);
            if (simbologia !== 'CODE128') throw errorEtiqueta(400, 'La generación interna requiere CODE128.');
            const candidato = proponerCodigoInterno(id, reservados);
            reservados.add(candidato);
            asignacionesPendientes.push({ productoId: id, codigoBarras: candidato });
            continue;
        }

        validarCodigoEtiqueta(codigo, simbologia);
        const lectura = resolverLectura(codigo, porCodigo.get(codigo));
        if (lectura.estado === 'duplicado') throw errorEtiqueta(409, 'El código está asignado a más de un producto.');
        if (!['agregar', 'seleccionar_opciones'].includes(lectura.estado) || idProducto(lectura.productoId) !== id) {
            throw errorEtiqueta(503, 'El código no se puede resolver en el catálogo.');
        }
        etiquetas.push({ productoId: id, nombre: producto.nombre, codigoBarras: codigo, simbologia, copias, precioCentavos });
    }

    if (asignacionesPendientes.length) {
        return { estado: 'requiere_asignacion', totalCopias, etiquetas: [], asignacionesPendientes };
    }
    return { estado: 'listas', totalCopias, etiquetas, asignacionesPendientes: [] };
}

module.exports = { validarCodigoEtiqueta, normalizarSolicitud, planificarEtiquetas };
