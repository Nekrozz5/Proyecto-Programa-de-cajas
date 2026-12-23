const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { mkdtemp, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { Pool } = require('pg');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { conBasesPostgres, urlPruebas } = require('../postgres-fixture');
const { negocioDeSedes, verificarHistorial, prepararVersion, actualizar, abrirCaja } = require('../fixtures/migrations');
const { ejecutarMigracionesControl, ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { ejecutarControl } = require('../../scripts/control-recovery');
const { autorizarRecuperacion } = require('../../scripts/autorizar-recuperacion');
const { instalarInvitacionesEnPool, instalarSucursalesEnPool } = require('../../database/migraciones-tenant');
const { ejecutarRespaldos, ejecutarPgDump, prepararConexion } = require('../../scripts/backup-postgres');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { crearTokenSesion, verificarTokenSesion } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant } = require('../../server/tenancy/tenant-context');
const { obtenerTenantPorSlug, obtenerPoolTenant } = require('../../server/tenancy/tenant-registry');
const { ensayarCopia, validarRestauracion } = require('../../scripts/restore-postgres');

const a = 'cafeteria';

async function duplicar(plan, destino, origen = a) {
    const dir = await mkdtemp(join(tmpdir(), 'sesion-restaurada-'));
    try {
        const archivo = join(dir, 'corte.dump');
        const salida = await prepararConexion(plan[origen].url, dir);
        const entrada = await prepararConexion(plan[destino].url, await mkdtemp(join(dir, 'entrada-')));
        await ejecutarPgDump(archivo, salida.env, salida.datosSensibles);
        await promisify(execFile)('pg_restore', ['--dbname', entrada.database, '--no-password',
            '--single-transaction', '--no-owner', '--no-privileges', archivo], { env: entrada.env });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test('el control migrado fija la base una sola vez y su copia lógica no habilita negocios', async t => {
    if (!urlPruebas().searchParams.get('host')?.startsWith('/')) return t.skip('Requiere socket privado.');
    await conBasesPostgres(['control', 'uno', 'dos', 'duplicado'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await control.query(`CREATE TABLE control_tenants (
            tenant_id UUID PRIMARY KEY, slug text UNIQUE, nombre text, database_name text, estado text)`);
        await control.query(`INSERT INTO control_tenants VALUES (gen_random_uuid(), 'uno', 'Uno', $1, 'activo')`,
            [plan.uno.base]);
        await ejecutarMigracionesControl();
        const inicial = await obtenerTenantPorSlug('uno');
        assert.ok(inicial.base_oid && inicial.generacion_acceso);
        await duplicar(plan, 'duplicado', 'control');
        process.env.CONTROL_DATABASE_URL = plan.duplicado.url;
        await ejecutarMigracionesControl();
        assert.equal(await obtenerTenantPorSlug('uno'), null);
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await control.query('UPDATE control_tenants SET database_name=$1 WHERE slug=$2', [plan.dos.base, 'uno']);
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ uno: plan.dos.url });
        await ejecutarMigracionesControl();
        const cambiado = await obtenerTenantPorSlug('uno');
        assert.equal(cambiado.base_oid, inicial.base_oid);
        assert.equal(cambiado.generacion_acceso, inicial.generacion_acceso);
        await assert.rejects(obtenerPoolTenant(cambiado), { status: 503 });
    });
});

test('una restauración no rehabilita accesos ni cambia el turno del vecino', async t => {
    if (!urlPruebas().searchParams.get('host')?.startsWith('/')) return t.skip('Requiere socket privado.');
    const anterior = process.env;
    process.env = { ...anterior, SESSION_SECRET: randomUUID() };
    t.after(() => { process.env = anterior; });
    await conBasesPostgres(['control', a, 'vecino', 'copia', 'actual', 'final'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        const apuntar = base => {
            process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ [a]: plan[base].url, vecino: plan.vecino.url });
        };
        apuntar(a);
        await ejecutarMigracionesControl();
        for (const slug of [a, 'vecino']) await prepararNegocio(pools, plan, slug, 30);
        const tenant = await obtenerTenantPorSlug(a);
        const tenantId = tenant.tenant_id;
        const cajero = { tenantId, id: 2, nombre: 'Caja', rol: 'user', deviceId: 1 };
        const titular = { tenantId, id: 1, nombre: 'Titular', rol: 'propietario' };
        const otra = await crearTokenSesion({ ...cajero, tenantId: (await obtenerTenantPorSlug('vecino')).tenant_id });
        const turnos = await pools.vecino.query('SELECT * FROM cajas');
        const tokens = [await crearTokenSesion(cajero), await crearTokenSesion(titular)];
        for (const token of tokens) assert.ok(await verificarTokenSesion(token));
        await duplicar(plan, 'copia');
        await pools[a].query("UPDATE dispositivos_pos SET estado='revocado', revocado_en=now() WHERE id=1");
        await pools[a].query('UPDATE usuarios SET activo=0 WHERE id=2');
        await pools[a].query('UPDATE sesiones_admin SET revocada_en=now() WHERE usuario_id=1');
        for (const token of tokens) assert.equal(await verificarTokenSesion(token), null);
        const vigente = await crearTokenSesion(titular);
        assert.ok(await verificarTokenSesion(vigente));
        apuntar('copia');
        for (const token of tokens) {
            const valida = await ejecutarConContextoTenant({ tenant, tenantId, pool: pools.copia },
                () => verificarTokenSesion(token));
            assert.ok(!valida, 'la copia antigua rehabilitó una sesión revocada');
            assert.equal(await verificarTokenSesion(token), null);
        }
        await assert.rejects(obtenerPoolTenant(tenant), { status: 503 });
        await assert.rejects(crearTokenSesion(titular), { status: 503 });
        await assert.rejects(ejecutarConContextoTenant({ tenant, tenantId, pool: pools.copia },
            () => crearTokenSesion(cajero)), { status: 503 });
        const autorizar = nombre => autorizarRecuperacion([a, plan[nombre].base, '--apply']);
        const estado = valor => pools.control.query('UPDATE control_tenants SET estado=$2 WHERE tenant_id=$1',
            [tenantId, valor]);
        await assert.rejects(autorizar('copia'), /suspendido/);
        await estado('suspendido');
        await assert.rejects(autorizar('vecino'), /sin asignar/);
        await assert.rejects(autorizar('copia'), /diferencias/);
        await duplicar(plan, 'actual');
        const base = pools.actual;
        await base.query('UPDATE insumos SET stock_actual=stock_actual+1 WHERE id=1');
        await assert.rejects(autorizar('actual'), /diferencias/);
        await base.query('UPDATE insumos SET stock_actual=stock_actual-1 WHERE id=1');
        await base.query("SELECT nextval('usuarios_id_seq')");
        await assert.rejects(autorizar('actual'), /diferencias/);
        await base.query("SELECT setval('usuarios_id_seq', 2, true)");
        await base.query('ALTER TABLE costos_servicios DISABLE TRIGGER costos_servicios_inmutables');
        await assert.rejects(autorizar('actual'), /diferencias/);
        await base.query('ALTER TABLE costos_servicios ENABLE TRIGGER costos_servicios_inmutables');
        const antes = await autorizarRecuperacion([a, plan.actual.base]);
        assert.equal(antes.aplicado, false);
        await pools[a].query(`INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, monto,
            metodo_pago, monto_efectivo) VALUES (1, 1, 'ingreso', 10, 10, 'efectivo', 10)`);
        await pools[a].query(`INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
            VALUES (2, 'efectivo', 10)`);
        await assert.rejects(autorizar('actual'), /diferencias/);
        await duplicar(plan, 'final');
        assert.equal((await autorizar('final')).aplicado, true);
        assert.equal(await obtenerTenantPorSlug(a), null);
        await estado('activo');
        await ejecutarMigracionesControl();
        const nuevo = await obtenerTenantPorSlug(a);
        assert.notEqual(nuevo.generacion_acceso, tenant.generacion_acceso);
        assert.equal(nuevo.database_name, plan.final.base);
        await assert.rejects(obtenerPoolTenant(nuevo), { status: 503 });
        apuntar('final');
        assert.equal(await verificarTokenSesion(vigente), null);
        for (const token of tokens) assert.equal(await verificarTokenSesion(token), null);
        await assert.rejects(crearTokenSesion(cajero), { status: 401 });
        const ingreso = await crearTokenSesion(titular);
        assert.ok(await verificarTokenSesion(ingreso));
        await pools.control.query('UPDATE control_tenants SET generacion_acceso=gen_random_uuid() WHERE tenant_id=$1', [tenantId]);
        assert.equal(await verificarTokenSesion(ingreso), null);
        assert.ok(await verificarTokenSesion(otra));
        assert.deepEqual((await pools.vecino.query('SELECT * FROM cajas')).rows, turnos.rows);
    });
});

