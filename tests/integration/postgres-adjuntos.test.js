const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const sharp = require('sharp');
const { conBasesPostgres, contextoOperativo } = require('../postgres-fixture');
const { VERSION_VIGENTE } = require('../fixtures/migrations');
const { ejecutarMigracionesControl } = require('../../database/migraciones-control');
const { crearEsquemaDePrueba, ejecutarMigracionesEnPool } = require('../../database/migraciones-tenant');
const { crearTenant } = require('../../server/tenancy/tenant-registry');
const { crearTokenSesion, revocarSesionesAdministrativas } = require('../../server/lib/sesion');
const { ejecutarConContextoTenant } = require('../../server/repositories/db');
const { crearInsumo, registrarCompraInsumo, corregirCompraInsumo } = require('../../server/repositories/inventario.repo');

test('Adjuntos v22 conserva compras al actualizar v21, revierte y admite reaplicación', () =>
    conBasesPostgres(['anterior'], async ({ anterior }) => {
        await crearEsquemaDePrueba(anterior, 21);
        await anterior.query(`
            INSERT INTO insumos (nombre, unidad_medida, stock_actual, costo_por_unidad) VALUES ('Papel', 'kg', 2, 10);
            INSERT INTO movimientos_insumos (insumo_id, tipo, cantidad, costo_unitario, monto_total_compra)
            VALUES (1, 'compra', 2, 10, 20)
        `);
        const historial = async () => (await anterior.query('SELECT * FROM schema_migrations ORDER BY version')).rows;
        const compras = async () => (await anterior.query('SELECT * FROM movimientos_insumos')).rows;
        const antes = await historial();
        const originales = await compras();
        await assert.rejects(ejecutarMigracionesEnPool(anterior, () => { throw new Error('Fallo simulado v22'); }),
            /Fallo simulado v22/);
        assert.deepEqual(await historial(), antes);
        assert.equal((await anterior.query("SELECT to_regclass('adjuntos_compra') AS tabla")).rows[0].tabla, null);
        assert.equal(await ejecutarMigracionesEnPool(anterior), VERSION_VIGENTE);
        const despues = await historial();
        assert.deepEqual(despues.slice(0, 21), antes);
        assert.equal(despues.length, VERSION_VIGENTE);
        assert.equal(despues[21].version, 22);
        await ejecutarMigracionesEnPool(anterior);
        assert.deepEqual(await historial(), despues);
        assert.deepEqual(await compras(), originales);
        assert.deepEqual((await anterior.query('SELECT id FROM adjuntos_compra')).rows, []);
    })
);

async function prepararNegocio(pool, slug, databaseName) {
    const tenant = await crearTenant({ nombre: slug, slug, databaseName });
    await ejecutarMigracionesEnPool(pool);
    const contexto = contextoOperativo(pool, slug, tenant.tenant_id);
    return ejecutarConContextoTenant(contexto, async () => {
        await pool.query(`
            INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, 'Admin', 'admin', '', 'admin'), ($1, 'Caja', 'caja', '', 'user');
        `, [contexto.tenantId]);
        await pool.query(`
            INSERT INTO dispositivos_pos (tenant_id, nombre, clave_publica, estado, creado_por)
            VALUES ($1, 'Terminal', 'prueba', 'activo', 1)
        `, [contexto.tenantId]);
        const token = await crearTokenSesion({ tenantId: contexto.tenantId, id: 1, nombre: 'Admin', rol: 'admin' });
        const caja = await crearTokenSesion({ tenantId: contexto.tenantId, id: 2, nombre: 'Caja', rol: 'user', deviceId: 1 });
        const insumoId = await crearInsumo('Papel', 'kg', 0, 0);
        const { compraId } = await registrarCompraInsumo(insumoId, 2, 20, 'Compra', 'Prueba', {
            usuarioId: 1, conFactura: true, nroFacturaCompra: 'ABC-7', proveedorNit: '123456'
        });
        return { contexto, slug, token, caja, compraId, insumoId };
    });
}

function solicitud(negocio, opciones = {}) {
    const { slug, compraId, token } = negocio;
    const { body, tipo = 'image/png', extra = '', sesion = token, cabeceras = {} } = opciones;
    const host = `${slug}.localhost:${process.env.PORT || 3000}`;
    return new Request(`http://${host}/api/adjuntos?compraId=${compraId}${extra}`, {
        method: body === undefined ? 'GET' : 'POST', body, duplex: 'half',
        headers: {
            host, origin: `http://${host}`, ...(sesion ? { cookie: 'pos_session=' + sesion } : {}),
            'content-type': tipo, 'x-adjunto-compra': '1', ...cabeceras
        }
    });
}

async function rechazo(promesa, status, codigo) {
    const respuesta = await promesa;
    const datos = await respuesta.json();
    assert.equal(respuesta.status, status, JSON.stringify(datos));
    assert.equal(respuesta.headers.get('cache-control'), 'private, no-store');
    assert.equal(datos.ok, false);
    assert.equal(datos.codigo, codigo);
    assert.deepEqual(Object.keys(datos).sort(), ['codigo', 'error', 'ok']);
}

