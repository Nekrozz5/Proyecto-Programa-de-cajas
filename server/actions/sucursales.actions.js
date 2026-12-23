'use server';

import wrapper from './_wrapper.js';
import sucursales from '../repositories/sucursales.repo.js';
import cajas from '../repositories/cajas.repo.js';
import reportes from '../repositories/reportes.repo.js';

const { ejecutarAction } = wrapper;
const { crearSede, cambiarAcceso, desactivarSede, denegar, sedeActual,
    directorioSedes } = sucursales;
const { obtenerCajasFisicas } = cajas;
const { resumenSedes } = reportes;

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
        return { sedeId: usuario.sedeId, nombre: sede.nombre, usuario, estaciones: await obtenerCajasFisicas(true) };
    }, { porSede: true });
}

async function panelSedesAction() {
    return ejecutarAction(['admin', 'propietario'], async usuario => ({
        usuario, ...await directorioSedes(), estaciones: await obtenerCajasFisicas(true)
    }), { porSede: true });
}

async function resumenSedesAction(datos = {}) {
    return ejecutarAction(['admin', 'propietario'], async () => {
        if (!datos || typeof datos !== 'object' || Array.isArray(datos) ||
            Object.keys(datos).some(k => !['sedes', 'desde', 'hasta'].includes(k))) throw denegar();
        return resumenSedes(datos);
    }, { porSede: true });
}

export { crearSedeAction, cambiarAccesoSedeAction, desactivarSedeAction, consultarSedeAction,
    resumenSedesAction, panelSedesAction };