async function prepararNegocio(pools, plan, slug, version) {
    const db = pools[slug];
    const tenant = randomUUID();
    const historial = await prepararVersion(db, version === 29 ? 29 : 11);
    await db.query('INSERT INTO configuracion_negocio (id, nombre_negocio, emite_factura) VALUES (1, $1, $2)',
        [slug, Number(slug === a)]);
    await db.query(`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
        VALUES ($1,'Titular','titular','propietario',''), ($1,$2,'operador','user','')`, [tenant, slug]);
    await db.query('INSERT INTO cajas_fisicas (nombre) VALUES ($1)', [slug]);
    await db.query('INSERT INTO cajas (usuario_id, caja_fisica_id, monto_inicial) VALUES (2, 1, 100)');
    const importe = slug === a ? 30 : 70;
    const documento = version === 29 ? ['recibo', null, null, ''] : ['factura', slug, '1', 'prueba-' + slug];
    await db.query(`INSERT INTO movimientos (caja_id, usuario_id, tipo, subtotal_bruto, monto, metodo_pago,
            monto_efectivo, monto_qr, tipo_comprobante, fiscal_ambito, nro_factura, cuf_autorizacion)
        VALUES (1, 2, 'ingreso', $1, $1, 'mixto', 10, $2, $3, $4, $5, $6)`,
    [importe, importe - 10, ...documento]);
    await db.query(`INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
        VALUES (1, 'efectivo', 10), (1, 'qr', $1)`, [importe - 10]);
    await db.query("INSERT INTO productos (nombre, precio, costo, tipo_inventario) VALUES ($1,$2,2,'receta')", [slug, importe / 2]);
    await db.query(`INSERT INTO detalle_movimientos (movimiento_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal)
        VALUES (1, 1, 2, $1, 2, $2)`, [importe / 2, importe]);
    const saldo = slug === a ? 8 : 40;
    await db.query(`INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad)
        VALUES ($1, 'unidades', $2, 2)`, [slug, saldo]);
    await db.query(`INSERT INTO movimientos_insumos (insumo_id, movimiento_id, tipo, cantidad, stock_resultante,
            costo_unitario, costo_promedio_resultante, monto_total_compra)
        VALUES (1,NULL,'compra',$1,$1,2,2,$2), (1,1,'consumo_venta',2,$3,2,2,0)`, [saldo + 2, (saldo + 2) * 2, saldo]);

    if (version === 30) {
        await actualizar(db, historial);
        if (slug === a) await instalarInvitacionesEnPool(db);
        await db.query("UPDATE productos SET codigo_barras = '000123', codigo_producto_fiscal = $1 WHERE id = 1", [slug]);
        await db.query(`INSERT INTO productos (nombre, precio, activo, codigo_barras)
            VALUES ('Baja', 2, 0, $1), ('Alta', 2, 1, upper($1)), ('Sin código', 2, 1, NULL)`, [slug]);
    }
    await db.query("INSERT INTO cajas_fisicas (nombre, activa) VALUES ('Retirada', 0)");
    await db.query(`INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
        VALUES ($1, $2, 'sintética', 'activo', 1)`, [tenant, slug]);
    await db.query(`INSERT INTO costos_servicios (tenant_id, nombre, mes, tipo, centavos, usuario_id)
        VALUES ($1, 'Luz', '2026-12-01', 'fijo', $2, 1)`, [tenant, importe * 100]);
    await pools.control.query(`INSERT INTO control_tenants (tenant_id, nombre, slug, database_name, schema_version)
        VALUES ($1, $2, $2, $3, $4)`, [tenant, slug, plan[slug].base, version]);
}