function sintetica(width, height, background = '#ff0000') {
    return sharp({ create: { width, height, channels: 3, background } });
}

test('Fotos de compra privadas mediante la ruta con dos negocios y sesiones propias', async (t) => {
    const { GET, POST } = await import('../../app/api/adjuntos/route.js');
    const entorno = ['TENANCY_MODE', 'TENANT_HOST_SUFFIX', 'SESSION_SECRET'].map(k => [k, process.env[k]]);
    t.after(() => {
        for (const [k, v] of entorno) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
    await conBasesPostgres(['control', 'uno', 'dos'], async (pools, plan) => {
        Object.assign(process.env, {
            CONTROL_DATABASE_URL: plan.control.url, TENANCY_MODE: 'AWS_MULTI_TENANT', TENANT_HOST_SUFFIX: 'localhost',
            TENANT_DATABASE_URLS_JSON: JSON.stringify({ uno: plan.uno.url, dos: plan.dos.url }),
            SESSION_SECRET: randomBytes(32).toString('hex')
        });
        await ejecutarMigracionesControl();
        const a = await prepararNegocio(pools.uno, 'uno', plan.uno.base);
        const b = await prepararNegocio(pools.dos, 'dos', plan.dos.base);
        assert.equal(a.compraId, b.compraId);
        const png = await sintetica(24, 12).png().toBuffer();
        const subir = (body, opciones) => POST(solicitud(a, { body, ...opciones }));
        const listar = async negocio => (await (await GET(solicitud(negocio))).json()).data;
        const compras = async () => (await pools.uno.query('SELECT * FROM movimientos_insumos ORDER BY id')).rows;
        const originales = await compras();
        const ids = async () => (await pools.uno.query('SELECT id FROM adjuntos_compra ORDER BY creado_en')).rows.map(r => r.id);
        const verificarCompra = async () => {
            assert.deepEqual(await compras(), originales);
            const { rows } = await pools.uno.query(`
                SELECT cantidad::int, monto_total_compra::int, con_factura, nro_factura_compra,
                       datos_fiscales_pendientes, fecha_factura, stock_actual::int, costo_por_unidad::int
                FROM movimientos_insumos m JOIN insumos i ON m.insumo_id = i.id WHERE m.tipo = 'compra'
            `);
            assert.deepEqual(rows, [{
                cantidad: 2, monto_total_compra: 20, con_factura: 1, nro_factura_compra: 'ABC-7',
                datos_fiscales_pendientes: true, fecha_factura: null, stock_actual: 2, costo_por_unidad: 10
            }]);
        };

        await rechazo(GET(solicitud(a, { sesion: null })), 401, 'SESION_INVALIDA');
        await rechazo(GET(solicitud(a, { sesion: a.caja })), 403, 'ACCESO_DENEGADO');
        await rechazo(subir(png, { sesion: a.caja }), 403, 'ACCESO_DENEGADO');
        await rechazo(subir(png, { sesion: b.token }), 401, 'SESION_INVALIDA');
        await rechazo(subir(png, { extra: '&tenantId=otro' }), 400, 'PARAMETROS_INVALIDOS');
        await rechazo(subir(png, { cabeceras: { 'sec-fetch-site': 'cross-site' } }), 403, 'ACCESO_DENEGADO');
        await rechazo(POST(solicitud({ ...a, compraId: 999 }, { body: png })), 404, 'COMPRA_NO_ENCONTRADA');
        await rechazo(subir(Buffer.from('texto')), 415, 'FORMATO_INVALIDO');
        await rechazo(subir(png, { tipo: 'image/jpeg' }), 415, 'FORMATO_INVALIDO');
        await rechazo(subir(png, { tipo: 'image/svg+xml' }), 415, 'FORMATO_INVALIDO');
        await rechazo(subir(png.subarray(0, 36)), 422, 'IMAGEN_INVALIDA');
        await rechazo(subir(Buffer.concat([png.subarray(0, 33), png.subarray(-12)])), 422, 'IMAGEN_INVALIDA');
        await rechazo(subir(await sintetica(8193, 1).png().toBuffer()), 422, 'IMAGEN_INVALIDA');
        await rechazo(subir(Buffer.alloc(5242881)), 413, 'TAMANO_EXCEDIDO');
        await rechazo(subir(png, { cabeceras: { 'content-length': '5242881' } }), 413, 'TAMANO_EXCEDIDO');
        assert.deepEqual(await ids(), []);
        await verificarCompra();

        const respuestas = await Promise.all([subir(png), subir(png)]);
        assert.deepEqual(respuestas.map(r => r.status).sort(), [200, 201]);
        const intentos = await Promise.all(respuestas.map(r => r.json()));
        const { adjunto } = intentos[0].data;
        assert.deepEqual(intentos[1].data.adjunto, adjunto);
        assert.deepEqual(intentos.map(r => r.data.repetido).sort(), [false, true]);
        assert.deepEqual(Object.keys(adjunto).sort(), ['alto', 'ancho', 'bytes', 'creadoEn', 'id', 'tipo']);
        assert.equal(adjunto.ancho, 24);
        assert.equal(adjunto.alto, 12);
        assert.equal(adjunto.tipo, 'image/jpeg');
        assert.deepEqual(await ids(), [adjunto.id]);
        assert.deepEqual(await listar(a), { compraOriginalId: a.compraId, adjuntos: [adjunto] });
        assert.deepEqual(await listar(b), { compraOriginalId: b.compraId, adjuntos: [] });
        const extra = '&id=' + adjunto.id;
        await rechazo(GET(solicitud(b, { extra })), 404, 'ADJUNTO_NO_ENCONTRADO');
        await rechazo(GET(solicitud(b, { extra, sesion: a.token })), 401, 'SESION_INVALIDA');
        const leer = () => GET(solicitud(a, { extra }));
        const foto = await leer();
        assert.equal(foto.status, 200);
        assert.equal(foto.headers.get('content-type'), 'image/jpeg');
        assert.equal(foto.headers.get('cache-control'), 'private, no-store');
        assert.equal(foto.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(foto.headers.get('cross-origin-resource-policy'), 'same-origin');
        const bytes = Buffer.from(await foto.arrayBuffer());
        assert.equal(bytes.length, adjunto.bytes);
        assert.equal(bytes.subarray(0, 3).toString('hex'), 'ffd8ff');
        const [r, g, azul] = await sharp(bytes).raw().toBuffer();
        assert.ok(r >= 250 && g <= 5 && azul <= 5);

        const jpeg = await sintetica(20, 10, '#0000ff').withMetadata({ orientation: 6 }).jpeg().toBuffer();
        assert.ok((await sharp(jpeg).metadata()).exif);
        await rechazo(subir(jpeg, { tipo: 'image/jpeg', cabeceras: { 'content-length': String(jpeg.length + 1) } }),
            400, 'CARGA_INCOMPLETA');
        // El primer INSERT de la segunda foto falla después de escribir. La secuencia
        // del fixture avanza incluso en rollback para que el reintento pueda confirmar.
        await pools.uno.query(`
            CREATE SEQUENCE intentos_prueba;
            CREATE FUNCTION fallar_una_vez() RETURNS trigger LANGUAGE plpgsql AS $prueba$
            BEGIN
                IF nextval('intentos_prueba') = 1 THEN RAISE EXCEPTION 'Fallo simulado de almacenamiento'; END IF;
                RETURN NEW;
            END $prueba$;
            CREATE TRIGGER fallo_prueba AFTER INSERT ON adjuntos_compra
                FOR EACH ROW EXECUTE FUNCTION fallar_una_vez()
        `);
        await rechazo(subir(jpeg, { tipo: 'image/jpeg' }), 500, 'ERROR_ADJUNTO');
        assert.deepEqual(await ids(), [adjunto.id]);
        assert.deepEqual(Buffer.from(await (await leer()).arrayBuffer()), bytes);
        const segunda = await subir(jpeg, { tipo: 'image/jpeg' });
        assert.equal(segunda.status, 201);
        const otra = (await segunda.json()).data.adjunto;
        assert.deepEqual(await ids(), [adjunto.id, otra.id]);
        const descarga = await GET(solicitud(a, { extra: '&id=' + otra.id }));
        const meta = await sharp(Buffer.from(await descarga.arrayBuffer())).metadata();
        assert.deepEqual([meta.width, meta.height, meta.exif, meta.icc], [10, 20, undefined, undefined]);
        await verificarCompra();

        const correccion = await ejecutarConContextoTenant(a.contexto, () => corregirCompraInsumo({
            insumoId: a.insumoId, compraId: a.compraId, cantidadNueva: 2, costoNuevo: 22,
            usuarioId: 1, motivo: 'Corrección del costo'
        }));
        const vigente = { ...a, compraId: correccion.compraReemplazoId };
        assert.deepEqual(await listar(vigente), { compraOriginalId: a.compraId, adjuntos: [adjunto, otra] });
        const repetida = await POST(solicitud(vigente, { body: png }));
        assert.equal(repetida.status, 200);
        assert.deepEqual((await repetida.json()).data.adjunto, adjunto);
        const reverso = (await compras()).find(m => m.tipo === 'reverso_compra');
        await rechazo(POST(solicitud({ ...a, compraId: reverso.id }, { body: png })), 404, 'COMPRA_NO_ENCONTRADA');
        await assert.rejects(pools.uno.query('UPDATE adjuntos_compra SET ancho = 1 WHERE id = $1', [otra.id]), /inmutables/);
        assert.deepEqual(await ids(), [adjunto.id, otra.id]);
        const distinta = await ejecutarConContextoTenant(a.contexto, () =>
            registrarCompraInsumo(a.insumoId, 1, 10, 'Otra compra'));
        await rechazo(GET(solicitud({ ...a, compraId: distinta.compraId }, { extra })), 404, 'ADJUNTO_NO_ENCONTRADO');
        await revocarSesionesAdministrativas(a.contexto.tenantId, 1);
        await rechazo(leer(), 401, 'SESION_INVALIDA');
        await rechazo(subir(png), 401, 'SESION_INVALIDA');
    });
});
