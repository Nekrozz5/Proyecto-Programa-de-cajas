'use server';

import wrapper from './_wrapper.js';
import sucursales from '../repositories/sucursales.repo.js';
import cajas from '../repositories/cajas.repo.js';
import reportes from '../repositories/reportes.repo.js';
import ventas from '../repositories/ventas.repo.js';

const { ejecutarAction } = wrapper;
const { crearSede, cambiarAcceso, desactivarSede, denegar, sedeActual,
    directorioSedes, pendientesAcreditados } = sucursales;
const { obtenerCajasFisicas } = cajas;
const { resumenSedes } = reportes;
const { registrarVentaCompleta } = ventas;

function gestionar(datos, campos, ejecutar) {
    return ejecutarAction(['propietario'], async () => {
        if (!datos || typeof datos !== 'object' || Array.isArray(datos) ||
            Object.keys(datos).some(k => !campos.includes(k))) throw denegar();
        return ejecutar(datos);
    }, { porSede: true });
}

async function crearSedeAction(datos) {
    return gestionar(datos, ['codigo', 'nombre', 'estacion'], crearSede);
}

async function cambiarAccesoSedeAction(datos) {
    return gestionar(datos, ['sedeId', 'usuarioId', 'activo', 'consolidar'], cambiarAcceso);
}

async function desactivarSedeAction(datos) {
    return gestionar(datos, ['sedeId'], desactivarSede);
}

async function consultarSedeAction(sedeId) {
    return ejecutarAction(['user', 'admin', 'propietario'], async usuario => {
        if (sedeId !== undefined && (!['string', 'number'].includes(typeof sedeId) ||
            String(usuario.sedeId) !== String(sedeId))) throw denegar();
        const sede = await sedeActual();
        return { sedeId: usuario.sedeId, nombre: sede.nombre, usuario, estaciones: await obtenerCajasFisicas(true),
            pendientes: sede.operativa ? await pendientesAcreditados() : [] };
    }, { porSede: true });
}

async function panelSedesAction() {
    return ejecutarAction(['admin', 'propietario'], async usuario => ({
        usuario, ...await directorioSedes(), estaciones: await obtenerCajasFisicas(true)
    }), { porSede: true });
}

async function recuperarPendienteAction(ticket) {
    return ejecutarAction(['user', 'admin', 'propietario'], async usuario => {
        const p = ticket?.payload;
        if (!p || Array.isArray(p) || p.origen_offline !== true || typeof p.claveVenta !== 'string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(p.claveVenta) || p.claveVenta !== ticket.claveVenta ||
            ticket.tenantId !== usuario.tenantId || typeof ticket.timestamp !== 'string' ||
            !Number.isFinite(Date.parse(ticket.timestamp)) ||
            p.usuario_id !== undefined || p.caja_id !== undefined ||
            p.opcionesExtra !== undefined || p.conFactura || p.tipoComprobante === 'factura' ||
            p.propina || p.autorizacionId || p.verificarCotizacion) throw denegar();
        const [origen] = await pendientesAcreditados(p.claveVenta);
        if (!origen || origen.claveVenta !== p.claveVenta) throw denegar();
        for (const fila of [ticket, p]) {
            if (String(fila.cajaId) !== origen.cajaId || String(fila.usuarioId) !== String(usuario.id) ||
                (fila.rol !== undefined && fila.rol !== usuario.rol) ||
                (fila.tenantId !== undefined && fila.tenantId !== usuario.tenantId) ||
                (fila.sedeId !== undefined && !(fila.sedeId === 'unica' && origen.sedeId === '1') &&
                    String(fila.sedeId) !== origen.sedeId) ||
                (fila.deviceId !== undefined && String(fila.deviceId) !== String(origen.deviceId)) ||
                (fila.cajaFisicaId !== undefined && String(fila.cajaFisicaId) !== origen.cajaFisicaId) ||
                (fila.apertura !== undefined && fila.apertura !== origen.apertura) ||
                (fila.created_at !== undefined && fila.created_at !== ticket.timestamp)) throw denegar();
        }
        // registrarVentaCompleta coteja la huella íntegra incluso si ya se confirmó.
        const venta = await registrarVentaCompleta({ ...p, ...origen, usuarioId: usuario.id,
            tenantId: usuario.tenantId, created_at: ticket.timestamp });
        return { claveVenta: venta.claveVenta, movimientoId: venta.movimientoId };
    }, { porSede: true });
}

async function resumenSedesAction(datos = {}) {
    return ejecutarAction(['admin', 'propietario'], async () => {
        if (!datos || typeof datos !== 'object' || Array.isArray(datos) ||
            Object.keys(datos).some(k => !['sedes', 'desde', 'hasta'].includes(k))) throw denegar();
        return resumenSedes(datos);
    }, { porSede: true });
}

export { crearSedeAction, cambiarAccesoSedeAction, desactivarSedeAction, consultarSedeAction,
    resumenSedesAction, panelSedesAction, recuperarPendienteAction };