// Inventario del corte independiente de las consultas del restaurador. Solo datos sintéticos.
async function inventario(db, version) {
    const datos = { historial: await verificarHistorial(db, version) };
    for (const tabla of ['configuracion_negocio', 'usuarios', 'dispositivos_pos', 'solicitudes_fiscales',
        'cajas_fisicas', 'cajas', 'productos', 'movimientos', 'movimientos_pagos', 'detalle_movimientos',
        'insumos', 'movimientos_insumos', 'costos_servicios']) {
        datos[tabla] = (await db.query(`SELECT * FROM public.${tabla} ORDER BY id`)).rows;
    }
    datos.extensiones = (await db.query('SELECT extname, extversion FROM pg_extension ORDER BY extname')).rows;
    datos.invitaciones = (await db.query("SELECT to_regclass('public.invitaciones_primer_propietario') IS NOT NULL AS existe")).rows[0].existe;
    return datos;
}

function almacenamientoLocal(t) {
    const objetos = new Map();
    t.mock.method(S3Client.prototype, 'send', async comando => {
        const { Key, Body, ChecksumSHA256, VersionId } = comando.input;
        if (comando instanceof PutObjectCommand) {
            const bloques = [];
            for await (const bloque of Body) bloques.push(bloque);
            const bytes = Buffer.concat(bloques);
            assert.equal(bytes.subarray(0, 5).toString(), 'PGDMP');
            assert.equal(createHash('sha256').update(bytes).digest('base64'), ChecksumSHA256);
            const objeto = { bytes, ChecksumSHA256, VersionId: randomUUID(), Metadata: comando.input.Metadata };
            objetos.set(Key, objeto);
            return { VersionId: objeto.VersionId, ChecksumSHA256 };
        }
        assert.ok(comando instanceof GetObjectCommand);
        assert.equal(comando.input.ChecksumMode, 'ENABLED');
        const objeto = objetos.get(Key);
        assert.equal(VersionId, objeto.VersionId);
        return { ...objeto, VersionId: objeto.versionDevuelta ?? VersionId, Body: Readable.from([objeto.bytes]) };
    });
    return objetos;
}

