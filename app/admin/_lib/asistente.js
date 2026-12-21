// El inicio de sesión POS lee terminal-actual de este almacén. La clave se
// prepara antes del POST y se instala para el POS al recuperar su recibo.
const actual = 'terminal-actual';
const pendiente = operacionId => `incorporacion:${operacionId}`;

async function conCredenciales(escribir) {
    const db = await new Promise((resolve, reject) => {
        const solicitud = indexedDB.open('pos-dispositivo', 1);
        solicitud.onupgradeneeded = () => solicitud.result.createObjectStore('credenciales');
        solicitud.onsuccess = () => resolve(solicitud.result);
        solicitud.onerror = () => reject(solicitud.error);
    });
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction('credenciales', 'readwrite');
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
            escribir(tx.objectStore('credenciales'));
        });
    } finally {
        db.close();
    }
}

function base64(buffer) {
    return btoa(String.fromCharCode(...new Uint8Array(buffer)));
}

export async function prepararTerminal(operacionId, nombre) {
    const claves = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const spki = base64(await crypto.subtle.exportKey('spki', claves.publicKey));
    const clavePublica = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
    const desafio = new TextEncoder().encode(`incorporacion:${location.origin}:${operacionId}`);
    const firma = base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, claves.privateKey, desafio));

    await conCredenciales(almacen => {
        const lectura = almacen.get(actual);
        lectura.onsuccess = () => almacen.put({ privateKey: claves.privateKey, clavePublica, nombre,
            dispositivoAnterior: lectura.result?.deviceId ?? null }, pendiente(operacionId));
    });
    return { nombre, clavePublica, firma };
}

export async function recuperarTerminal(estado) {
    const recibo = estado.pasos.find(p => p.paso === 'terminal' && p.decision === 'emparejar');
    if (!recibo || !window.indexedDB) return;
    const deviceId = Number(recibo.recursoId);
    if (!Number.isSafeInteger(deviceId) || deviceId <= 0) return;

    await conCredenciales(almacen => {
        const clave = pendiente(recibo.operacionId);
        const lectura = almacen.get(clave);
        lectura.onsuccess = () => {
            if (!lectura.result) return;
            const { dispositivoAnterior, ...credencial } = lectura.result;
            const vigente = almacen.get(actual);
            vigente.onsuccess = () => {
                if ((vigente.result?.deviceId ?? null) === dispositivoAnterior) {
                    almacen.put({ ...credencial, deviceId }, actual);
                }
                almacen.delete(clave);
            };
        };
    });
}

export function descartarTerminal(operacionId) {
    return conCredenciales(almacen => almacen.delete(pendiente(operacionId)));
}
