'use client';

const NOMBRE_DB = 'pos-offline-v1';
const VERSION_DB = 1;
const VENTAS = 'ventas_pendientes';
const CATALOGO = 'catalogo_cache';

let promesaDB;

export function abrirDB() {
    if (typeof indexedDB === 'undefined') {
        return Promise.reject(new Error('IndexedDB no está disponible en este navegador.'));
    }
    if (!promesaDB) {
        promesaDB = new Promise((resolve, reject) => {
            const solicitud = indexedDB.open(NOMBRE_DB, VERSION_DB);
            solicitud.onupgradeneeded = () => {
                const db = solicitud.result;
                if (!db.objectStoreNames.contains(VENTAS)) {
                    const ventas = db.createObjectStore(VENTAS, { keyPath: 'claveVenta' });
                    ventas.createIndex('tenantId', 'tenantId');
                }
                if (!db.objectStoreNames.contains(CATALOGO)) {
                    db.createObjectStore(CATALOGO, { keyPath: 'tenantId' });
                }
            };
            solicitud.onsuccess = () => {
                const db = solicitud.result;
                db.onversionchange = () => {
                    db.close();
                    promesaDB = null;
                };
                resolve(db);
            };
            solicitud.onerror = () => reject(solicitud.error);
            solicitud.onblocked = () => reject(new Error('Cierra otras pestañas del POS para actualizar la base local.'));
        }).catch((error) => {
            promesaDB = null;
            throw error;
        });
    }
    return promesaDB;
}

async function operar(store, modo, operacion) {
    const db = await abrirDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, modo);
        const solicitud = operacion(tx.objectStore(store));
        let resultado;
        solicitud.onsuccess = () => { resultado = solicitud.result; };
        tx.oncomplete = () => resolve(resultado);
        tx.onerror = () => reject(tx.error || solicitud.error);
        tx.onabort = () => reject(tx.error || new Error('La operación local fue cancelada.'));
    });
}

function exigirTenant(tenantId) {
    if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw new Error('Se requiere un tenantId válido para guardar datos locales.');
    }
}

export async function guardarVentaPendiente(tenantId, payload) {
    exigirTenant(tenantId);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Se requiere el payload completo de la venta.');
    }
    const claveVenta = payload.claveVenta || crypto.randomUUID();
    const venta = {
        claveVenta,
        tenantId,
        usuarioId: payload.usuarioId ?? null,
        cajaId: payload.cajaId ?? null,
        timestamp: new Date().toISOString(),
        payload: { ...payload, claveVenta, origen_offline: true },
        estado: 'pendiente',
        errorMensaje: null
    };
    await operar(VENTAS, 'readwrite', (store) => store.add(venta));
    window.dispatchEvent(new CustomEvent('pos:ventas-pendientes', { detail: { tenantId } }));
    return claveVenta;
}

export async function listarVentasPendientes(tenantId) {
    exigirTenant(tenantId);
    const registros = await operar(VENTAS, 'readonly', (store) => store.index('tenantId').getAll(tenantId));
    return registros.filter((venta) => venta.estado === 'pendiente');
}

async function actualizarVenta(claveVenta, estado, errorMensaje) {
    const db = await abrirDB();
    let tenantId;
    await new Promise((resolve, reject) => {
        const tx = db.transaction(VENTAS, 'readwrite');
        const store = tx.objectStore(VENTAS);
        const solicitud = store.get(claveVenta);
        solicitud.onsuccess = () => {
            const venta = solicitud.result;
            if (!venta) {
                tx.abort();
                return;
            }
            tenantId = venta.tenantId;
            store.put({ ...venta, estado, errorMensaje });
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('La venta local no existe.'));
    });
    window.dispatchEvent(new CustomEvent('pos:ventas-pendientes', { detail: { tenantId } }));
}

export function marcarVentaSincronizada(claveVenta) {
    return actualizarVenta(claveVenta, 'sincronizada', null);
}

export function marcarVentaConError(claveVenta, mensaje) {
    return actualizarVenta(claveVenta, 'con_error', String(mensaje || 'Error desconocido'));
}

export async function contarVentasPendientes(tenantId) {
    return (await listarVentasPendientes(tenantId)).length;
}

export async function guardarCatalogoCache(tenantId, datos) {
    exigirTenant(tenantId);
    await operar(CATALOGO, 'readwrite', (store) => store.put({
        tenantId,
        productos: datos.productos || [],
        categorias: datos.categorias || [],
        configuracionNegocio: datos.configuracionNegocio || null,
        guardadoEn: new Date().toISOString()
    }));
}

export async function obtenerCatalogoCache(tenantId) {
    exigirTenant(tenantId);
    return (await operar(CATALOGO, 'readonly', (store) => store.get(tenantId))) || null;
}