test('control independiente · compara cada fila del corte y retira solo su temporal aun ante fallos', async t => {
    if (!process.env.POSTGRES_TEST_URL || !urlPruebas().searchParams.get('host')?.startsWith('/')) {
        return t.skip('Se requiere PostgreSQL desechable por socket privado.');
    }
    const anterior = process.env;
    const dir = await mkdtemp(join(tmpdir(), 'control-copias-'));
    t.after(async () => {
        process.env = anterior;
        await rm(dir, { recursive: true, force: true });
    });
    process.env = { PATH: anterior.PATH, NODE_ENV: 'test', POSTGRES_TEST_URL: anterior.POSTGRES_TEST_URL,
        RESTORE_DATABASE_URL: anterior.POSTGRES_TEST_URL, TMPDIR: dir, BACKUP_S3_BUCKET: 'prueba-control',
        AWS_REGION: 'us-east-2', AWS_EC2_METADATA_DISABLED: 'true' };
    const objetos = almacenamientoLocal(t);
    const eventos = [];
    t.mock.method(console, 'log', linea => eventos.push(JSON.parse(linea)));
    await conBasesPostgres(['control', 'operativa'], async ({ control }, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        await control.query(`INSERT INTO control_tenants (tenant_id,nombre,slug,database_name,estado,schema_version)
            VALUES (gen_random_uuid(),'Sintético','cafeteria',$1,'activo',29),
                   (gen_random_uuid(),'Suspendido','otro','otro','suspendido',29)`, [plan.operativa.base]);
        const bases = async () => (await control.query('SELECT oid,datname FROM pg_database ORDER BY oid')).rows;
        const antes = await bases();
        await assert.rejects(ejecutarControl(['backup']), /Uso/);
        await assert.rejects(ejecutarControl(['restore', 'cafeteria/caja-backup-x.dump', 'a', '--apply']), /Uso/);
        for (const extendido of [false, true]) {
            if (extendido) await ejecutarMigracionesPlataforma();
            if (extendido) await control.query(`
                INSERT INTO control_tenants (tenant_id,nombre,slug,database_name,estado)
                SELECT gen_random_uuid(),'Ensayo','retirado-'||i,'archivo_'||i,'archivado'
                FROM generate_series(1,1024) AS i
            `);
            const { key, versionId } = await ejecutarControl(['backup', '--apply']);
            const objeto = objetos.get(key);
            assert.match(key, /^control_plane\/control-/);
            assert.equal(objeto.Metadata.version, 'control');
            const args = ['restore', key, versionId, '--apply'];
            await control.query("UPDATE control_tenants SET nombre=nombre || 'X' WHERE slug='cafeteria'");
            const resultado = await ejecutarControl(args);
            assert.equal(resultado.coincide, true);
            assert.equal(resultado.tablas, extendido ? 8 : 1);
            assert.equal(resultado.registros, extendido ? 1026 : 2);
            assert.deepEqual(await bases(), antes);
            objeto.Metadata.inventario = '0'.repeat(64);
            await assert.rejects(ejecutarControl(args), /inventario/);
            assert.deepEqual(await bases(), antes);
        }
        assert.equal(eventos.filter(e => e.evento === 'temporal_eliminada').length, 4);
        assert.deepEqual(await readdir(dir), []);
        assert.equal((await control.query("SELECT nombre FROM control_tenants WHERE slug='cafeteria'")).rows[0].nombre,
            'SintéticoXX');
    });
});

