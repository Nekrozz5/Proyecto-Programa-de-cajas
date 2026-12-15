const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { descubrirPruebas } = require('./test-runner');

if (!process.env.POSTGRES_TEST_URL?.trim()) {
    console.error('PostgreSQL: configura POSTGRES_TEST_URL con una base de mantenimiento separada y un rol con permiso CREATEDB.');
    process.exit(1);
}

const raiz = path.resolve(__dirname, '..');
const archivos = descubrirPruebas('tests/integration');

let fallos = 0;
let codigoFallo = 0;

for (const ruta of archivos) {
    console.log(`\n=== ${ruta} ===`);
    const resultado = spawnSync(
        process.execPath,
        ['--env-file-if-exists=.env.local', '--test', '--test-concurrency=1', ruta],
        { cwd: raiz, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'test' } }
    );

    if (resultado.error) {
        console.error(`No se pudo ejecutar ${ruta}: ${resultado.error.message}`);
    } else if (resultado.signal) {
        console.error(`${ruta} se interrumpió por ${resultado.signal}.`);
    }
    if (resultado.status !== 0) {
        fallos += 1;
        codigoFallo ||= resultado.status ?? 1;
    }
}

if (fallos > 0) {
    console.error(`\nPostgreSQL: ${fallos} archivo(s) con fallo.`);
    process.exitCode = codigoFallo;
} else {
    console.log(`\nPostgreSQL: ${archivos.length} archivo(s) correctos.`);
}
