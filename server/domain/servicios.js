const { bolivianosACentavos, centavosABolivianos, sumarCentavos, restarCentavos } = require('../../lib/dinero');

const calendario = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit'
});

function invalido(mensaje) {
    throw Object.assign(new Error(mensaje), { status: 400 });
}

function validarMes(mes) {
    if (typeof mes !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(mes)) {
        invalido('Selecciona un mes válido.');
    }
    return mes;
}

function validarCampos(datos, campos) {
    if (!datos || typeof datos !== 'object' || Object.getPrototypeOf(datos) !== Object.prototype ||
        Object.keys(datos).some(campo => !campos.includes(campo))) invalido('Datos de servicio inválidos.');
}

function mesConsulta(datos, ahora = new Date()) {
    validarCampos(datos, ['mes']);
    return validarMes(datos.mes === undefined ? calendario.format(ahora) : datos.mes);
}

function prepararServicio(datos) {
    validarCampos(datos, ['mes', 'nombre', 'tipo', 'importe', 'version', 'enCaja']);
    const { mes, tipo, importe, version, enCaja = false } = datos;
    validarMes(mes);
    const nombre = typeof datos.nombre === 'string' ? datos.nombre.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
    if (!nombre || nombre.length > 80 || /[\x00-\x1f]/.test(nombre)) invalido('Escribe un nombre de hasta 80 caracteres.');
    if (!Number.isInteger(version) || version < 0 || version > 2147483647) invalido('Versión de servicio inválida.');
    if (!['fijo', 'variable', 'pausado'].includes(tipo) || (tipo === 'pausado' && !version)) {
        invalido('Selecciona un tipo de costo válido.');
    }
    let centavos = null;
    if (importe !== null) {
        try {
            centavos = bolivianosACentavos(importe, { permitirComa: true });
        } catch {
            invalido('Ingresa un importe en Bs, sin negativos ni fracciones de centavo.');
        }
    }
    if (tipo === 'fijo' && !centavos) invalido('El costo fijo debe ser mayor que cero.');
    if (tipo === 'pausado' && centavos !== null) invalido('Un servicio pausado no lleva importe.');
    if (typeof enCaja !== 'boolean' || (enCaja && centavos === null)) invalido('Revisa el gasto de caja.');
    return { mes, nombre, tipo, centavos, version, enCaja };
}

function resumirServicios(mes, filas) {
    const sumas = { fijo: 0, variable: 0 };
    let pendientes = 0;
    let enCaja = 0;
    const servicios = filas.map(fila => {
        const { nombre, tipo, desde, id } = fila;
        // Se hereda la tarifa fija. El consumo y el pago pertenecen a un solo mes.
        const registrado = fila.centavos !== null && (tipo === 'fijo' || desde === mes);
        const importe = registrado ? Number(fila.centavos) : null;
        const incluido = desde === mes && fila.en_caja;
        if (registrado) {
            sumas[tipo] = sumarCentavos(sumas[tipo], importe);
            if (incluido) enCaja = sumarCentavos(enCaja, importe);
        } else if (tipo === 'variable') pendientes++;
        return { nombre, tipo, desde, version: id, enCaja: incluido,
            importe: registrado ? centavosABolivianos(importe) : null };
    });
    const total = sumarCentavos(sumas.fijo, sumas.variable);
    return {
        mes, servicios, pendientes, fijos: centavosABolivianos(sumas.fijo),
        variables: centavosABolivianos(sumas.variable), total: centavosABolivianos(total),
        enCaja: centavosABolivianos(enCaja), adicionales: centavosABolivianos(restarCentavos(total, enCaja))
    };
}

// Las estimaciones solo sirven para planificar. Nunca modifican total, enCaja
// ni adicionales, que corresponden exclusivamente a importes registrados.
function proyectarServicios(mes, filas, unidades) {
    const resumen = resumirServicios(mes, filas);
    let estimado = 0;
    let sinHistorial = 0;
    resumen.servicios.forEach((servicio, i) => {
        if (servicio.tipo !== 'variable' || servicio.importe !== null) return;
        const { promedio, muestras } = filas[i];
        if (!muestras) {
            sinHistorial++;
            return;
        }
        servicio.estimacion = centavosABolivianos(Number(promedio));
        servicio.muestras = muestras;
        estimado = sumarCentavos(estimado, Number(promedio));
    });
    const previsto = sumarCentavos(bolivianosACentavos(resumen.total), estimado);
    return { ...resumen, unidades, sinHistorial, previsto: centavosABolivianos(previsto) };
}

module.exports = { mesConsulta, prepararServicio, resumirServicios, proyectarServicios };
