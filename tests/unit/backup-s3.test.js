const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PutObjectCommand } = require('@aws-sdk/client-s3');
const { subirRespaldoS3 } = require('../../scripts/backup-postgres');

const bucket = 'bucket-de-prueba';
const slug = 'cafeteria';
const nombre = 'caja-backup-cafeteria.dump';
const contenido = Buffer.from('PGDMP de prueba\n');
const checksum = createHash('sha256').update(contenido).digest('base64');

async function prepararArchivo(t) {
    const directorio = await mkdtemp(join(tmpdir(), 'backup-s3-'));
    t.after(() => rm(directorio, { recursive: true, force: true }));
    const archivo = join(directorio, nombre);
    await writeFile(archivo, contenido);
    return archivo;
}

test('sube el dump con prefijo del tenant, SSE-S3 y SHA-256', async (t) => {
    const archivo = await prepararArchivo(t);
    const send = t.mock.fn(async (comando) => {
        assert.ok(comando instanceof PutObjectCommand);
        const { Body, ...input } = comando.input;
        assert.deepEqual(input, {
            Bucket: bucket,
            Key: `${slug}/${nombre}`,
            ContentLength: contenido.length,
            ServerSideEncryption: 'AES256',
            ChecksumAlgorithm: 'SHA256',
            ChecksumSHA256: checksum
        });
        const bloques = [];
        for await (const bloque of Body) bloques.push(bloque);
        assert.deepEqual(Buffer.concat(bloques), contenido);
        return { ChecksumSHA256: checksum, VersionId: 'version-1' };
    });

    assert.deepEqual(await subirRespaldoS3({ cliente: { send }, bucket, slug, archivo }), {
        key: `${slug}/${nombre}`, versionId: 'version-1'
    });
    assert.equal(send.mock.callCount(), 1);
});

test('rechaza una subida a un bucket sin versionado efectivo', async (t) => {
    const archivo = await prepararArchivo(t);
    for (const VersionId of [undefined, 'null']) {
        const cliente = { async send() { return { ChecksumSHA256: checksum, VersionId }; } };
        await assert.rejects(
            subirRespaldoS3({ cliente, bucket, slug, archivo }),
            { message: 'S3 no confirmó una versión del respaldo PostgreSQL.' }
        );
    }
});

test('rechaza el fallo de subida y oculta rutas, URLs y credenciales', async (t) => {
    const archivo = await prepararArchivo(t);
    const errorS3 = new Error(`Fallo en ${archivo} al conectar a https://s3.example/?token=credencial-ficticia`);
    const cliente = { async send() { throw errorS3; } };

    await assert.rejects(subirRespaldoS3({ cliente, bucket, slug, archivo }), (error) => {
        assert.equal(error.message, 'No se pudo subir el respaldo PostgreSQL a S3.');
        assert.equal(error.cause, undefined);
        for (const valor of [archivo, 'https://', 'credencial-ficticia']) {
            assert.ok(!error.stack.includes(valor));
        }
        return true;
    });
});

test('rechaza un SHA-256 ausente o distinto del calculado', async (t) => {
    const archivo = await prepararArchivo(t);
    for (const respuesta of [{}, { ChecksumSHA256: 'incorrecto' }]) {
        const cliente = { async send() { return respuesta; } };
        await assert.rejects(
            subirRespaldoS3({ cliente, bucket, slug, archivo }),
            { message: 'S3 no confirmó el SHA-256 del respaldo PostgreSQL.' }
        );
    }
});
