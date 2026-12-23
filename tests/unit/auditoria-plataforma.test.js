const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { resumenEvento } = require('../../server/domain/plataforma');
const { nuevoEvento } = require('../../server/repositories/auditoria-plataforma.repo');

const evento = {
    id: randomUUID(), instante: new Date('2025-01-02T04:00:00Z'), actor: randomUUID(),
    destino: randomUUID(), resultado: 'aceptado', motivo: 'ok', correlacion: randomUUID()
};

test('PANEL-002 · conserva los nombres de identidad, custodia y consultas del titular', () => {
    for (const operacion of [
        'alta', 'renovar_alta', 'preparar', 'inscribir', 'ingreso', 'factor', 'confirmar',
        'recuperar', 'sesion', 'cerrar', 'cerrar_todas', 'cambiar_password', 'bloquear',
        'negocios.leer', 'auditoria.leer'
    ]) {
        assert.equal(resumenEvento({ ...evento, operacion }).operacion, operacion);
    }
});

test('PANEL-005 y SOP-001 · identifica inserciones directas sin habilitarlas en el escritor de identidad', () => {
    const operaciones = [
        'planes.leer', 'planes.versionar', 'planes.asignar',
        'suscripciones.leer', 'suscripciones.resumen', 'suscripciones.gestionar', 'cupos.leer',
        'cobros.registrar', 'cobros.consultar', 'cobros.resumen',
        'altas.opciones', 'altas.revisar', 'altas.confirmar', 'altas.consultar', 'altas.reanudar',
        'altas.procesar', 'altas.propietario', 'altas.vigencia',
        'invitaciones.consultar', 'invitaciones.emitir', 'invitaciones.reenviar', 'invitaciones.revocar',
        'soporte.local.listar', 'soporte.local.detalle', 'soporte.local.crear', 'soporte.local.comentar',
        'soporte.local.cerrar', 'soporte.local.reabrir',
        'soporte.panel.listar', 'soporte.panel.detalle', 'soporte.panel.internos', 'soporte.panel.asignar',
        'soporte.panel.nota', 'soporte.panel.responder', 'soporte.panel.cerrar', 'soporte.panel.reabrir'
    ];
    for (const operacion of operaciones) assert.throws(() => nuevoEvento(operacion));
    assert.deepEqual(operaciones.map(operacion => resumenEvento({ ...evento, operacion }).operacion), operaciones);
});

test('PANEL-002 · un rechazo conserva sus referencias y excluye textos ajenos al catálogo', () => {
    const rechazo = { ...evento, actor: null, resultado: 'rechazado', motivo: 'motivo privado',
        formulario: 'contenido enviado', nota: 'interna', texto: 'mensaje de soporte' };
    for (const operacion of ['soporte.panel.responder', 'soporte.panel.responder.privado', 'altas.libre',
        'cobros.gestionar', 'convertir_prueba', 'soporte.local.nota', 'ingreso ']) {
        assert.deepEqual(resumenEvento({ ...rechazo, operacion }), {
            id: evento.id, instante: '2025-01-02T04:00:00.000Z', actor: null, destino: evento.destino,
            operacion: operacion === 'soporte.panel.responder' ? operacion : 'otra',
            resultado: 'rechazado', motivo: 'otro', correlacion: evento.correlacion
        });
    }
});
