'use client';

const NOMBRE_DB = 'pos-offline-v1';
const VERSION_DB = 1;
const VENTAS = 'ventas_pendientes';
const CATALOGO = 'catalogo_cache';

let promesaDB;
// Solo en memoria, por pestaña. ModalCobro y el sincronizador comparten
// la identidad verificada por CajaProvider, nunca la de otra ventana.
let ambitoCaja = null;

export function vincularCaja(origen) {
    ambitoCaja = origen;
    return () => { if (ambitoCaja === origen) ambitoCaja = null; };
}

export function sedeLocal(usuario) {
    if (usuario?.sedeId === undefined) return 'unica';
    if (!esId(usuario.sedeId)) throw new Error('Sede sin verificar.');
    return String(usuario.sedeId);
}

function mismoOrigen(a, b) {
    return a.sedeId === b.sedeId && a.deviceId === b.deviceId && a.rol === b.rol &&
        a.cajaFisicaId === b.cajaFisicaId && a.apertura === b.apertura;
}

function coherente(venta) {
    const p = venta.payload;
    return p?.claveVenta === venta.claveVenta && p?.origen_offline === true &&
        esId(venta.cajaId) && esId(venta.usuarioId) &&
        String(p.cajaId) === String(venta.cajaId) && String(p.usuarioId) === String(venta.usuarioId) &&
        (p.tenantId === undefined || p.tenantId === venta.tenantId) &&
        (p.sedeId === undefined || String(p.sedeId) === venta.sedeId) &&
        (p.deviceId === undefined || String(p.deviceId) === String(venta.deviceId)) &&
        (p.apertura === undefined || p.apertura === venta.apertura) &&
        (p.cajaFisicaId === undefined || String(p.cajaFisicaId) === String(venta.cajaFisicaId));
}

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
                db.onclose = () => { promesaDB = null; };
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
    if (!esId(payload.usuarioId) || !esId(payload.cajaId)) {
        throw new Error('Se requiere el operador y el turno de origen para guardar la venta.');
    }
    const origen = ambitoCaja;
    if (!origen || origen.tenantId !== tenantId || String(origen.usuarioId) !== String(payload.usuarioId) ||
        String(origen.cajaId) !== String(payload.cajaId) || !esId(origen.cajaFisicaId) ||
        !Number.isSafeInteger(origen.apertura) || origen.apertura < 0 ||
        (origen.rol === 'user' && !esId(origen.deviceId)) || !payload.claveVenta) {
        throw new Error('Verifica la sede, la terminal, el turno y la clave original antes de guardar.');
    }
    const claveVenta = payload.claveVenta;
    const venta = {
        ...origen,
        claveVenta,
        tenantId,
        usuarioId: payload.usuarioId,
        cajaId: payload.cajaId,
        timestamp: new Date().toISOString(),
        payload: { ...payload, claveVenta, origen_offline: true },
        estado: 'pendiente',
        errorMensaje: null
    };
    if (!coherente(venta)) throw new Error('El origen del ticket no coincide con el de la caja.');
    try {
        await operar(VENTAS, 'readwrite', store => store.add(venta));
    } catch (error) {
        if (error?.name !== 'ConstraintError') throw error;
        // El alta anterior pudo confirmarse sin que el cobro recibiera la respuesta.
        // Releer sin sobrescribir su fecha, estado ni contenido.
        const previa = await operar(VENTAS, 'readonly', store => store.get(claveVenta));
        if (previa?.estado !== 'pendiente' || previa.tenantId !== tenantId || !mismoOrigen(previa, venta) ||
            previa.usuarioId !== venta.usuarioId || previa.cajaId !== venta.cajaId ||
            JSON.stringify(previa.payload) !== JSON.stringify(venta.payload)) {
            throw new Error('La clave ya tiene otro registro local. Revisa los tickets antes de continuar.');
        }
    }
    avisarCambio(tenantId);
    return claveVenta;
}

export function esId(valor) {
    return (typeof valor === 'string' || typeof valor === 'number') && /^[1-9]\d*$/.test(String(valor));
}

const EVENTO = 'pos:ventas-pendientes';

function avisarCambio(tenantId) {
    // Una notificación fallida no invalida una escritura ya confirmada.
    try {
        window.dispatchEvent(new CustomEvent(EVENTO, { detail: { tenantId } }));
    } catch { /* El canal entre pestañas sigue disponible. */ }
    try {
        const canal = new BroadcastChannel(EVENTO);
        canal.postMessage(tenantId);
        canal.close();
    } catch { /* Otros navegadores vuelven a leer al recuperar el foco. */ }
}

export function escucharVentas(tenantId, actualizar) {
    const local = evento => { if (evento.detail?.tenantId === tenantId) actualizar(); };
    window.addEventListener(EVENTO, local);
    window.addEventListener('focus', actualizar);
    let canal;
    try {
        canal = new BroadcastChannel(EVENTO);
        canal.onmessage = evento => { if (evento.data === tenantId) actualizar(); };
    } catch { /* Sin canal entre pestañas. */ }
    return () => {
        window.removeEventListener(EVENTO, local);
        window.removeEventListener('focus', actualizar);
        canal?.close();
    };
}

