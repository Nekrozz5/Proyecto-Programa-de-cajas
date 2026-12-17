'use client';

import {
    ambitoEspera, buscarEvidencia, CAMPOS_AMBITO, comprobarCierre, consultarBorrador,
    resolverCambio, seleccionarBorradores
} from './ventas-en-espera.js';
import { listarVentas } from './offline-db.js';

const ALMACEN = 'borradores';
let pestanaId;

// Generar antes del primer intento y conservar el mismo ID si falta la respuesta.
export function nuevoIdBorrador() {
    return crypto.randomUUID();
}

// Cada documento obtiene su propio control, incluso al duplicar una pestaña.
export function idPestanaEspera() {
    return pestanaId ??= crypto.randomUUID();
}

function abrirEspera() {
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            reject(new Error('IndexedDB no está disponible para guardar borradores.'));
            return;
        }
        const solicitud = indexedDB.open('pos-espera-v1', 1);
        let bloqueada = false;
        solicitud.onupgradeneeded = () => {
            const store = solicitud.result.createObjectStore(ALMACEN, { keyPath: 'id' });
            store.createIndex('ambito', CAMPOS_AMBITO.map(campo => `ambito.${campo}`));
        };
        solicitud.onblocked = () => {
            bloqueada = true;
            reject(new Error('Cierra las otras pestañas del POS para actualizar los borradores.'));
        };
        solicitud.onerror = () => reject(solicitud.error);
        solicitud.onsuccess = () => {
            if (bloqueada) solicitud.result.close();
            else resolve(solicitud.result);
        };
    });
}

// La consulta y cualquier escritura derivada comparten la misma transacción.
// No hay esperas asíncronas entre la lectura de la revisión y el add/put.
async function transaccion(modo, consultar, decidir) {
    const db = await abrirEspera();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(ALMACEN, modo);
            const store = tx.objectStore(ALMACEN);
            let resultado;
            let fallo;
            tx.oncomplete = () => resolve(resultado);
            tx.onabort = () => reject(fallo || tx.error || new Error('Se canceló la operación de espera.'));
            const lectura = consultar(store);
            lectura.onsuccess = () => {
                try {
                    resultado = decidir(lectura.result, store);
                } catch (error) {
                    fallo = error;
                    tx.abort();
                }
            };
        });
    } finally {
        db.close();
    }
}

function porAmbito(ambito) {
    const clave = CAMPOS_AMBITO.map(campo => ambito[campo]);
    return store => store.index('ambito').getAll(clave);
}

export async function listarBorradores(identidad) {
    const origen = { ...identidad };
    return transaccion('readonly', porAmbito(ambitoEspera(origen)), filas => seleccionarBorradores(filas, origen));
}

export async function leerBorrador(identidad, id) {
    const origen = { ...identidad };
    ambitoEspera(origen);
    return transaccion('readonly', store => store.get(id), fila => consultarBorrador(fila, origen, id));
}

// guardar requiere { id, revision: 0, carrito, descuentoVenta }. Para actualizar
// o devolver, enviar la instantánea completa y la última revisión confirmada.
export async function cambiarBorrador(identidad, operacion) {
    const origen = { ...identidad };
    const ambito = ambitoEspera(origen);
    const cambio = { ...structuredClone(operacion), pestanaId: idPestanaEspera() };
    const alta = cambio.tipo === 'guardar';
    // El cierre solo se reserva cuando no hay pedidos activos. Una nueva
    // alta comprueba esa reserva en la misma transacción que decide el cupo.
    let cierre;
    const consulta = store => {
        if (!alta) return store.get(cambio.id);
        cierre = store.get(idCierre(ambito));
        return porAmbito(ambito)(store);
    };
    return transaccion('readwrite', consulta, (datos, store) => {
        if (cierre?.result) throw new Error('El turno está en proceso de cierre. Verifica la apertura.');
        const actual = alta ? datos.find(fila => fila.id === cambio.id) : datos;
        const activos = alta ? seleccionarBorradores(datos, origen).length +
            datos.filter(fila => fila.estado === 'en_revision').length : undefined;
        const siguiente = resolverCambio(actual, origen, cambio, Date.now(), activos);
        // add protege también una clave ocupada por otro ámbito o sin indexar.
        if (actual === undefined) store.add(siguiente);
        else if (actual !== siguiente) store.put(siguiente);
        return siguiente;
    });
}

export function resolverIntento(identidad, fila, evidencia) {
    return cambiarBorrador(identidad, {
        tipo: 'resolver', id: fila.id, revision: fila.revision,
        claveVenta: evidencia.claveVenta, movimientoId: evidencia.movimientoId
    });
}

export async function conciliarEspera(identidad, movimientos) {
    const ambito = ambitoEspera(identidad);
    // Tras una reapertura se pueden comprobar cobros del mismo turno y
    // titular. Nunca devolver pedidos ni claves de una apertura anterior.
    const prefijo = CAMPOS_AMBITO.slice(0, -1).map(campo => ambito[campo]);
    const rango = IDBKeyRange.bound([...prefijo, 0], [...prefijo, ambito.vecesReabierta]);
    const pendientes = await transaccion('readonly', store => store.index('ambito').getAll(rango), filas =>
        filas.filter(f => f.estado === 'en_revision'));
    const tickets = pendientes.some(f => f.intento.via === 'cola') ? await listarVentas(ambito.tenantId) : [];
    const revisar = [];
    for (const fila of pendientes) {
        const origen = { ...identidad, vecesReabierta: fila.ambito.vecesReabierta };
        if (!consultarBorrador(fila, origen, fila.id)) throw new Error('Hay un cobro en revisión con datos incompletos.');
        const evidencia = await buscarEvidencia(fila, movimientos, tickets);
        if (evidencia) await resolverIntento(origen, fila, evidencia);
        else if (origen.vecesReabierta === ambito.vecesReabierta) revisar.push(fila.intento.claveVenta);
    }
    return revisar;
}

function idCierre({ tenantId, cajaId, vecesReabierta }) {
    return 'cierre:' + JSON.stringify([tenantId, cajaId, vecesReabierta]);
}

// Una marca por apertura en el almacén existente, fuera del índice de
// borradores. También protege contra un alta retrasada después del cierre.
export async function conControlCierre(turno, verificar, cerrar) {
    const id = idCierre(turno);
    async function ejecutar(exclusivo) {
        await verificar();
        await transaccion('readwrite', store => store.getAll(), (filas, store) => {
            comprobarCierre(filas, turno);
            if (!exclusivo && filas.some(f => f.id === id)) {
                throw new Error('Hay un cierre sin confirmar. Verifica el turno en la terminal original.');
            }
            store.put({ id });
        });
        let confirmado = false;
        try {
            const respuesta = await cerrar();
            confirmado = respuesta?.ok === true;
            return respuesta;
        } finally {
            if (!confirmado) {
                // Ante pérdida de respuesta solo se permite volver a guardar
                // después de comprobar en el servidor la misma apertura.
                await verificar();
                await transaccion('readwrite', store => store.delete(id), () => {});
            }
        }
    }
    // Si se cerró la pestaña durante el envío, la siguiente adquiere el lock
    // y vuelve a verificar la apertura antes de poder repetir el cierre.
    if (navigator.locks) return navigator.locks.request(id, () => ejecutar(true));
    return ejecutar(false);
}
