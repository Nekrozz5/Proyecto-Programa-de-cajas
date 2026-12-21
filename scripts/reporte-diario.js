const { cerrarPoolsPostgres } = require('../database/postgres');
const { listarTenantsActivos } = require('../server/tenancy/tenant-registry');
const { ejecutarConContextoTenant } = require('../server/repositories/db');
const {
    prepararDiario, vistaPrevia, recuperarEnvios, reservarEnvio, iniciarEnvio, finalizarEnvio
} = require('../server/repositories/diario.repo');
const { enviarReporteDiario } = require('../server/lib/mailer');
const { calendarioDiario, fechaCerrada } = require('../server/domain/diario');

async function procesarDiario({ reloj = () => new Date(), fecha, comprobar = false } = {}) {
    if (comprobar) return vistaPrevia(fecha, reloj());
    const ahora = reloj();
    if (fecha !== undefined) fechaCerrada(fecha, calendarioDiario(ahora));
    const recuperados = await recuperarEnvios(ahora, fecha);
    const resultado = await prepararDiario(ahora, fecha);
    const estados = { incierto: recuperados.changes };
    if (resultado !== 'inactivo') {
        for (let i = 0; i < 50; i++) {
            const trabajo = await reservarEnvio(reloj(), fecha);
            if (!trabajo) break;
            const estado = await enviarReporteDiario(trabajo, () => iniciarEnvio(trabajo, reloj()));
            if (estado && await finalizarEnvio(trabajo, estado, reloj())) {
                estados[estado] = (estados[estado] || 0) + 1;
            }
        }
    }
    return { resultado, estados };
}

async function ejecutar(args) {
    const [modo, slug, fecha] = args;
    if (!['--comprobar', '--ejecutar', '--revisar'].includes(modo) || args.length > 3
        || (modo === '--revisar' && (!slug || !fecha)) || (modo === '--ejecutar' && fecha !== undefined)) {
        throw new Error('Uso inválido');
    }
    const negocios = (await listarTenantsActivos()).filter(t => slug === undefined || t.slug === slug);
    if (slug !== undefined && !negocios.length) throw new Error('Negocio no disponible');
    for (const tenant of negocios) {
        try {
            const salida = await ejecutarConContextoTenant({ tenantId: tenant.tenant_id, tenant },
                () => procesarDiario({ comprobar: modo === '--comprobar', fecha }));
            if (modo === '--comprobar') {
                const { programacion, vencido, destinatarios, version, cambios } = salida;
                console.log(tenant.slug, { fecha: salida.fecha, programacion, vencido, destinatarios, version, cambios });
            } else {
                console.log(tenant.slug, salida);
                if (salida.estados.incierto || salida.estados.fallido) process.exitCode = 1;
            }
        } catch {
            console.error(tenant.slug, 'No se pudo procesar el diario.');
            process.exitCode = 1;
        }
    }
}

if (require.main === module) {
    ejecutar(process.argv.slice(2)).finally(cerrarPoolsPostgres).catch(() => {
        console.error('Revisa la conexión y los argumentos: --comprobar [negocio [fecha]], --ejecutar [negocio] o --revisar negocio fecha.');
        process.exitCode = 1;
    });
}

module.exports = { procesarDiario };
