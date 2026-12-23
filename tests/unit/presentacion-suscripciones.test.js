const test = require('node:test');
const assert = require('node:assert/strict');
const { situacionPrueba } = require('../../server/domain/prueba');
const { fechaLaPaz, permiteAperturaYComparacion, transicion, vigencia } = require('../../server/domain/suscripciones');

const periodo = { inicio: '2026-12-01', fin: '2026-12-02', duracionDias: 1 };
const presentacion = () => import('../../app/plataforma/_lib/suscripciones.js');

function fichaEn(instante, eventos, prueba) {
    const hoy = fechaLaPaz(Date.parse(instante));
    return { ...vigencia(eventos, hoy, prueba), prueba: situacionPrueba(prueba, hoy) };
}

test('PLAN-003 · la prueba de un día muestra el rótulo y su fecha final antes del corte', async () => {
    const { aviso, estados, siguiente } = await presentacion();
    const activa = fichaEn('2026-12-02T03:59:59.999Z', [], periodo);
    assert.equal(estados[activa.estado], 'En prueba');
    assert.equal(activa.prueba.diasRestantes, 1);
    assert.equal(permiteAperturaYComparacion(activa.estado), true);
    assert.match(aviso(activa), /prueba gratuita finaliza el 02\/12\/2026 a las 00:00 de La Paz, sin gracia/);
    assert.equal(siguiente(activa), 'Fin de prueba el 02/12/2026');
    assert.doesNotMatch(aviso(activa), /condiciones anteriores|sin fecha|periodo de gracia|reactivación/i);
});

test('PLAN-003 · al comenzar el día final la prueba termina sin gracia', async () => {
    const { aviso, estados } = await presentacion();
    const vencida = fichaEn('2026-12-02T04:00:00.000Z', [], periodo);
    assert.equal(estados[vencida.estado], 'Vencida');
    assert.equal(vencida.prueba.diasRestantes, 0);
    assert.equal(vencida.finGracia, null);
    assert.equal(permiteAperturaYComparacion(vencida.estado), false);
    assert.match(aviso(vencida), /prueba gratuita terminó el 02\/12\/2026 a las 00:00 de La Paz, sin gracia/);
    assert.doesNotMatch(aviso(vencida), /condiciones anteriores|sin fecha|periodo de gracia|reactivación/i);
});

test('PLAN-002 · conversión, alta ordinaria y renovación conservan sus propios avisos y cortes', async () => {
    const { aviso, esVigenciaDePrueba, estados, siguiente } = await presentacion();
    const alta = efectivaDesde => ({
        tipo: 'alta', revision: 1, efectivaDesde, ...transicion(null, { tipo: 'alta', efectivaDesde }, efectivaDesde)
    });
    const conversion = { ...periodo, conversion: { efectivaDesde: '2026-12-01' } };
    const convertida = fichaEn('2026-12-02T04:00:00.000Z', [alta('2026-12-01')], conversion);
    assert.equal(convertida.prueba.estado, 'convertida');
    assert.equal(estados[convertida.estado], 'Vigente');
    assert.equal(siguiente(convertida), 'Vencimiento el 01/01/2027');

    const ordinaria = alta('2026-12-02');
    const posterior = fichaEn('2026-12-02T04:00:00.000Z', [ordinaria], periodo);
    assert.equal(posterior.prueba.estado, 'vencida');
    assert.equal(estados[posterior.estado], 'Vigente');
    assert.equal(siguiente(posterior), 'Vencimiento el 02/01/2027');

    const gracia = fichaEn('2027-01-02T04:00:00.000Z', [ordinaria], periodo);
    assert.equal(estados[gracia.estado], 'En gracia');
    assert.match(aviso(gracia), /venció el 02\/01\/2027.*gracia termina el 05\/01\/2027/);
    assert.equal(siguiente(gracia), 'Fin de gracia el 05/01/2027');
    assert.equal(permiteAperturaYComparacion(gracia.estado), true);

    const renovacion = { tipo: 'renovar', efectivaDesde: '2027-01-02' };
    const renovada = fichaEn('2027-01-02T04:00:00.000Z', [
        ordinaria, { ...renovacion, revision: 2, ...transicion(ordinaria, renovacion, renovacion.efectivaDesde) }
    ], periodo);
    assert.equal(estados[renovada.estado], 'Vigente');
    assert.equal(siguiente(renovada), 'Vencimiento el 02/02/2027');

    const vencidaDePago = fichaEn('2027-01-05T04:00:00.000Z', [ordinaria], periodo);
    assert.match(aviso(vencidaDePago), /periodo de gracia terminó el 05\/01\/2027/);
    for (const ficha of [convertida, posterior, gracia, renovada, vencidaDePago]) {
        assert.equal(esVigenciaDePrueba(ficha), false);
        assert.doesNotMatch(aviso(ficha), /prueba gratuita|sin gracia|sin fecha/i);
    }
});

test('PLAN-002 · sin extensión o con un alta futura se conserva el estado informado', async () => {
    const { aviso, estados, siguiente } = await presentacion();
    const sinRegistro = vigencia([], '2026-12-02');
    assert.equal(estados[sinRegistro.estado], 'Sin registro');
    assert.equal(aviso(sinRegistro), 'Se conservan las condiciones anteriores del negocio.');
    const alta = { tipo: 'alta', revision: 1, efectivaDesde: '2026-12-03', venceEl: '2027-01-03', diaAncla: 3 };
    const programada = fichaEn('2026-12-02T04:00:00.000Z', [alta], periodo);
    assert.equal(estados[programada.estado], 'Programada');
    assert.equal(aviso(programada), 'El periodo contratado aún no comenzó.');
    assert.equal(siguiente(programada), 'Alta el 03/12/2026');
});