test('migración v29 a v30 · conserva el corte anterior, el posterior y la coincidencia con el control', async t => {
    if (!process.env.POSTGRES_TEST_URL || !urlPruebas().searchParams.get('host')?.startsWith('/')) {
        return t.skip('Se requiere PostgreSQL desechable por socket privado.');
    }
    const anterior = process.env;
    const dir = await mkdtemp(join(tmpdir(), 'pos-migracion-'));
    t.after(async () => {
        process.env = anterior;
        await rm(dir, { recursive: true, force: true });
    });
    process.env = { PATH: anterior.PATH, NODE_ENV: 'test', POSTGRES_TEST_URL: anterior.POSTGRES_TEST_URL,
        RESTORE_DATABASE_URL: anterior.POSTGRES_TEST_URL, BACKUP_DIR: dir, TMPDIR: dir,
        BACKUP_S3_BUCKET: 'prueba-local', AWS_REGION: 'us-east-2', AWS_EC2_METADATA_DISABLED: 'true' };
    const objetos = almacenamientoLocal(t);
    const eventos = [];
    t.mock.method(console, 'log', linea => eventos.push(JSON.parse(linea)));
    const negocios = [a, 'tresaromas'];
    await conBasesPostgres(['control', ...negocios], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify(Object.fromEntries(negocios.map(s => [s, plan[s].url])));
        await ejecutarMigracionesControl();
        const antes = {};
        for (const slug of negocios) {
            await prepararNegocio(pools, plan, slug, 29);
            antes[slug] = await inventario(pools[slug], 29);
        }
        const bases = async () => (await pools.control.query('SELECT oid,datname FROM pg_database ORDER BY oid')).rows;
        const iniciales = await bases();
        async function ensayar(version) {
            await ejecutarRespaldos('--all');
            const copias = eventos.filter(e => e.key && e.tenant && e.esquema === 'v' + version);
            assert.equal(copias.length, 2);
            const { key, versionId } = await ejecutarControl(['backup', '--apply']);
            const control = await ejecutarControl(['restore', key, versionId, '--apply']);
            assert.equal(control.registros, 2);
            for (const copia of copias) {
                const sonda = negocios.find(s => s !== copia.tenant);
                const resultado = await ensayarCopia({ ...copia, sonda, confirmado: true });
                assert.equal(resultado.coincide, true);
                assert.equal(resultado.migraciones, version);
                assert.deepEqual(await bases(), iniciales);
            }
            return copias;
        }
        const previas = await ensayar(29);
        for (const slug of negocios) {
            await actualizar(pools[slug], antes[slug].historial);
            const despues = await inventario(pools[slug], 30);
            await actualizar(pools[slug], despues.historial);
            assert.deepEqual(despues.productos, antes[slug].productos.map(p => ({ ...p, codigo_barras: null })));
            assert.deepEqual(despues, { ...antes[slug], productos: despues.productos, historial: despues.historial });
            const cambio = await pools.control.query(`UPDATE control_tenants SET schema_version=30
                WHERE slug=$1 AND schema_version=29 AND ultimo_backup_exitoso IS NOT NULL`, [slug]);
            assert.equal(cambio.rowCount, 1);
        }
        await ensayar(30);
        assert.equal(objetos.size, 6);
        const solicitud = { ...previas[0], sonda: negocios.find(s => s !== previas[0].tenant), confirmado: true };
        await assert.rejects(ensayarCopia({ ...solicitud, esquema: 'v30' }), /corte/);
        assert.equal((await ensayarCopia(solicitud)).migraciones, 29);
        assert.deepEqual(await bases(), iniciales);
        assert.deepEqual(await readdir(dir), []);
    });
});

for (const [version, segundo] of [[29, 'tresaromas'], [30, 'tresaromas'], [30, 'verificacion-rds']]) {
    test(`BKP-001 · v${version} restaura en ambos sentidos entre ${a} y ${segundo} sin interrumpir al otro negocio`,
        t => probarRecuperacion(t, version, segundo));
}

