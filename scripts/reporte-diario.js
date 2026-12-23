const { cerrarPoolsPostgres } = require('../database/postgres');
const { procesarDiario, procesarNegociosDiario } = require('../server/lib/procesador-reporte-diario');

async function ejecutar(args) {
    const [modo, slug, fecha] = args;
    if (!['--comprobar', '--ejecutar', '--revisar'].includes(modo) || args.length > 3
        || (modo === '--revisar' && (!slug || !fecha)) || (modo === '--ejecutar' && fecha !== undefined)) {
        throw new Error('Uso inválido');
    }
    // Sin variable se conserva la invocación explícita de la consola ya instalada.
    const modoServidor = process.env.REPORTE_DIARIO_MODO;
    if (modo === '--ejecutar' && modoServidor && modoServidor !== 'externo') {
        console.error('Ejecución externa del diario deshabilitada por REPORTE_DIARIO_MODO.');
        process.exitCode = 1;
        return;
    }
    await procesarNegociosDiario({
        slug, fecha, comprobar: modo === '--comprobar',
        informar(negocio, salida) {
            if (!salida) {
                console.error('No se pudo procesar un negocio.');
                process.exitCode = 1;
            } else if (modo === '--comprobar') {
                const { programacion, vencido, destinatarios, version, cambios } = salida;
                console.log(negocio, { fecha: salida.fecha, programacion, vencido, destinatarios, version, cambios });
            } else {
                console.log(salida);
                if (salida.estados.incierto || salida.estados.fallido) process.exitCode = 1;
            }
        }
    });
}

if (require.main === module) {
    ejecutar(process.argv.slice(2)).finally(cerrarPoolsPostgres).catch(() => {
        console.error('Revisa la conexión y los argumentos: --comprobar [negocio [fecha]], --ejecutar [negocio] o --revisar negocio fecha.');
        process.exitCode = 1;
    });
}

module.exports = { procesarDiario };
