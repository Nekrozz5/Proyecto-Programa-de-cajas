/**
 * server/repositories/configuracion.repo.js
 * Repositorio para la configuración del negocio y régimen tributario.
 * Gestiona la tabla singleton `configuracion_negocio`.
 */

const { runQuery, getQuery, enTransaccion, redondear2, numeroNoNegativo } = require('./db');
const { obtenerUsuarioPorId, esRolAdministrativo } = require('./auth.repo');
const { normalizarRegimen } = require('../domain/fiscal');
const {
    obtenerConfiguracionSmtp,
    guardarConfiguracionSmtp,
    listarDestinatariosNotificaciones,
    crearDestinatarioPendiente,
    validarCodigoDestinatario,
    eliminarDestinatario
} = require('./notificaciones.repo');

/**
 * Determina si el negocio completó su configuración inicial.
 * Se mantiene como función pura para poder usarla en API, UI y simulaciones
 * sin abrir otra conexión ni duplicar la regla de negocio.
 */
function sistemaEstaInstalado(configuracion) {
    return Boolean(configuracion && Number(configuracion.configurado) === 1);
}

const CONSULTA_CONFIGURACION = 'SELECT * FROM configuracion_negocio WHERE id = 1';

function errorMarca(mensaje) {
    return Object.assign(new Error(mensaje), { status: 400 });
}

function normalizarColor(valor, predeterminado, campo) {
    if (valor === undefined) return null;
    if (valor === null || (typeof valor === 'string' && !valor.trim())) return predeterminado;
    const color = typeof valor === 'string' ? valor.trim().toUpperCase() : '';
    if (!/^#[0-9A-F]{6}$/.test(color)) {
        throw errorMarca(`${campo} debe ser un color hexadecimal de 6 dígitos.`);
    }
    return color;
}