async function probarRecuperacion(t, version, b) {
    const esquema = `v${version}`;
    const sondaPara = slug => b === 'verificacion-rds' ? undefined : (slug === a ? b : a);
    if (!process.env.POSTGRES_TEST_URL || !urlPruebas().searchParams.get('host')?.startsWith('/')) {
        return t.skip('Se requiere PostgreSQL desechable por socket privado.');
    }
    const anterior = process.env;
    const codigo = process.exitCode;
    const directorio = await mkdtemp(join(tmpdir(), 'pos-restore-'));
    t.after(async () => {
        process.env = anterior;
        process.exitCode = codigo;
        await rm(directorio, { recursive: true, force: true });
    });
    process.env = {
        PATH: anterior.PATH, NODE_ENV: 'test', POSTGRES_TEST_URL: anterior.POSTGRES_TEST_URL,
        RESTORE_DATABASE_URL: anterior.POSTGRES_TEST_URL, BACKUP_DIR: directorio, TMPDIR: directorio,
        BACKUP_S3_BUCKET: 'prueba-local', AWS_REGION: 'us-east-2', AWS_EC2_METADATA_DISABLED: 'true'
    };
    const objetos = almacenamientoLocal(t);
    const eventos = [];
    t.mock.method(console, 'log', linea => eventos.push(JSON.parse(linea)));
    await conBasesPostgres(['control', a, b], async (pools, plan) => {
        const { control } = pools;
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ [a]: plan[a].url, [b]: plan[b].url });
        await ejecutarMigracionesControl();
        const cortes = {};
        for (const slug of [a, b]) {
            await prepararNegocio(pools, plan, slug, version);
            cortes[slug] = await inventario(pools[slug], version);
            const corte = cortes[slug];
            if (version === 30) assert.deepEqual(corte.productos.map(p => p.codigo_barras), ['000123', slug, slug.toUpperCase(), null]);
            else assert.equal('codigo_barras' in corte.productos[0], false);
            assert.deepEqual(corte.cajas_fisicas.map(c => c.activa), [1, 0]);
            assert.deepEqual(corte.movimientos_pagos.map(p => [p.metodo_pago, p.monto]),
                [['efectivo', '10'], ['qr', slug === a ? '20' : '60']]);
        }
        assert.deepEqual(cortes[a].solicitudes_fiscales.map(s => [s.proveedor, s.estado]),
            version === 30 ? [['historico', 'emitida']] : []);
        assert.deepEqual(cortes[b].solicitudes_fiscales, []);
        assert.notEqual(cortes[a].usuarios[0].tenant_id, cortes[b].usuarios[0].tenant_id);
        assert.equal(cortes[a].movimientos[0].id, cortes[b].movimientos[0].id);
        assert.deepEqual([cortes[a].movimientos[0].monto, cortes[b].movimientos[0].monto], ['30', '70']);
        assert.deepEqual([cortes[a].insumos[0].stock_actual, cortes[b].insumos[0].stock_actual], [8, 40]);
        const corteUtc = new Date().toISOString();
        await ejecutarRespaldos('--all');
        const copias = eventos.filter(e => e.estado === 'ok' && e.key);
        assert.equal(copias.length, 2);
        const registro = async () => (await control.query('SELECT * FROM control_tenants ORDER BY slug')).rows;
        const bases = async () => (await control.query('SELECT datname, oid FROM pg_database ORDER BY oid')).rows;
        const esperado = await registro();
        const iniciales = await bases();
        async function comprobarConservacion() {
            assert.deepEqual(await registro(), esperado);
            assert.deepEqual(await bases(), iniciales);
            for (const slug of [a, b]) assert.deepEqual(await inventario(pools[slug], version), cortes[slug]);
            assert.deepEqual(await readdir(directorio), []);
            assert.equal(process.exitCode, codigo);
        }
        for (const { key, versionId, tenant } of copias) {
            eventos.length = 0;
            const inicio = Date.now();
            let comparada = false;
            const solicitud = { key, versionId, esquema, sonda: sondaPara(tenant), confirmado: true };
            await ensayarCopia(solicitud, async (cliente, copia) => {
                const { nombre, oid } = copia;
                assert.match(nombre, /^restore_[a-z_]+_[0-9a-f]{32}$/);
                assert.equal((await cliente.query('SELECT current_database() AS base')).rows[0].base, nombre);
                assert.equal((await cliente.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
                assert.deepEqual((await bases()).filter(x => x.datname === nombre), [{ datname: nombre, oid }]);
                assert.deepEqual(await registro(), esperado);
                assert.ok(!esperado.some(x => x.database_name === nombre));
                assert.deepEqual(await inventario(cliente, version), cortes[tenant]);
                await assert.rejects(validarRestauracion(cliente, { ...copia, oid: 0 }), new RegExp(esquema));
                const otroEsquema = version === 29 ? 'v30' : 'v29';
                await assert.rejects(validarRestauracion(cliente, { ...copia, esquema: otroEsquema }), new RegExp(otroEsquema));
                await assert.rejects(validarRestauracion(cliente, { ...copia, nombre: plan[tenant].base }), /datos del negocio/);
                await assert.rejects(validarRestauracion(cliente, { ...copia, esquema: 'v10' }), /v10/);
                await assert.rejects(validarRestauracion(cliente, { ...copia, esquema: 'v9' }), /v9/);
                comparada = true;
            });
            assert.ok(comparada);
            assert.equal(eventos.at(-1).evento, 'restauracion_verificada');
            const lecturas = eventos.filter(e => e.evento === 'lectura_segundo_tenant');
            assert.deepEqual([...new Set(lecturas.map(e => e.fase))], ['antes', 'durante', 'despues', 'despues_de_eliminar']);
            assert.ok(lecturas.every(e => e.estado === 'ok' && e.tenant === (tenant === a ? b : a)));
            const solapadas = eventos.find(e => e.evento === 'lecturas_solapadas').cantidad;
            assert.ok(solapadas > 0);
            const instante = evento => Date.parse(eventos.find(e => e.evento === evento).utc);
            const duracion = instante('pg_restore_fin') - instante('pg_restore_inicio');
            const final = eventos.at(-1);
            assert.match(key, /-s1-\d{8}T/);
            assert.equal(objetos.get(key).Metadata.version, esquema);
            assert.equal(final.corte, objetos.get(key).Metadata.corte);
            assert.equal(final.coincide, true);
            assert.ok(final.tablas > 13);
            const eventoValidacion = `esquema_${esquema}_verificado`;
            const validacion = eventos.find(e => e.evento === eventoValidacion);
            assert.equal(validacion.movimientos_sin_desglose, '0');
            assert.equal(validacion.pagos_validos, true);
            t.diagnostic(`${tenant} · corte ${corteUtc} · ${objetos.get(key).bytes.length} bytes · ${final.destino} OID ${final.oid}`
                + ` · ciclo ${Date.now() - inicio} ms · hasta validar SHA ${instante('dump_verificado') - inicio} ms`
                + ` · pg_restore ${duracion} ms · hasta verificación ${instante(eventoValidacion) - instante('pg_restore_fin')} ms`
                + ` · cotejo y retirada ${instante('temporal_eliminada') - instante(eventoValidacion)} ms`
                + ` · lecturas solapadas ${solapadas}`);
            await comprobarConservacion();
        }

        const { key, versionId } = copias.find(c => c.tenant === a);
        const original = objetos.get(key);
        const otra = objetos.get(copias.find(c => c.tenant === b).key);
        async function rechazar(cambios, error, creada, cotejos = 0) {
            eventos.length = 0;
            objetos.set(key, { ...original, ...cambios });
            const cotejar = t.mock.fn();
            await assert.rejects(ensayarCopia({ key, versionId, esquema, sonda: sondaPara(a), confirmado: true }, cotejar), error);
            objetos.set(key, original);
            assert.equal(cotejar.mock.callCount(), cotejos);
            assert.equal(eventos.some(e => e.evento === 'restauracion_verificada'), false);
            assert.equal(eventos.some(e => e.evento === 'creacion_temporal_inicio'), creada);
            assert.equal(eventos.some(e => e.evento === 'pg_restore_inicio'), creada);
            assert.equal(eventos.some(e => e.evento === 'temporal_eliminada'), creada);
            await comprobarConservacion();
        }
        await rechazar({ bytes: original.bytes.subarray(1) }, /SHA-256/, false);
        await rechazar({ versionDevuelta: 'otra' }, /versión descargada/, false);
        await rechazar({ ChecksumSHA256: undefined }, /SHA-256/, false);
        await rechazar({ Metadata: undefined }, /corte/, false);
        await rechazar({ Metadata: { ...original.Metadata, version: 'v10' } }, /corte/, false);
        await rechazar({ Metadata: { ...original.Metadata, inventario: '0'.repeat(64) } }, /inventario/, true);
        // El checksum es válido, pero no lo son el formato o la identidad del negocio.
        const bytes = Buffer.from('archivo inválido');
        await rechazar({ bytes, ChecksumSHA256: createHash('sha256').update(bytes).digest('base64') }, /pg_restore falló/, true);
        await rechazar({ bytes: otra.bytes, ChecksumSHA256: otra.ChecksumSHA256 }, /datos del negocio/, true);
        // Simular una sola lectura fallida de B en cada fase sin dejar B fuera de servicio.
        for (const [inicioFase, fase, error] of [
            ['pg_restore_inicio', 'durante', /continuidad/],
            ['pg_restore_fin', 'despues', /lectura final/],
            ['temporal_eliminada', 'despues_de_eliminar', /lectura final/]
        ]) {
            let pendiente = true;
            const consultar = Pool.prototype.query;
            const sonda = t.mock.method(Pool.prototype, 'query', function (...args) {
                if (pendiente && this.options.connectionString === plan[b].url && eventos.some(e => e.evento === inicioFase)) {
                    pendiente = false;
                    return Promise.reject(new Error('Lectura interrumpida'));
                }
                return consultar.apply(this, args);
            });
            try {
                await rechazar({}, error, true, fase === 'durante' ? 0 : 1);
                assert.deepEqual(eventos.filter(e => e.estado === 'error').map(e => e.fase), [fase]);
            } finally {
                sonda.mock.restore();
            }
        }
        // Una sonda cruzada debe detener la recuperación antes de crear el destino.
        process.env.TENANT_DATABASE_URLS_JSON = JSON.stringify({ [a]: plan[a].url, [b]: plan[a].url });
        await rechazar({}, /lectura inicial/, false);
    });
}

