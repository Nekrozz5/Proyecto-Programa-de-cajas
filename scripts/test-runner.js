const { readdirSync } = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const raiz = path.resolve(__dirname, '..');

function descubrirPruebas(carpeta) {
    const entradas = readdirSync(path.join(raiz, carpeta), { recursive: true, withFileTypes: true });
    const archivos = entradas
        .filter((entrada) => entrada.isFile() && entrada.name.endsWith('.test.js'))
        .map(({ parentPath, name }) => path.relative(raiz, path.join(parentPath, name)))
        .sort();

    if (archivos.length === 0) {
        throw new Error(`No se encontraron archivos .test.js en ${carpeta}.`);
    }
    return archivos;
}

if (require.main === module) {
    const archivos = descubrirPruebas('tests/unit');
    const resultado = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...archivos], {
        cwd: raiz, stdio: 'inherit'
    });
    if (resultado.error) {
        console.error(`No se pudieron ejecutar las pruebas unitarias: ${resultado.error.message}`);
    } else if (resultado.signal) {
        console.error(`Pruebas unitarias interrumpidas por ${resultado.signal}.`);
    }
    process.exitCode = resultado.status ?? 1;
}

module.exports = { descubrirPruebas };
