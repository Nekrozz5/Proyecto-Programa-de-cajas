const test = require('node:test');
const assert = require('node:assert/strict');

const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearUsuario } = require('../../server/repositories/auth.repo');
const {
    obtenerConfiguracionNegocio,
    guardarConfiguracionNegocio,
    actualizarConfiguracionNegocio
} = require('../../server/repositories/configuracion.repo');

const leerMarca = ({ id, logo_url, color_primario, color_secundario }) => ({
    id, logo_url, color_primario, color_secundario
});

test('MARCA-001 · guarda, valida y restablece exclusivamente la marca del negocio actual', {
    timeout: 30_000
}, () => conBasesPostgres(['a', 'b'], async ({ a, b }) => {
    await ejecutarMigracionesEnPool(a);
    await ejecutarMigracionesEnPool(b);
    const negocioA = contextoOperativo(a, 'marca-a');
    const negocioB = contextoOperativo(b, 'marca-b');
    const predeterminada = { id: 1, logo_url: '', color_primario: '#0284C7', color_secundario: '#0F172A' };

    await ejecutarConContextoTenant(negocioA, async () => {
        const inicial = await obtenerConfiguracionNegocio();
        assert.deepEqual(leerMarca(inicial), predeterminada);
        assert.equal(inicial.tema_visual, 'claro');

        const actualizado = await actualizarConfiguracionNegocio({
            nombreNegocio: 'Café Central',
            nombreCorto: 'Central',
            logoUrl: 'https://cdn.example.test/logo.png',
            colorPrimario: '#1122aa',
            colorSecundario: '#445566',
            temaVisual: 'oscuro'
        });

        assert.equal(actualizado.nombre_corto, 'Central');
        assert.equal(actualizado.logo_url, 'https://cdn.example.test/logo.png');
        assert.equal(actualizado.color_primario, '#1122AA');
        assert.equal(actualizado.color_secundario, '#445566');
        assert.equal(actualizado.tema_visual, 'oscuro');

        const propietario = await crearUsuario('Propietario A', 'Clave sintetica 18.01', 'propietario');
        const modalidad = await guardarConfiguracionNegocio(propietario, { nombreNegocio: 'Café Central' });
        assert.deepEqual(leerMarca(modalidad), leerMarca(actualizado));
        assert.equal(modalidad.tema_visual, 'oscuro');

        const parcial = await actualizarConfiguracionNegocio({ habilita_delivery: true });
        assert.deepEqual(leerMarca(parcial), leerMarca(actualizado));
        assert.equal(parcial.tema_visual, 'oscuro');

        for (const invalido of [
            { colorPrimario: 'azul' },
            { color_secundario: '#1234567' },
            { colorPrimario: ['#112233'] },
            { logoUrl: 'http://cdn.example.test/logo.png' },
            { logoUrl: 'https://cdn.example.test:8443/logo.png' },
            { logoUrl: 'https://usuario@cdn.example.test/logo.png' },
            { logoUrl: 'https://127.0.0.1/logo.png' },
            { logoUrl: 'https://servicio.local/logo.png' },
            { logoUrl: 'data:image/png,logo' },
            { logoUrl: `https://cdn.example.test/${'a'.repeat(500)}` }
        ]) {
            await assert.rejects(
                actualizarConfiguracionNegocio({ color_secundario: '#000000', ...invalido }),
                { status: 400 },
                `Debe rechazarse ${Object.keys(invalido)[0]}`
            );
        }
        assert.deepEqual(leerMarca(await obtenerConfiguracionNegocio()), leerMarca(actualizado));
    });

    const marcaB = await ejecutarConContextoTenant(negocioB, async () => {
        assert.deepEqual(leerMarca(await obtenerConfiguracionNegocio()), predeterminada);
        return leerMarca(await actualizarConfiguracionNegocio({
            logo_url: 'https://media.example.test/b.png', color_primario: '#771100'
        }));
    });
    assert.deepEqual(marcaB, { ...predeterminada, logo_url: 'https://media.example.test/b.png', color_primario: '#771100' });

    await ejecutarConContextoTenant(negocioA, async () => {
        const restablecida = await actualizarConfiguracionNegocio({
            logo_url: '', color_primario: '', color_secundario: null
        });
        assert.deepEqual(leerMarca(restablecida), predeterminada);
        assert.equal(restablecida.nombre_corto, 'Central');
        assert.equal(restablecida.tema_visual, 'oscuro');
        assert.equal(restablecida.habilita_delivery, 1);
    });
    await ejecutarConContextoTenant(negocioB, async () => {
        assert.deepEqual(leerMarca(await obtenerConfiguracionNegocio()), marcaB);
    });
}));