function normalizarLogoUrl(valor) {
    if (valor === undefined) return null;
    if (valor === null || (typeof valor === 'string' && !valor.trim())) return '';
    // La vista previa y los encabezados aplican la misma política en app/admin/_lib/marca.js.
    const logo = typeof valor === 'string' ? valor.trim() : '';
    let url;
    try {
        url = new URL(logo);
    } catch {
        throw errorMarca('La URL del logo no es válida.');
    }
    const dominio = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/;
    if (!/^https:\/\/[^/?#:@]+(?:[/?#]|$)/i.test(logo) || /[\s\x00-\x1f\x7f\\<>"']/.test(logo)
        || !dominio.test(url.hostname) || /\.(?:localhost|local|internal|lan|home|arpa)$/.test(url.hostname)
        || url.href.length > 500) {
        throw errorMarca('La URL del logo debe usar HTTPS con un dominio público, sin credenciales ni puerto y con un máximo de 500 caracteres.');
    }
    return url.href;
}

function obtenerBranding(config) {
    const campo = (camel, snake) => config[camel] === undefined ? config[snake] : config[camel];
    const tema = campo('temaVisual', 'tema_visual');
    return {
        nombreCorto: config.nombreCorto !== undefined
            ? String(config.nombreCorto).trim().slice(0, 80)
            : (config.nombre_corto !== undefined ? String(config.nombre_corto).trim().slice(0, 80) : null),
        logoUrl: normalizarLogoUrl(campo('logoUrl', 'logo_url')),
        colorPrimario: normalizarColor(campo('colorPrimario', 'color_primario'), '#0284C7', 'El color primario'),
        colorSecundario: normalizarColor(campo('colorSecundario', 'color_secundario'), '#0F172A', 'El color secundario'),
        temaVisual: tema === undefined ? null : (['claro', 'oscuro', 'sistema'].includes(tema) ? tema : 'claro')
    };
}

async function inicializarConfiguracion() {
    await runQuery(
        `INSERT INTO configuracion_negocio (id, nombre_negocio, modalidad_nombre, usa_vencimiento, usa_recetas_ensamblaje, habilita_apps_comida, habilita_delivery, configurado)
         VALUES (1, 'Mi Negocio', 'Elaboración con Insumos', 0, 0, 0, 0, 1)
         ON CONFLICT (id) DO NOTHING`
    );
}

async function obtenerConfiguracionNegocio() {
    const config = await getQuery(CONSULTA_CONFIGURACION);
    if (config) return config;

    const inicializar = async () => {
        await inicializarConfiguracion();
        return getQuery(CONSULTA_CONFIGURACION);
    };
    return enTransaccion(inicializar);
}

async function actualizarConfiguracionSingleton(sql, parametros, actorId = null) {
    return enTransaccion(async () => {
        await inicializarConfiguracion();
        if (actorId) await runQuery(`SELECT set_config('app.actor_id', $1, true)`, [String(actorId)]);
        await runQuery(sql, parametros);
        return getQuery(CONSULTA_CONFIGURACION);
    });
}

async function guardarConfiguracionNegocio(adminId, config) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || (ejecutor.rol !== 'developer' && ejecutor.rol !== 'propietario')) {
        throw new Error('Permiso denegado: solo el rol Developer o Propietario(a) puede modificar la modalidad del negocio.');
    }

    const regimen = normalizarRegimen(config.regimenTributario);
    const ivaPorc = config.ivaPorcentaje !== undefined ? redondear2(numeroNoNegativo(config.ivaPorcentaje, 'El porcentaje de IVA')) : 13;
    const itPorc = config.itPorcentaje !== undefined ? redondear2(numeroNoNegativo(config.itPorcentaje, 'El porcentaje de IT')) : 3;
    const itBase = config.itBase === 'solo_facturadas' ? 'solo_facturadas' : (config.itBase === 'todas_las_ventas' ? 'todas_las_ventas' : null);
    const emiteFacturaFinal = regimen === 'simplificado_control_interno'
        ? 0
        : (config.emiteFactura !== undefined ? (config.emiteFactura ? 1 : 0) : null);
    const habilitaDeliveryVal = config.habilitaDelivery !== undefined
        ? (config.habilitaDelivery ? 1 : 0)
        : (config.habilita_delivery !== undefined ? (config.habilita_delivery ? 1 : 0) : null);
    const branding = obtenerBranding(config);

    return actualizarConfiguracionSingleton(
        `UPDATE configuracion_negocio
         SET nombre_negocio = $1,
             modalidad_nombre = $2,
             usa_vencimiento = $3,
             usa_recetas_ensamblaje = $4,
             habilita_apps_comida = COALESCE($5, habilita_apps_comida, 0),
             habilita_delivery = COALESCE($6, habilita_delivery, 0),
             nombre_corto = COALESCE($7, nombre_corto, ''),
             logo_url = COALESCE($8, logo_url, ''),
             color_primario = COALESCE($9, color_primario),
             color_secundario = COALESCE($10, color_secundario),
             tema_visual = COALESCE($11, tema_visual),
             nit_negocio = COALESCE($12, nit_negocio, ''),
             regimen_tributario = COALESCE($13, regimen_tributario, 'simplificado_control_interno'),
             emite_factura = COALESCE($14, emite_factura, 0),
             iva_porcentaje = $15,
             it_porcentaje = $16,
             it_base = COALESCE($17, it_base, 'todas_las_ventas'),
             usa_respaldo_compras_egresos = COALESCE($18, usa_respaldo_compras_egresos, 1),
             configurado = 1
         WHERE id = 1`,
        [
            (config.nombreNegocio || 'Mi Negocio').trim(),
            config.modalidadNombre || 'Personalizado',
            config.usaVencimiento ? 1 : 0,
            config.usaRecetasEnsamblaje ? 1 : 0,
            config.habilitaAppsComida !== undefined ? (config.habilitaAppsComida ? 1 : 0) : null,
            habilitaDeliveryVal,
            branding.nombreCorto,
            branding.logoUrl,
            branding.colorPrimario,
            branding.colorSecundario,
            branding.temaVisual,
            config.nitNegocio !== undefined ? String(config.nitNegocio).trim() : null,
            config.regimenTributario !== undefined ? regimen : null,
            emiteFacturaFinal,
            ivaPorc,
            itPorc,
            itBase,
            config.usaRespaldoComprasEgresos !== undefined ? (config.usaRespaldoComprasEgresos ? 1 : 0) : null
        ], adminId
    );
}

