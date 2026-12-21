const { randomUUID } = require('node:crypto');

const operaciones = new Set([
    'alta', 'renovar_alta', 'preparar', 'inscribir', 'ingreso', 'factor', 'confirmar',
    'recuperar', 'sesion', 'cerrar', 'cerrar_todas', 'cambiar_password',
    'negocios.leer', 'auditoria.leer'
]);
const motivos = new Set(['ok', 'entrada', 'prueba', 'credencial', 'permiso', 'limite', 'vigencia', 'servicio']);

function nuevoEvento(operacion) {
    if (!operaciones.has(operacion)) throw new Error('Operación no admitida.');
    return { operacion, actor: null, destino: null, correlacion: randomUUID() };
}

async function registrarEvento(client, { actor, operacion, destino, correlacion }, motivo) {
    if (!operaciones.has(operacion) || !motivos.has(motivo)) throw new Error('Evento no admitido.');
    await client.query(`INSERT INTO plataforma_eventos
        (id, actor, operacion, destino, resultado, motivo, correlacion)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), actor, operacion, destino, motivo === 'ok' ? 'aceptado' : 'rechazado', motivo, correlacion]);
}

// Rechazos anteriores al control o indisponibilidad. Nunca incluir la excepción
// original, cabeceras, identidad aportada, URL, IP ni datos del formulario.
function registrarRechazoEntrada({ operacion, correlacion }, motivo) {
    console.warn(JSON.stringify({
        instante: new Date().toISOString(), operacion, correlacion,
        actor: null, destino: null, resultado: 'rechazado', motivo
    }));
}

module.exports = { nuevoEvento, registrarEvento, registrarRechazoEntrada };
