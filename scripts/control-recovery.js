const { randomUUID } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { S3Client } = require('@aws-sdk/client-s3');
const { obtenerPool, cerrarPoolsPostgres } = require('../database/postgres');
const { prepararConexion, ejecutarPgDump, subirRespaldoS3 } = require('./backup-postgres');
const { ensayarControl } = require('./restore-postgres');
const { copiarAlCorte } = require('./recovery-snapshot');

async function respaldarControl(bucket) {
    const url = process.env.CONTROL_DATABASE_URL;
    const control = obtenerPool(url);
    const temporal = await mkdtemp(join(tmpdir(), 'programa-cajas-control-'));
    const cliente = new S3Client({ region: process.env.AWS_REGION });
    try {
        const id = new Date().toISOString().replace(/[-:.]/g, '') + '-' + randomUUID();
        const archivo = join(temporal, 'control-' + id + '.dump');
        const { env, database, datosSensibles } = await prepararConexion(url, temporal);
        const { rows: [base] } = await control.query(`
            SELECT current_database() = $1 AS correcta,
                   NOT EXISTS (SELECT 1 FROM public.control_tenants WHERE database_name = current_database()) AS separada
        `, [database]);
        if (!base.correcta || !base.separada) throw new Error('El registro central no está aislado.');
        const metadata = await copiarAlCorte(control, true,
            snapshot => ejecutarPgDump(archivo, env, datosSensibles, snapshot));
        const objeto = await subirRespaldoS3({ cliente, bucket, slug: 'control_plane', archivo, metadata });
        console.log(JSON.stringify({ evento: 'control_respaldado', ...objeto, corte: metadata.corte }));
        return objeto;
    } finally {
        cliente.destroy();
        await rm(temporal, { recursive: true, force: true });
    }
}

async function ejecutarControl(args) {
    const [accion, clave, version] = args;
    const copia = accion === 'backup' && args.length === 2;
    if (args.at(-1) !== '--apply' || (!copia && !(accion === 'restore' && args.length === 4))) {
        throw new Error('Uso: backup --apply | restore <clave de control> <VersionId> --apply');
    }
    const bucket = process.env.BACKUP_S3_BUCKET;
    if (!bucket || process.env.AWS_REGION !== 'us-east-2' || !process.env.CONTROL_DATABASE_URL ||
        (!copia && !process.env.RESTORE_DATABASE_URL)) throw new Error('Configuración de control incompleta.');
    try {
        return copia ? await respaldarControl(bucket) : await ensayarControl(clave, version, true);
    } finally {
        await cerrarPoolsPostgres();
    }
}

if (require.main === module) {
    ejecutarControl(process.argv.slice(2)).catch(() => {
        console.error('No se completó la operación aislada de control.');
        process.exitCode = 1;
    });
}

module.exports = { ejecutarControl };