async function registros(tenantId) {
    exigirTenant(tenantId);
    return operar(VENTAS, 'readonly', store => store.index('tenantId').getAll(tenantId));
}

// También se aplica al releer bajo el bloqueo entre pestañas. El turno de
// cada venta permanece intacto aunque se esté conciliando tras su cierre.
export async function resumenCola(tenantId) {
    const origen = ambitoCaja;
    const vacio = { propias: [], otras: 0, conciliar: false };
    if (!origen || origen.tenantId !== tenantId) return vacio;
    const filas = await registros(tenantId);
    if (ambitoCaja !== origen) return vacio;
    const propias = [];
    let otras = 0;
    let conciliar = false;
    for (const v of filas) {
        if (v.sedeId && v.sedeId !== origen.sedeId) continue;
        const verificable = v.sedeId && v.rol && (v.rol === 'user' ? esId(v.deviceId) : v.deviceId === null) &&
            esId(v.cajaFisicaId) && Number.isSafeInteger(v.apertura) && v.apertura >= 0 && coherente(v);
        if (verificable && v.deviceId === origen.deviceId && v.rol === origen.rol &&
            String(v.usuarioId) === String(origen.usuarioId)) propias.push(v);
        else if (v.estado !== 'sincronizada') {
            otras++;
            if (!verificable) conciliar = true;
        }
    }
    return { propias, otras, conciliar };
}

export async function listarVentas(tenantId) {
    return (await resumenCola(tenantId)).propias;
}

export async function listarAcreditadas({ usuario, pendientes }) {
    const filas = await registros(usuario.tenantId);
    const censo = new Map(pendientes.map(p => [p.claveVenta, p]));
    return filas.filter(v => {
        const p = censo.get(v.claveVenta);
        return p && v.estado !== 'sincronizada' && coherente(v) && (v.rol === undefined || v.rol === usuario.rol) &&
            String(v.usuarioId) === String(usuario.id) && String(v.cajaId) === p.cajaId &&
            (v.sedeId === undefined || v.sedeId === p.sedeId || (v.sedeId === 'unica' && p.sedeId === '1')) &&
            (v.deviceId === undefined || String(v.deviceId) === String(p.deviceId)) &&
            (v.apertura === undefined || v.apertura === p.apertura) &&
            (v.cajaFisicaId === undefined || String(v.cajaFisicaId) === p.cajaFisicaId);
    });
}

export async function contarVentasPendientes(tenantId, cajaId) {
    const ventas = await registros(tenantId);
    return ventas.filter(v => v.estado !== 'sincronizada' &&
        (cajaId == null || String(v.cajaId) === String(cajaId))).length;
}

export async function guardarResultado(original, resultado) {
    const db = await abrirDB();
    let cambio = false;
    await new Promise((resolve, reject) => {
        const tx = db.transaction(VENTAS, 'readwrite');
        const store = tx.objectStore(VENTAS);
        const solicitud = store.get(original.claveVenta);
        solicitud.onsuccess = () => {
            const venta = solicitud.result;
            if (!venta || venta.tenantId !== original.tenantId || venta.usuarioId !== original.usuarioId ||
                venta.cajaId !== original.cajaId || venta.timestamp !== original.timestamp ||
                !mismoOrigen(venta, original) || JSON.stringify(venta.payload) !== JSON.stringify(original.payload)) {
                tx.abort();
                return;
            }
            // Una respuesta tardía nunca revierte una confirmación ni adelanta el contador.
            if (venta.estado === 'sincronizada') return;
            if (resultado.estado === 'con_error' && venta.intentos !== original.intentos) return;
            const siguiente = { ...venta };
            for (const campo of ['estado', 'movimientoId', 'errorMensaje', 'tipoError', 'intentos', 'proximoIntento', 'sincronizadoEn']) {
                if (Object.hasOwn(resultado, campo)) siguiente[campo] = resultado[campo];
            }
            store.put(siguiente);
            cambio = true;
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('La venta local no existe o cambió de origen.'));
    });
    if (cambio) avisarCambio(original.tenantId);
}

export async function guardarCatalogoCache(tenantId, datos, sedeId) {
    exigirTenant(tenantId);
    await operar(CATALOGO, 'readwrite', (store) => store.put({
        tenantId: [tenantId, sedeId],
        productos: datos.productos || [],
        categorias: datos.categorias || [],
        configuracionNegocio: datos.configuracionNegocio || null,
        guardadoEn: new Date().toISOString()
    }));
}

export async function obtenerCatalogoCache(tenantId, sedeId) {
    exigirTenant(tenantId);
    return (await operar(CATALOGO, 'readonly', (store) => store.get([tenantId, sedeId]))) || null;
}
