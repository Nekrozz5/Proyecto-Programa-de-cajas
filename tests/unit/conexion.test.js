const test = require('node:test');
const assert = require('node:assert/strict');
const { exigirCobroComercial } = require('../../server/domain/cobro-comercial');

test('el POS admite cobros actuales y rechaza orígenes locales, incluso dentro de opcionesExtra', () => {
    assert.doesNotThrow(() => exigirCobroComercial({ metodoPago: 'qr' }));
    assert.doesNotThrow(() => exigirCobroComercial({ origen_offline: false }));
    for (const campos of [{ origen_offline: true }, { offline: true }, { origenOffline: true },
        { created_at: new Date().toISOString() }, { origen_offline: 'true' }]) {
        assert.throws(() => exigirCobroComercial(campos), { status: 422 });
        assert.throws(() => exigirCobroComercial({ opcionesExtra: campos }), { status: 422 });
    }
});