async function actualizarConfiguracionNegocio(config, adminId = null) {
    if (adminId) {
        const ejecutor = await obtenerUsuarioPorId(adminId);
        if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
            throw new Error('Permiso denegado: rol no autorizado para actualizar la configuración.');
        }
    }

    const habilitaDeliveryVal = config.habilita_delivery !== undefined
        ? (config.habilita_delivery ? 1 : 0)
        : (config.habilitaDelivery !== undefined ? (config.habilitaDelivery ? 1 : 0) : null);

    const habilitaAppsComidaVal = config.habilita_apps_comida !== undefined
        ? (config.habilita_apps_comida ? 1 : 0)
        : (config.habilitaAppsComida !== undefined ? (config.habilitaAppsComida ? 1 : 0) : null);

    const nombreNegocio = config.nombre_negocio !== undefined
        ? String(config.nombre_negocio).trim()
        : (config.nombreNegocio !== undefined ? String(config.nombreNegocio).trim() : null);

    const modalidadNombre = config.modalidad_nombre !== undefined
        ? config.modalidad_nombre
        : (config.modalidadNombre !== undefined ? config.modalidadNombre : null);

    const usaVencimiento = config.usa_vencimiento !== undefined
        ? (config.usa_vencimiento ? 1 : 0)
        : (config.usaVencimiento !== undefined ? (config.usaVencimiento ? 1 : 0) : null);

    const usaRecetas = config.usa_recetas_ensamblaje !== undefined
        ? (config.usa_recetas_ensamblaje ? 1 : 0)
        : (config.usaRecetasEnsamblaje !== undefined ? (config.usaRecetasEnsamblaje ? 1 : 0) : null);

    const nitNegocio = config.nit_negocio !== undefined
        ? String(config.nit_negocio).trim()
        : (config.nitNegocio !== undefined ? String(config.nitNegocio).trim() : null);
    const branding = obtenerBranding(config);

    return actualizarConfiguracionSingleton(
        `UPDATE configuracion_negocio
         SET nombre_negocio = COALESCE($1, nombre_negocio),
             modalidad_nombre = COALESCE($2, modalidad_nombre),
             usa_vencimiento = COALESCE($3, usa_vencimiento),
             usa_recetas_ensamblaje = COALESCE($4, usa_recetas_ensamblaje),
             habilita_apps_comida = COALESCE($5, habilita_apps_comida),
             habilita_delivery = COALESCE($6, habilita_delivery),
             nit_negocio = COALESCE($7, nit_negocio),
             nombre_corto = COALESCE($8, nombre_corto),
             logo_url = COALESCE($9, logo_url),
             color_primario = COALESCE($10, color_primario),
             color_secundario = COALESCE($11, color_secundario),
             tema_visual = COALESCE($12, tema_visual)
         WHERE id = 1`,
        [
            nombreNegocio,
            modalidadNombre,
            usaVencimiento,
            usaRecetas,
            habilitaAppsComidaVal,
            habilitaDeliveryVal,
            nitNegocio,
            branding.nombreCorto,
            branding.logoUrl,
            branding.colorPrimario,
            branding.colorSecundario,
            branding.temaVisual
        ], adminId
    );

}

async function guardarConfiguracionContable(adminId, config) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) {
        throw new Error('Permiso denegado: solo un Administrador o Propietario(a) puede modificar la configuración contable.');
    }

    const regimen = normalizarRegimen(config.regimenTributario);
    const emiteFactura = regimen === 'simplificado_control_interno'
        ? 0
        : (config.emiteFactura !== undefined ? (config.emiteFactura ? 1 : 0) : 1);
    const ivaPorc = config.ivaPorcentaje !== undefined ? redondear2(numeroNoNegativo(config.ivaPorcentaje, 'El porcentaje de IVA')) : 13;
    const itPorc = config.itPorcentaje !== undefined ? redondear2(numeroNoNegativo(config.itPorcentaje, 'El porcentaje de IT')) : 3;
    const itBase = config.itBase === 'solo_facturadas' ? 'solo_facturadas' : 'todas_las_ventas';
    const usaRespaldo = config.usaRespaldoComprasEgresos !== undefined ? (config.usaRespaldoComprasEgresos ? 1 : 0) : 1;

    return actualizarConfiguracionSingleton(
        `UPDATE configuracion_negocio
         SET nombre_negocio = COALESCE($1, nombre_negocio),
             nit_negocio = $2,
             regimen_tributario = $3,
             emite_factura = $4,
             iva_porcentaje = $5,
             it_porcentaje = $6,
             it_base = $7,
             usa_respaldo_compras_egresos = $8,
             configurado = 1
         WHERE id = 1`,
        [
            config.nombreNegocio ? String(config.nombreNegocio).trim() : null,
            String(config.nitNegocio || '').trim(),
            regimen,
            emiteFactura,
            ivaPorc,
            itPorc,
            itBase,
            usaRespaldo
        ], adminId
    );
}