for (const [version, error] of [[29, /estructura incompatible con v29/], [30, /barras/]]) {
    test(`anotar v${version} sin aplicar su migración no acredita la estructura`, async t => {
        if (!process.env.POSTGRES_TEST_URL) return t.skip('Se requiere PostgreSQL de pruebas.');
        await conBasesPostgres(['incompleta'], async ({ incompleta }) => {
            await prepararVersion(incompleta, version - 1);
            await abrirCaja(incompleta);
            await incompleta.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
            const { rows: [datos] } = await incompleta.query(`
                SELECT datname AS nombre, oid, (SELECT tenant_id FROM usuarios) AS tenant_id
                FROM pg_database WHERE datname = current_database()
            `);
            await assert.rejects(validarRestauracion(incompleta, {
                nombre: datos.nombre, oid: datos.oid, origen: { tenant_id: datos.tenant_id }, esquema: `v${version}`
            }), error);
        });
    });
}

test('v30 rechaza historiales y datos incoherentes aunque coincidan los conteos', async t => {
    if (!process.env.POSTGRES_TEST_URL) return t.skip('Se requiere PostgreSQL de pruebas.');
    const eventos = [];
    t.mock.method(console, 'log', linea => eventos.push(JSON.parse(linea)));
    await conBasesPostgres(['control', 'muestra'], async (pools, plan) => {
        process.env.CONTROL_DATABASE_URL = plan.control.url;
        await ejecutarMigracionesControl();
        const acta = await negocioDeSedes(pools, plan, 'muestra');
        const db = pools.muestra;
        const { rows: [identidad] } = await db.query('SELECT datname AS nombre, oid FROM pg_database WHERE datname = current_database()');
        const copia = { ...identidad, esquema: 'v30', origen: { tenant_id: acta.tenantId } };
        const cliente = await db.connect();
        try {
            // Una base v30 con el último asiento oculto no es una copia v29.
            await cliente.query('BEGIN');
            try {
                await cliente.query('DELETE FROM schema_migrations WHERE version = 30');
                await assert.rejects(validarRestauracion(cliente, { ...copia, esquema: 'v29' }), /productos incompatible con v29/);
            } finally {
                await cliente.query('ROLLBACK');
            }
            // El histórico sin desglose se conserva. Si hay pagos, deben cuadrar al centavo.
            await cliente.query('BEGIN');
            try {
                const { rows: [venta] } = await cliente.query(`INSERT INTO movimientos
                    (caja_id, usuario_id, tipo, monto, metodo_pago, monto_efectivo)
                    VALUES (1, 2, 'ingreso', 17.25, 'efectivo', 17.25) RETURNING id`);
                await validarRestauracion(cliente, copia);
                assert.equal(eventos.at(-1).movimientos_sin_desglose, '1');
                await cliente.query(`INSERT INTO movimientos_pagos (movimiento_id, metodo_pago, monto)
                    VALUES ($1, 'efectivo', 17.24)`, [venta.id]);
                await assert.rejects(validarRestauracion(cliente, copia), /pagos/);
            } finally {
                await cliente.query('ROLLBACK');
            }
            // Cada incoherencia se prepara en una transacción aparte sobre el fixture aislado.
            for (const [cambio, error] of [
                ['UPDATE schema_migrations SET version = 31 WHERE version = 29', /historial/],
                ['INSERT INTO schema_migrations (version) VALUES (31)', /historial/],
                ['UPDATE cajas_fisicas SET activa = 0 WHERE id = 1', /estructura/],
                [`INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, rol, pin_o_password)
                    SELECT CASE WHEN n = 11 THEN gen_random_uuid() ELSE u.tenant_id END,
                        'Operador ' || n, 'usuario' || n, 'user', ''
                    FROM usuarios u CROSS JOIN generate_series(1,11) n WHERE u.id = 1 ORDER BY n`, /datos del negocio/],
                [`INSERT INTO avisos (tenant_id, origen, incidencia, prioridad, insumo_id)
                    VALUES (gen_random_uuid(), 'stock', 'prueba', 'alta', 1)`, /otro negocio/],
                ['UPDATE insumos SET stock_actual = 9 WHERE id = 1', /saldos/]
            ]) {
                await cliente.query('BEGIN');
                try {
                    await cliente.query(cambio);
                    await assert.rejects(validarRestauracion(cliente, copia), error);
                } finally {
                    await cliente.query('ROLLBACK');
                }
            }
        } finally {
            cliente.release();
        }
        await validarRestauracion(db, copia);
        await instalarSucursalesEnPool(db, acta);
        await validarRestauracion(db, copia);
        await instalarSucursalesEnPool(db, acta, { operacion: true });
        await validarRestauracion(db, copia);
    });
});
