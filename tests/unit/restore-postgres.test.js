const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { VERSION_VIGENTE } = require('../fixtures/migrations');
const { validarArgumentos, validarRestauracion, asegurarDestino, ensayarCopia } = require('../../scripts/restore-postgres');

function clave(slug) {
    return `${slug}/caja-backup-${slug}-20261222T120000000Z-00000000-0000-4000-8000-000000000001.dump`;
}

test('importar el restaurador no arranca la CLI ni cambia el código de salida', () => {
    const resultado = spawnSync(process.execPath, ['-e', "require('./scripts/restore-postgres')"], {
        cwd: require('node:path').resolve(__dirname, '../..'), env: { NODE_ENV: 'test' }, encoding: 'utf8'
    });
    assert.equal(resultado.status, 0);
    assert.equal(resultado.stdout + resultado.stderr, '');
});

test('el restaurador debe reconocer la versión operativa vigente y las históricas admitidas', () => {
    for (const slug of ['cafeteria', 'verificacion-rds']) {
        for (const esquema of new Set(['v9', 'v10', 'v29', 'v30', `v${VERSION_VIGENTE}`])) {
            // Solo el analizador de argumentos. Nunca se lanza la CLI con confirmación.
            const args = [clave(slug), 'objeto-1', esquema, '--apply'];
            const sonda = slug === 'cafeteria' ? 'verificacion-rds' : 'cafeteria';
            assert.deepEqual(validarArgumentos(args), { key: clave(slug), versionId: 'objeto-1', slug, esquema, sonda });
        }
    }
});

test('la pareja actual requiere sonda explícita y excluye cruces entre pares', () => {
    for (const [slug, sonda] of [['cafeteria', 'tresaromas'], ['tresaromas', 'cafeteria']]) {
        for (const esquema of ['v29', 'v30']) {
            const args = [clave(slug), 'objeto-1', esquema, '--probe', sonda, '--apply'];
            assert.deepEqual(validarArgumentos(args), { key: clave(slug), versionId: 'objeto-1', slug, esquema, sonda });
            for (const valor of [slug, 'otro', 'control_plane', '']) {
                assert.throws(() => validarArgumentos(args.with(4, valor)), /Uso:/);
            }
            assert.throws(() => validarArgumentos(args.slice(0, -1)), /Uso:/);
            assert.throws(() => validarArgumentos(args.with(3, '--otro')), /Uso:/);
        }
    }
    const tres = [clave('tresaromas'), 'objeto-1', 'v29'];
    assert.throws(() => validarArgumentos([...tres, '--apply']), /Uso:/);
    assert.throws(() => validarArgumentos([...tres, '--probe', 'verificacion-rds', '--apply']), /Uso:/);
    assert.throws(() => validarArgumentos([clave('verificacion-rds'), 'id', 'v29', '--probe', 'tresaromas', '--apply']), /Uso:/);
});

test('rechaza entradas ajenas, desconocidas o sin confirmación antes de conectar', async () => {
    const valido = [clave('cafeteria'), 'v-1', 'v30', '--apply'];
    const conCorte = valido[0].replace('-2026', '-s1-2026');
    assert.equal(validarArgumentos(valido.with(0, conCorte)).key, conCorte);
    for (const otra of [conCorte.replace('-s1-', '-s2-'), conCorte.replace('-s1-', '-extra-s1-'),
        conCorte.replace('.dump', 'Xdump'), conCorte + '.bak']) {
        assert.throws(() => validarArgumentos(valido.with(0, otra)), /Uso:/);
    }
    for (const [indice, opciones] of [
        [0, [clave('otro'), 'cafeteria/' + clave('verificacion-rds').split('/')[1], '../' + valido[0]]],
        [1, [undefined, '', 'null', 'a b']],
        [2, ['v8', 'v11', 'v28', 'v31', '30', 'constructor']],
        [3, ['', '--otro']]
    ]) {
        for (const valor of opciones) assert.throws(() => validarArgumentos(valido.with(indice, valor)), /Uso:/);
    }
    assert.throws(() => validarArgumentos(valido.slice(0, 3)), /Uso:/);
    assert.throws(() => validarArgumentos([...valido, 'otro']), /Uso:/);
    await assert.rejects(ensayarCopia({ key: valido[0], versionId: 'v-1', esquema: 'v30' }), /confirmación/);
    await assert.rejects(validarRestauracion(null, { esquema: 'v31' }), /no admitida/);
});

function respuestas(...filas) {
    return {
        async query({ text }) {
            assert.match(text.trim(), /^(SELECT|WITH)\b/);
            assert.ok(filas.length);
            return { rows: [filas.shift()] };
        }
    };
}

test('v9 conserva el inventario histórico y v10 distingue el índice fiscal posterior', async t => {
    const eventos = [];
    t.mock.method(console, 'log', linea => eventos.push(JSON.parse(linea)));
    const copia = { origen: { tenant_id: 'A' }, nombre: 'temporal', oid: 42 };
    const muestra = { base_correcta: true, sin_registro_central: true, migraciones: 9,
        tiene_cajas: true, usuarios_ajenos: false, usuarios_muestreados: 2 };
    const identidad = { base_correcta: true, oid_correcto: true };
    const v9 = { historial_1_a_9: true, existe_productos: true, existe_configuracion: true,
        sin_movimientos_directos: true, sin_producto_lotes: true, columnas_stock_legacy: 0,
        columnas_config_legacy: 0, check_tipos_v9: true };
    const validar9 = (cambios, directos = 0) => validarRestauracion(respuestas(muestra, identidad,
        { ...v9, ...cambios }, { productos_directos: directos }), { ...copia, esquema: 'v9' });
    await validar9({});
    assert.equal(eventos.at(-1).evento, 'esquema_v9_verificado');
    await assert.rejects(validar9({ historial_1_a_9: false }), /v9/);
    await assert.rejects(validar9({}, 1), /v9/);
    const v10 = { ...identidad, historial_v10: true, tiene_auditoria: true, tiene_proveedores: true,
        tiene_ambito: true, tiene_indice_v10: true, sin_indice_v11: true };
    const validar10 = cambios => validarRestauracion(respuestas({ ...muestra, migraciones: 10 },
        { ...v10, ...cambios }), { ...copia, esquema: 'v10' });
    await validar10({});
    assert.equal(eventos.at(-1).evento, 'esquema_v10_verificado');
    await assert.rejects(validar10({ sin_indice_v11: false }), /v10/);
    await assert.rejects(validar10({ oid_correcto: false }), /v10/);
});

test('la protección del destino rechaza registro, mantenimiento o cambio de OID sin escrituras', async () => {
    const registro = rowCount => ({ query: async () => ({ rowCount }) });
    const libre = { coincide: false };
    await assert.rejects(asegurarDestino(registro(1), respuestas(libre), 'ocupada'), /registrada/);
    await assert.rejects(asegurarDestino(registro(0), respuestas({ coincide: true }), 'postgres'), /mantenimiento/);
    for (const oid of [undefined, null, 0, 12]) {
        await assert.rejects(asegurarDestino(registro(0), respuestas(libre, { oid: 11 }), 'temporal', { oid }), /identidad/);
    }
});