async function guardarConfiguracionProveedorFiscal(adminId, config) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !['propietario', 'developer'].includes(ejecutor.rol)) {
        throw new Error('Solo el propietario puede configurar el proveedor fiscal.');
    }
    const habilitado = config.habilitado === true;
    const nit = String(config.nitNegocio || '').trim();
    const actividad = String(config.actividadEconomica || '').trim();
    const sucursal = Number(config.sucursal);
    const punto = Number(config.puntoVenta);
    if (habilitado && (!/^\d{5,15}$/.test(nit) || !/^\d{4,12}$/.test(actividad)
        || !config.modalidadAutorizada || !Number.isSafeInteger(sucursal) || sucursal < 0
        || !Number.isSafeInteger(punto) || punto < 0)) {
        throw new Error('Complete NIT, actividad SIN, sucursal, punto de venta y autorización de modalidad.');
    }
    const actual = await obtenerConfiguracionNegocio();
    if (habilitado && (actual.regimen_tributario !== 'regimen_general' || Number(actual.emite_factura) !== 1)) {
        throw new Error('El proveedor fiscal solo puede habilitarse en Régimen General con facturación.');
    }
    if (habilitado && actual.nit_negocio !== nit) throw new Error('El NIT debe coincidir con la configuración contable.');
    return actualizarConfiguracionSingleton(
        `UPDATE configuracion_negocio SET proveedor_fiscal = $1,
            proveedor_fiscal_habilitado = $2, modalidad_fiscal_autorizada = $3,
            actividad_economica_sin = $4, sucursal_fiscal = $5, punto_venta_fiscal = $6
         WHERE id = 1`,
        [habilitado ? 'facturabo' : null, habilitado, Boolean(config.modalidadAutorizada),
            actividad || null, Number.isSafeInteger(sucursal) ? sucursal : 0,
            Number.isSafeInteger(punto) ? punto : 0], adminId
    );
}

async function guardarCodigoFiscalProducto(adminId, datos) {
    const ejecutor = await obtenerUsuarioPorId(adminId);
    if (!ejecutor || !esRolAdministrativo(ejecutor.rol)) throw new Error('Permiso denegado.');
    const id = Number(datos.productoId);
    const codigo = String(datos.codigoProducto || '').trim();
    const codigoSin = Number(datos.codigoSin);
    const unidadSin = Number(datos.unidadSin);
    if (!Number.isSafeInteger(id) || id < 1 || !codigo || codigo.length > 80 ||
        !Number.isSafeInteger(codigoSin) || codigoSin < 1 || !Number.isSafeInteger(unidadSin) || unidadSin < 1) {
        throw new Error('Código de producto, código SIN y unidad SIN válidos son obligatorios.');
    }
    return enTransaccion(async () => {
        const producto = await getQuery(`UPDATE productos SET codigo_producto_fiscal = $2,
            codigo_sin = $3, unidad_medida_sin = $4 WHERE id = $1 RETURNING id, nombre`,
        [id, codigo, codigoSin, unidadSin]);
        if (!producto) throw new Error('Producto no encontrado.');
        return producto;
    });
}

module.exports = {
    sistemaEstaInstalado,
    obtenerConfiguracionNegocio,
    guardarConfiguracionNegocio,
    actualizarConfiguracionNegocio,
    guardarConfiguracionContable,
    guardarConfiguracionProveedorFiscal,
    guardarCodigoFiscalProducto,
    obtenerConfiguracionSmtp,
    guardarConfiguracionSmtp,
    listarDestinatariosNotificaciones,
    crearDestinatarioPendiente,
    validarCodigoDestinatario,
    eliminarDestinatario
};
