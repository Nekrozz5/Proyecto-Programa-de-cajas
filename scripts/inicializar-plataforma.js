const { prepararAltaPrivada } = require('../server/repositories/identidad-plataforma.repo');
const { cerrarPoolsPostgres } = require('../database/postgres');

// El gestor privado del titular suministra un único JSON por tubería. Nunca
// aceptar argumentos sensibles, imprimir la invitación ni leer .env.local.
async function ejecutar() {
    const renovar = process.argv[2] === '--renovar-pendiente';
    if (process.stdin.isTTY || process.argv.length !== (renovar ? 3 : 2)) return false;
    let entrada = '';
    process.stdin.setEncoding('utf8');
    for await (const parte of process.stdin) {
        entrada += parte;
        if (entrada.length > 4096) return false;
    }
    return prepararAltaPrivada(JSON.parse(entrada), renovar);
}

if (require.main === module) {
    ejecutar().finally(cerrarPoolsPostgres).catch(() => false).then(ok => {
        if (!ok) {
            console.error('No se pudo preparar la inscripción privada.');
            process.exitCode = 1;
        }
    });
}
