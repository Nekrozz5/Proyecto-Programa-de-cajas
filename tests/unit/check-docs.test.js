const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

function revisar(t, archivos) {
    const root = mkdtempSync(path.join(tmpdir(), 'cajas-docs-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [nombre, contenido] of Object.entries({
        'package.json': JSON.stringify({ scripts: { vigente: 'true' } }),
        ...archivos
    })) {
        const archivo = path.join(root, nombre);
        mkdirSync(path.dirname(archivo), { recursive: true });
        writeFileSync(archivo, contenido);
    }
    return spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/check-docs.js')], {
        cwd: root, encoding: 'utf8'
    });
}

test('documentación acepta referencias GFM, encabezados Unicode repetidos y líneas existentes', (t) => {
    const resultado = revisar(t, {
        'docs/Guía local.md': '# Sesión *POS*\n## Sesión POS\n## Uso de `do_X()`\n',
        'docs/calidad/MATRIZ_COBERTURA.md': [
            '| Caso | Archivo |', '| --- | --- |',
            '| POS | [sesión][guía] [segundo](../Gu%C3%ADa%20local.md#sesi%C3%B3n-pos-1) |',
            '[código](../Gu%C3%ADa%20local.md#uso-de-do_x)',
            '[líneas](../../tests/unit/pos.test.js#L1-L2)',
            '`tests/unit/pos.test.js`',
            '[guía]: <../Guía local.md#sesión-pos>'
        ].join('\n'),
        'tests/unit/pos.test.js': '// una\n// dos\n'
    });
    assert.equal(resultado.status, 0, resultado.stderr);
});

test('documentación exige archivos, encabezados, rangos y scripts vigentes', (t) => {
    const resultado = revisar(t, {
        'docs/calidad/MATRIZ_COBERTURA.md': [
            '# Referencias',
            '[ausente](otro.md)',
            '[errónea](#otra)',
            '[fuera de rango](../../tests/unit/pos.test.js#L2-L3)',
            '`tests/unit/no-existe.test.js`',
            'Ejecuta `npm run borrado`.'
        ].join('\n\n'),
        'tests/unit/pos.test.js': '// única línea\n'
    });
    assert.equal(resultado.status, 1);
    for (const [linea, destino] of [[3, 'otro.md'], [5, '#otra'], [7, '#L2-L3'], [9, 'tests/unit/no-existe.test.js'], [11, 'borrado']]) {
        assert.ok(resultado.stderr.split('\n').some((error) =>
            error.includes(`docs/calidad/MATRIZ_COBERTURA.md:${linea}:`) && error.includes(destino)),
        resultado.stderr);
    }
});

test('documentación distingue ejemplos, comentarios de shell y comandos históricos o futuros', (t) => {
    const resultado = revisar(t, {
        'docs/activa.md': [
            '<a id="manual"></a>', '',
            '[ancla explícita](#manual) [URL externa](https://example.test/ausente.md#L999)', '',
            '```js', 'const ejemplo = "[inválido](inventado.md) npm run ficticio";', '```', '',
            '```bash', '# npm run comentario', 'echo "npm run salida"', 'npm run vigente', '```', '',
            '<!-- docs-check: example -->', '', '[ilustrativo](inventado.md)', '',
            '<!-- docs-check: future -->', '', 'Se prevé `npm run futuro`.', '',
            '## Histórico', '', '`npm run retirado`', '',
            '## Vigente', '', 'Ejecuta npm run vigente.'
        ].join('\n'),
        'docs/archive/historico.md': '`npm run historico`',
        'docs/backups/ignorado.md': '[ausente](no.md)',
        'docs/node_modules/ignorado.md': '[ausente](no.md)',
        'docs/.next/ignorado.md': '[ausente](no.md)'
    });
    assert.equal(resultado.status, 0, resultado.stderr);
    assert.match(resultado.stdout, /2 archivos, 0 errores/);
});

test('documentación comprueba comandos shell encadenados sin interpretar argumentos citados', (t) => {
    const resultado = revisar(t, {
        'docs/activa.md': [
            '```bash',
            'echo "npm run ilustrativo" && npm run vigente -- "npm run argumento" && npm run ausente',
            '```'
        ].join('\n')
    });
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /docs\/activa\.md:2:.*scripts\.ausente/);
    assert.doesNotMatch(resultado.stderr, /ilustrativo|argumento/);
});
