const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizarFiltrosPrecios } = require('../../server/domain/precios');

test('historial normaliza los filtros sin aceptar actor ni negocio del cliente', () => {
    assert.deepEqual(normalizarFiltrosPrecios({ insumoId: '12', tenantId: 'otro', actor: 5 }), {
        insumoId: 12, desde: null, hasta: null, proveedorClave: null, limite: 100, antesDe: null
    });
    assert.deepEqual(normalizarFiltrosPrecios({
        insumoId: 12, desde: '2024-02-29', hasta: '2024-03-01', proveedorClave: 'nit:00123', limite: 2, antesDe: '17'
    }), { insumoId: 12, desde: '2024-02-29', hasta: '2024-03-01', proveedorClave: 'nit:00123', limite: 2, antesDe: 17 });
});

test('historial rechaza filtros inválidos con 400', () => {
    for (const filtros of [null, [], {}, { insumoId: true }, { insumoId: '1e3' }, { insumoId: -1 },
        { insumoId: 1, desde: '2025-02-29' }, { insumoId: 1, hasta: '2025-13-01' },
        { insumoId: 1, desde: '2025-03-01', hasta: '2025-02-01' }, { insumoId: 1, limite: 201 },
        { insumoId: 1, limite: 1.5 }, { insumoId: 1, antesDe: 0 }, { insumoId: 1, proveedorClave: 'Homónimo' }]) {
        assert.throws(() => normalizarFiltrosPrecios(filtros), { status: 400 });
    }
});
