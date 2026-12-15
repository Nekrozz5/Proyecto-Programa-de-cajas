const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

function repositorio(t, base) {
    const cwd = mkdtempSync(path.join(tmpdir(), 'cajas-imports-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    const escribir = (archivos) => {
        for (const [ruta, texto] of Object.entries(archivos)) {
            const destino = path.join(cwd, ruta);
            mkdirSync(path.dirname(destino), { recursive: true });
            writeFileSync(destino, texto);
        }
    };
    git('init', '-q');
    escribir({
        'jsconfig.json': JSON.stringify({ compilerOptions: { paths: { '~/*': ['./*'] } } }),
        'database/postgres.js': "module.exports = require('pg');",
        'server/queries.js': 'export const consultar = () => {};',
        ...base
    });
    const commit = () => {
        git('add', '.');
        git('-c', 'user.name=Prueba', '-c', 'user.email=prueba@example.test', 'commit', '-qm', 'fixture');
    };
    commit();
    const revisar = (...args) => spawnSync(
        process.execPath, [path.resolve(__dirname, '../../scripts/check-imports.js'), ...args],
        { cwd, encoding: 'utf8' }
    );
    return { revisar, escribir, commit };
}

test('imports sigue una reexportación intermedia y se detiene en una acción pública', (t) => {
    const { revisar, escribir } = repositorio(t, {});
    escribir({
        'app/panel.jsx': "'use client';\nimport { cargar } from '~/lib/publico';\nexport default () => <div />;",
        'lib/publico/index.js': "export { cargar } from '../../server/actions/carga.actions';",
        'server/actions/carga.actions.js': "'use server';\nexport { cargar } from '../repositories/carga';",
        'server/repositories/carga.js': "import '../domain/calculo';\nimport '../../database/postgres';\nexport async function cargar() {}",
        'server/domain/calculo.js': "const n = require('../../lib/numero');\nmodule.exports = n;",
        'lib/numero.js': 'module.exports = (n) => n * 2;'
    });
    const resultado = revisar();
    assert.equal(resultado.status, 0, resultado.stderr);
    assert.match(resultado.stdout, /0 regresiones/);
});

test('imports detecta cruces de capa, incluso a través de imports dinámicos, alias y require', (t) => {
    const { revisar, escribir } = repositorio(t, {});
    escribir({
        'app/panel.js': "'use client';\nimport('~/lib/intermedio');",
        'lib/intermedio.js': "export * from '../server/queries';",
        'app/api/ventas/route.js': "const pg = require('pg/lib');",
        'server/actions/privada.actions.js': "'use server';\nimport '../../database/postgres';",
        'server/domain/calculo.js': "import '../../lib/ayudante';",
        'lib/ayudante.js': "const fs = require('node:fs/promises');",
        'server/repositories/carga.js': "export * from '~/server/queries';"
    });
    const resultado = revisar();
    assert.equal(resultado.status, 1);
    for (const texto of [
        'app/panel.js → lib/intermedio.js → server/queries.js',
        'app/api/ventas/route.js:1:', 'server/actions/privada.actions.js:2:',
        'server/domain/calculo.js → lib/ayudante.js → node:fs/promises',
        'server/repositories/carga.js:1:'
    ]) assert.ok(resultado.stderr.includes(texto), resultado.stderr);
});

test('imports informa la deuda previa y detecta nuevas vías hacia la misma dependencia', (t) => {
    const { revisar, escribir, commit } = repositorio(t, {
        'app/panel.js': "'use client';\nimport '~/lib/intermedio';",
        'lib/intermedio.js': "export * from '../server/queries';"
    });
    escribir({
        'lib/intermedio.js': "// Comentario añadido\nexport * from '~/server/queries';",
        'lib/alternativo.js': "export * from './intermedio';",
        'app/otro.js': "'use client';\nimport '~/lib/alternativo';"
    });
    const trabajo = revisar();
    assert.equal(trabajo.status, 1, trabajo.stdout);
    assert.match(trabajo.stdout, /deuda previa.*app\/panel\.js/);
    assert.match(trabajo.stderr, /regresión.*app\/otro\.js → lib\/alternativo\.js/);
    commit();
    const previo = revisar();
    assert.equal(previo.status, 0, previo.stderr);
    assert.match(previo.stdout, /0 regresiones, 2 cruces previos/);
    const rango = revisar('--base', 'HEAD^');
    assert.equal(rango.status, 1, rango.stdout);
    assert.match(rango.stderr, /regresión.*app\/otro\.js/);
});

test('imports distingue comentarios, strings y require local de dependencias del cliente', (t) => {
    const { revisar, escribir } = repositorio(t, {});
    escribir({
        'components/cliente.jsx': [
            "'use client';",
            "// import '~/database/postgres';",
            'const ejemplo = "import(\'pg\')";',
            "export const mostrar = (require) => <p>{require('pg') || ejemplo}</p>;"
        ].join('\n')
    });
    const resultado = revisar();
    assert.equal(resultado.status, 0, resultado.stderr);
    assert.match(resultado.stdout, /0 regresiones, 0 cruces previos/);
});

test('imports falla si un cliente ya conectado a un cruce abre otra ruta al mismo cruce', (t) => {
    const { revisar, escribir } = repositorio(t, {
        'app/panel.js': "'use client';\nimport '~/lib/intermedio';",
        'lib/intermedio.js': "export * from '../server/queries';",
        'lib/alternativo.js': "export * from './intermedio';"
    });
    escribir({ 'app/panel.js': "'use client';\nimport '~/lib/intermedio';\nimport '~/lib/alternativo';" });
    const resultado = revisar();
    assert.equal(resultado.status, 1, resultado.stdout);
    assert.match(resultado.stderr, /regresión.*app\/panel\.js → lib\/alternativo\.js → lib\/intermedio\.js/);
});

test('imports vuelve a revisar consumidores si cambia un alias o la directiva de una acción', (t) => {
    const { revisar, escribir } = repositorio(t, {
        'app/panel.js': "'use client';\nimport '~accion';\nimport '~util';",
        'jsconfig.json': JSON.stringify({
            compilerOptions: { paths: { '~accion': ['./server/actions/carga.actions'], '~util': ['./lib/pura'] } }
        }),
        'lib/pura.js': 'export default 1;',
        'server/actions/carga.actions.js': "'use server';\nexport async function cargar() {}"
    });
    escribir({
        'jsconfig.json': JSON.stringify({
            compilerOptions: { paths: { '~accion': ['./server/actions/carga.actions'], '~util': ['./server/queries'] } }
        }),
        'server/actions/carga.actions.js': "export async function cargar() { 'use server'; }"
    });
    const resultado = revisar();
    assert.equal(resultado.status, 1, resultado.stdout);
    assert.match(resultado.stderr, /app\/panel\.js → server\/queries\.js/);
    assert.match(resultado.stderr, /app\/panel\.js → server\/actions\/carga\.actions\.js/);
});
