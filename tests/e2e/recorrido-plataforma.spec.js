const { test, expect } = require('@playwright/test');
const { randomBytes, randomInt } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chmod } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Pool } = require('pg');
const { urlPruebas } = require('../postgres-fixture');
const { ejecutarMigracionesPlataforma } = require('../../database/migraciones-control');
const { enTransaccionPostgres } = require('../../database/postgres');
const { panel, inscribirTitular, ingresarPlataforma } = require('./helpers/plataforma');
const { apiNavegador, iniciarAdmin } = require('./helpers/ciclo-comercial');

// Requiere un lote propio, sin titular previo ni pruebas que compartan el inventario.
test.skip(process.env.POS_E2E_RECORRIDO !== '1', 'Ejecutar M58 por separado con POS_E2E_RECORRIDO=1');
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

const slug = 'otro-negocio';
const hostA = panel.replace('panel.', slug + '.');
const hostB = panel.replace('panel.', 'segunda-cafeteria.');
const correo = 'propiedad-a@example.test';
const boton = (page, name) => page.getByRole('button', { name, exact: true });
const filas = async (pool, sql, params) => (await pool.query(sql, params)).rows;

// Next fija el mapa de conexiones al arrancar. Apartar la base preinstalada sin
// usuarios y usar ese mismo nombre para una base vacía del procesador de ensayo.
async function conLote(ejecutar) {
    const mantenimiento = urlPruebas();
    expect(['', '127.0.0.1', '[::1]']).toContain(mantenimiento.hostname);
    expect(panel).toMatch(/^http:\/\/panel\.localhost:\d+$/);
    const nombre = new URL(process.env.CONTROL_DATABASE_URL).pathname.slice(1);
    expect(nombre).toMatch(/^pos_f3_[a-f0-9]{20}_0$/);
    const mapa = JSON.parse(process.env.TENANT_DATABASE_URLS_JSON);
    function conexion(url, indice) {
        const destino = new URL(mantenimiento);
        destino.pathname = '/' + nombre.slice(0, -1) + indice;
        expect(destino.href === url).toBe(true);
        return new Pool({ connectionString: url, max: 1 });
    }
    const control = conexion(process.env.CONTROL_DATABASE_URL, 0);
    const b = conexion(mapa['segunda-cafeteria'], 3);
    const admin = new Pool({ connectionString: mantenimiento.href, max: 1 });
    const base = nombre.slice(0, -1) + '2';
    const reserva = nombre.slice(0, -1) + randomInt(100000, 999999);
    try {
        expect(await filas(control, 'SELECT current_database() AS base FROM plataforma_migraciones')).toEqual([{ base: nombre }]);
        expect(await filas(control, 'SELECT id FROM plataforma_identidad')).toEqual([]);
        const previa = conexion(mapa[slug], 2);
        try {
            expect(await filas(previa, 'SELECT current_database() AS base, count(*)::int AS usuarios FROM usuarios'))
                .toEqual([{ base, usuarios: 0 }]);
        } finally {
            await previa.end();
        }
        await ejecutarMigracionesPlataforma({ altas: true, soporte: true });
        expect((await control.query('DELETE FROM control_tenants WHERE slug = $1 AND tenant_id = $2 AND database_name = $3',
            [slug, process.env.POS_E2E_OTRO_TENANT_ID, base])).rowCount).toBe(1);
        await admin.query('ALTER DATABASE ' + base + ' RENAME TO ' + reserva);
        try {
            await admin.query('CREATE DATABASE ' + base + ' TEMPLATE template0');
            const local = conexion(mapa[slug], 2);
            try {
                await ejecutar({ control, local, b, base, nombre });
            } finally {
                await local.end();
                await admin.query('DROP DATABASE ' + base + ' WITH (FORCE)');
            }
        } finally {
            await admin.query('ALTER DATABASE ' + reserva + ' RENAME TO ' + base);
        }
    } finally {
        await Promise.all([control.end(), b.end(), admin.end()]);
    }
}

async function invitar(central, nombre) {
    const entregas = [];
    const socket = join(tmpdir(), 'admicash-invitacion-' + nombre + '.sock');
    const buzon = createServer(async (req, res) => {
        try {
            let texto = '';
            for await (const bloque of req) {
                texto += bloque;
                if (texto.length > 2048) throw new Error();
            }
            entregas.push(JSON.parse(texto));
            res.writeHead(204).end();
        } catch {
            res.writeHead(400).end();
        }
    });
    buzon.listen(socket);
    await once(buzon, 'listening');
    try {
        await chmod(socket, 0o600);
        await boton(central, 'Consultar invitación').click();
        await central.getByLabel('Correo del destinatario').fill(correo);
        await boton(central, 'Emitir invitación').click();
        await expect(central.getByText('Entrega simulada en el buzón privado de pruebas.')).toBeVisible();
        expect(entregas.length).toBe(1);
        const { enlace, destinatario, codigo } = entregas[0];
        expect(enlace === hostA + '/activar' && destinatario === correo && Boolean(codigo)).toBe(true);
        expect((await central.content()).includes(codigo)).toBe(false);
        return codigo;
    } finally {
        await new Promise(resolve => buzon.close(resolve));
    }
}

async function darAlta(central, { control, nombre, base }) {
    const titular = await inscribirTitular(central);
    const [{ id: actor }] = await filas(control, `UPDATE plataforma_identidad SET permisos = ARRAY(
        SELECT DISTINCT unnest(permisos || ARRAY['negocios.crear','planes.leer','planes.asignar',
            'suscripciones.leer','suscripciones.gestionar','soporte.leer','soporte.gestionar','soporte.interno'])
        ) WHERE titular AND estado = 'activa' RETURNING id`);
    await ingresarPlataforma(central, titular);
    await central.goto(panel + '/plataforma?vista=alta');
    await central.getByLabel('Nombre del negocio').fill('Tienda A');
    await central.getByLabel('Subdominio').fill(slug);
    await central.getByLabel('Plan y versión').selectOption({ label: 'Básico · versión 1' });
    await boton(central, 'Revisar alta').click();
    await expect(central.getByText('3 usuarios · 1 terminal')).toBeVisible();
    await boton(central, 'Confirmar alta').click();
    await expect(central.getByRole('heading', { name: 'Solicitud aceptada' })).toBeVisible();
    const [{ tenant_id: id, operacion_id: operacion }] = await filas(control,
        'SELECT tenant_id, operacion_id FROM plataforma_altas WHERE slug = $1 AND actor = $2', [slug, actor]);
    await promisify(execFile)(process.execPath, ['scripts/procesar-altas.js', nombre, operacion, base], {
        env: { NODE_ENV: 'test', POSTGRES_TEST_URL: urlPruebas().href }
    });
    expect(await filas(control, `SELECT operacion FROM plataforma_eventos
        WHERE destino = $1 AND correlacion = $2 AND resultado = 'aceptado'`, [id, operacion]))
        .toContainEqual({ operacion: 'altas.procesar' });
    await boton(central, 'Actualizar estado').click();
    await expect(central.getByText('Pendiente de primer propietario')).toBeVisible();
    expect(await filas(control, 'SELECT estado, schema_version FROM control_tenants WHERE tenant_id = $1', [id]))
        .toEqual([{ estado: 'suspendido', schema_version: 30 }]);
    expect(await filas(control, 'SELECT codigo, version, revision, operacion_id FROM plataforma_asignaciones WHERE tenant_id = $1', [id]))
        .toEqual([{ codigo: 'basico', version: 1, revision: 1, operacion_id: operacion }]);
    expect(await filas(control, 'SELECT revision FROM plataforma_suscripciones WHERE tenant_id = $1', [id])).toEqual([]);
    return { actor, id, operacion, codigo: await invitar(central, nombre) };
}

async function activarYAbrirCaja(terminal, propietario, { local, control }, { codigo, id, operacion }) {
    const clave = 'Ensayo8-' + randomBytes(16).toString('hex');
    const pin = String(randomInt(100000, 1000000));
    await terminal.goto(hostA + '/activar');
    await terminal.getByLabel('Correo invitado').fill(correo);
    await terminal.getByLabel('Código privado').fill(codigo);
    await terminal.getByLabel('Nueva contraseña').fill(clave);
    await terminal.getByLabel('Repite la contraseña').fill(clave);
    await terminal.getByLabel('Confirmo que quiero crear la cuenta de propietario').check();
    await boton(terminal, 'Confirmar canje').click();
    await terminal.getByLabel('Nombre del negocio').fill('Tienda A');
    await boton(terminal, 'Guardar nombre').click();
    await terminal.getByLabel('Modalidad de trabajo').selectOption('perecedero');
    await boton(terminal, 'Guardar modalidad').click();
    await terminal.getByLabel('Nombre de la estación').fill('Estación A');
    await boton(terminal, 'Crear estación').click();
    await terminal.getByLabel('Nombre de usuario').fill('Cajero A');
    await terminal.getByLabel('PIN de cajero').fill(pin);
    await boton(terminal, 'Crear usuario').click();
    await terminal.getByLabel('Nombre de la terminal').fill('Terminal A');
    await boton(terminal, 'Vincular este navegador').click();
    await boton(terminal, 'Continuar sin muestra').click();
    await expect(boton(terminal, 'Completar configuración')).toBeVisible();
    expect((await apiNavegador(terminal, '/api/caja')).status).toBe(404);
    await boton(terminal, 'Completar configuración').click();
    await expect(terminal.getByRole('heading', { name: 'Configuración completada' })).toBeVisible();
    expect(await filas(control, `SELECT estado, etapa, s.operacion_id, s.tipo, s.revision
        FROM control_tenants JOIN plataforma_altas USING (tenant_id)
        JOIN plataforma_suscripciones s USING (tenant_id) WHERE tenant_id = $1`, [id]))
        .toEqual([{ estado: 'activo', etapa: 'activada', operacion_id: operacion, tipo: 'alta', revision: 1 }]);
    const irACaja = terminal.getByRole('link', { name: 'Ir al punto de venta' });
    await expect(irACaja).toHaveAttribute('href', '/caja/pos');
    await irACaja.click();
    await expect(terminal).toHaveURL(hostA + '/caja/pos');
    await terminal.getByLabel('Selecciona tu Usuario').selectOption({ label: 'Cajero A' });
    await terminal.getByLabel('PIN / Contraseña').fill(pin);
    await boton(terminal, 'Ingresar a Caja').click();
    await terminal.getByLabel('Fondo Inicial en Efectivo (Bs):', { exact: true }).fill('20');
    await boton(terminal, 'Abrir Turno de Caja').click();
    await expect(terminal.getByText('Catálogo de Productos', { exact: true })).toBeVisible();
    expect(await filas(local, `SELECT c.estado, c.monto_inicial = 20 AS fondo, u.tenant_id, u.nombre
        FROM cajas c JOIN usuarios u ON u.id = c.usuario_id`))
        .toEqual([{ estado: 'abierta', fondo: true, tenant_id: id, nombre: 'Cajero A' }]);
    await propietario.goto(hostA + '/admin/resumen');
    await propietario.getByPlaceholder('Nombre de usuario').fill(correo);
    await propietario.getByPlaceholder('Ingresa tu PIN o contraseña').fill(clave);
    await boton(propietario, 'Entrar al Panel Admin').click();
    await expect(propietario.getByRole('region', { name: 'Vigencia de mi negocio' })).toContainText('Vigente');
}

async function comprobarVigencia(central, propietario, { control, local }, { id, operacion }) {
    // Desplazar solo el calendario de la primera alta sintética, antes de
    // cualquier otra decisión. La protección vuelve dentro de la transacción.
    await enTransaccionPostgres(control, async cliente => {
        await cliente.query('ALTER TABLE plataforma_suscripciones DISABLE TRIGGER plataforma_suscripciones_inmutables');
        expect((await cliente.query(`UPDATE plataforma_suscripciones SET efectiva_desde = '2024-01-31',
            vence_el = '2024-02-29', dia_ancla = 31 WHERE tenant_id = $1 AND operacion_id = $2
            AND revision = 1 AND tipo = 'alta'`, [id, operacion])).rowCount).toBe(1);
        await cliente.query('ALTER TABLE plataforma_suscripciones ENABLE TRIGGER plataforma_suscripciones_inmutables');
        expect((await cliente.query(`UPDATE plataforma_altas SET inicio = '2024-01-31', vencimiento = '2024-02-29'
            WHERE tenant_id = $1 AND operacion_id = $2 AND etapa = 'activada'`, [id, operacion])).rowCount).toBe(1);
    });
    const vigencia = propietario.getByRole('region', { name: 'Vigencia de mi negocio' });
    await boton(vigencia, 'Actualizar vigencia').click();
    await expect(vigencia).toContainText('Mi suscripción · Vencida');
    await expect(vigencia).toContainText('Nuevos turnos · Bloqueados');
    expect(await filas(local, 'SELECT estado FROM cajas')).toEqual([{ estado: 'abierta' }]);
    await central.goto(panel + '/plataforma?vista=suscripciones&id=' + id);
    async function cambio(tipo) {
        await central.getByLabel('Operación').selectOption(tipo);
        await boton(central, 'Revisar cambio').click();
        await boton(central, 'Confirmar cambio').click();
    }
    await cambio('reactivar');
    await expect(central.getByText(/#2 · Reactivación/)).toBeVisible();
    // Consumir el acuse del servidor y perderlo de cara al navegador.
    await central.evaluate(() => {
        const enviar = window.fetch;
        window.fetch = async (url, opciones) => {
            const respuesta = await enviar(url, opciones);
            if (opciones?.method === 'POST' && String(opciones.body).includes('"renovar"')) {
                window.fetch = enviar;
                await respuesta.arrayBuffer();
                throw new TypeError('Acuse interrumpido en el ensayo');
            }
            return respuesta;
        };
    });
    await cambio('renovar');
    const reintentar = boton(central, 'Reintentar el mismo cambio');
    await expect(reintentar).toBeVisible();
    const historial = () => filas(control, `SELECT revision, tipo, operacion_id, vence_el::text
        FROM plataforma_suscripciones WHERE tenant_id = $1 ORDER BY revision`, [id]);
    const confirmado = await historial();
    expect(confirmado.map(x => x.tipo)).toEqual(['alta', 'reactivar', 'renovar']);
    await reintentar.click();
    await expect(central.getByText(/#3 · Renovación/)).toBeVisible();
    expect(await historial()).toEqual(confirmado);
    expect(await filas(control, `SELECT count(*)::int AS intentos, count(DISTINCT correlacion)::int AS cambios
        FROM plataforma_eventos WHERE destino = $1 AND operacion = 'suscripciones.gestionar'
        AND resultado = 'aceptado'`, [id])).toEqual([{ intentos: 3, cambios: 2 }]);
    expect(await filas(control, `SELECT t.estado, s.vence_el = (r.efectiva_desde + interval '2 months')::date AS plazo
        FROM control_tenants t JOIN plataforma_suscripciones s USING (tenant_id)
        JOIN plataforma_suscripciones r USING (tenant_id)
        WHERE t.tenant_id = $1 AND r.revision = 2 AND s.revision = 3`, [id]))
        .toEqual([{ estado: 'activo', plazo: true }]);
    await boton(vigencia, 'Actualizar vigencia').click();
    await expect(vigencia).toContainText('Mi suscripción · Vigente');
}

async function comprobarSesiones(central, propietario, vecino) {
    const sesion = async (page, host, name) => {
        const cookie = (await page.context().cookies(host)).find(c => c.name === name);
        expect(cookie?.httpOnly).toBe(true);
        return cookie.value;
    };
    const a = await sesion(propietario, hostA, 'pos_session');
    const b = await sesion(vecino, hostB, 'pos_session');
    const titular = await sesion(central, panel, 'prueba_admicash_panel');
    async function autenticado(origen, valor) {
        const url = new URL('/api/auth', origen);
        const host = url.host;
        url.hostname = '127.0.0.1';
        const res = await central.request.get(url.href, { headers: { host, cookie: 'pos_session=' + valor }, maxRedirects: 0 });
        expect(res.status()).toBe(200);
        return Boolean((await res.json()).usuarioSesion);
    }
    expect(await autenticado(hostA, a)).toBe(true);
    expect(await autenticado(hostB, b)).toBe(true);
    expect(await autenticado(hostB, a)).toBe(false);
    expect(await autenticado(hostA, b)).toBe(false);
    expect(await autenticado(hostA, titular)).toBe(false);
    await vecino.context().addCookies([{ name: 'pos_session', value: b, url: panel }]);
    await vecino.goto(panel + '/plataforma');
    await expect(vecino.getByRole('heading', { name: 'Ingreso privado' })).toBeVisible();
    await expect(vecino.getByRole('navigation', { name: 'Panel central' })).toHaveCount(0);
}

async function soporte(central, propietario, vecino, { control }, { id, actor }) {
    const asunto = 'Consulta de apertura A';
    const descripcion = 'Quiero confirmar la apertura del turno.';
    const nota = 'Detalle reservado del ensayo';
    const publica = 'Apertura revisada';
    await propietario.goto(hostA + '/admin/soporte');
    await propietario.getByLabel('Asunto', { exact: true }).fill(asunto);
    await propietario.getByLabel('Descripción del problema').fill(descripcion);
    await boton(propietario, 'Enviar solicitud').click();
    await expect(propietario.getByRole('heading', { name: new RegExp(asunto) })).toBeVisible();
    const caso = new URL(propietario.url()).searchParams.get('caso');
    expect(await filas(control, 'SELECT tenant_id FROM soporte_casos WHERE id = $1', [caso])).toEqual([{ tenant_id: id }]);
    await central.goto(panel + '/plataforma?vista=soporte');
    await central.getByRole('link', { name: new RegExp(asunto) }).click();
    await boton(central, 'Asignarme caso').click();
    await expect(central.getByText('Responsable: ' + actor)).toBeVisible();
    await boton(central, 'Consultar actividad interna').click();
    await central.getByLabel('Nota interna · solo equipo de soporte').fill(nota);
    await boton(central, 'Guardar nota interna').click();
    await expect(central.getByText(nota, { exact: true })).toBeVisible();
    await central.getByLabel('Respuesta visible al solicitante').fill(publica);
    await boton(central, 'Publicar respuesta').click();
    await expect(central.getByText('Eventos visibles: 2')).toBeVisible();

    const respuesta = (page, contiene) => page.waitForResponse(async res =>
        res.request().method() === 'POST' && new URL(res.url()).pathname === '/admin/soporte'
        && (await res.text().catch(() => '')).includes(contiene));
    const lectura = respuesta(propietario, publica);
    await boton(propietario, 'Actualizar conversación').click();
    const texto = await (await lectura).text();
    expect(texto.includes(nota) || texto.includes(actor)).toBe(false);
    await expect(propietario.getByText(publica, { exact: true })).toBeVisible();
    await expect(propietario.getByText(nota, { exact: true })).toHaveCount(0);
    const rechazo = respuesta(vecino, '"ok":false,"status":404');
    await vecino.goto(hostB + '/admin/soporte?caso=' + caso);
    const ajeno = await (await rechazo).text();
    expect([nota, asunto, publica].some(dato => ajeno.includes(dato))).toBe(false);
    await expect(vecino.getByRole('alert').filter({ hasText: 'Caso no disponible.' })).toBeVisible();
    expect(await filas(control, 'SELECT tipo, interno FROM soporte_historial WHERE caso_id = $1 ORDER BY orden', [caso]))
        .toEqual([{ tipo: 'crear', interno: false }, { tipo: 'asignar', interno: true },
            { tipo: 'nota', interno: true }, { tipo: 'responder', interno: false }]);
    const eventos = await filas(control, `SELECT id, instante, actor, operacion, resultado, destino, motivo
        FROM plataforma_eventos WHERE correlacion = $1`, [caso]);
    const respuestaAuditada = eventos.filter(e => e.operacion === 'soporte.panel.responder');
    expect(respuestaAuditada).toEqual([expect.objectContaining({
        actor, operacion: 'soporte.panel.responder', resultado: 'aceptado', destino: id, motivo: 'ok'
    })]);
    const privados = [nota, asunto, descripcion, publica];
    expect(privados.some(dato => JSON.stringify(eventos).includes(dato))).toBe(false);

    // Fila histórica sintética en el control desechable, con prefijo válido y textos ajenos al catálogo.
    const desconocida = 'soporte.panel.responder.contenido-privado';
    const motivo = 'motivo reservado del ensayo';
    const [rechazado] = await filas(control, `INSERT INTO plataforma_eventos
        (id, actor, operacion, destino, resultado, motivo, correlacion)
        VALUES (gen_random_uuid(), $1, $2, $3, 'rechazado', $4, gen_random_uuid())
        RETURNING id, correlacion`, [actor, desconocida, id, motivo]);
    await central.goto(panel + '/plataforma?vista=ficha&id=' + id);
    await central.getByRole('link', { name: 'Ver auditoría del negocio' }).click();
    // Durante la navegación puede quedar montada otra vista oculta con los mismos filtros.
    const auditoria = central.getByRole('main');
    await expect(auditoria).toHaveCount(1);
    await expect(auditoria.getByText('negocios.leer', { exact: true }).first()).toBeVisible();
    const destino = auditoria.getByRole('textbox', { name: 'Destino (UUID)', exact: true });
    await expect(destino).toHaveCount(1);
    await expect(destino).toHaveValue(id);
    const [aceptado] = respuestaAuditada;
    const evento = auditoria.getByRole('listitem').filter({ hasText: aceptado.id });
    await expect(evento.locator('strong:visible')).toHaveText('soporte.panel.responder');
    await expect(evento.getByText('aceptado · ok', { exact: true })).toBeVisible();
    await expect(evento.locator('time')).toHaveAttribute('datetime', aceptado.instante.toISOString());
    await expect(evento.locator('time:visible')).toHaveText(aceptado.instante.toLocaleString('es-BO', {
        timeZone: 'America/La_Paz', dateStyle: 'medium', timeStyle: 'medium'
    }));
    await evento.locator('summary').click();
    await expect(evento.locator('details[open] dd:visible')).toHaveText(['soporte.panel.responder', actor, id, caso, aceptado.id]);

    const antiguo = auditoria.getByRole('listitem').filter({ hasText: rechazado.id });
    await expect(antiguo.locator('strong:visible')).toHaveText('otra');
    await expect(antiguo.getByText('rechazado · otro', { exact: true })).toBeVisible();
    await antiguo.locator('summary').click();
    await expect(antiguo.locator('details[open] dd:visible')).toHaveText(['otra', actor, id, rechazado.correlacion, rechazado.id]);
    await expect(auditoria).toHaveCount(1);
    for (const textoPrivado of [...privados, desconocida, motivo]) {
        // Incluye la vista anterior si sigue montada durante la transición.
        await expect(central.locator('main').filter({ hasText: textoPrivado })).toHaveCount(0);
    }
}

async function estadoB({ control, b }) {
    const [negocio] = await filas(control, `SELECT tenant_id, estado, plan, database_name, schema_version,
        (SELECT count(*)::int FROM plataforma_asignaciones WHERE tenant_id = t.tenant_id) AS planes,
        (SELECT count(*)::int FROM plataforma_suscripciones WHERE tenant_id = t.tenant_id) AS vigencias,
        (SELECT count(*)::int FROM soporte_casos WHERE tenant_id = t.tenant_id) AS casos
        FROM control_tenants t WHERE slug = 'segunda-cafeteria'`);
    const configuracion = await filas(b, 'SELECT id, nombre_negocio, configurado FROM configuracion_negocio');
    const usuarios = await filas(b, 'SELECT id, nombre, activo, rol, tenant_id FROM usuarios ORDER BY id');
    const cajas = await filas(b, 'SELECT id, estado FROM cajas ORDER BY id');
    const movimientos = await filas(b, 'SELECT id FROM movimientos ORDER BY id');
    return { negocio, configuracion, usuarios, cajas, movimientos };
}

test('PANEL-005 · titular con TOTP, alta de A, caja, vigencia y soporte aislados de B', async ({ browser, page }) => {
    test.setTimeout(210_000);
    await conLote(async lote => {
        const terminal = await browser.newPage();
        const propietario = await browser.newPage();
        const vecino = await browser.newPage();
        try {
            await iniciarAdmin(vecino, 'propietario', hostB + '/admin/soporte');
            const antes = await estadoB(lote);
            expect(antes.negocio.estado).toBe('activo');
            expect(antes.configuracion).toEqual([{ id: 1, nombre_negocio: 'Segundo negocio de prueba', configurado: 1 }]);
            const alta = await darAlta(page, lote);
            expect(alta.id).not.toBe(antes.negocio.tenant_id);
            await activarYAbrirCaja(terminal, propietario, lote, alta);
            await comprobarSesiones(page, propietario, vecino);
            await comprobarVigencia(page, propietario, lote, alta);
            await soporte(page, propietario, vecino, lote, alta);
            expect(await filas(lote.local, 'SELECT estado FROM cajas')).toEqual([{ estado: 'abierta' }]);
            expect(await filas(lote.local, 'SELECT id, nombre_negocio FROM configuracion_negocio'))
                .toEqual([{ id: 1, nombre_negocio: 'Tienda A' }]);
            expect(await estadoB(lote)).toEqual(antes);
            const cajaB = await apiNavegador(vecino, '/api/caja');
            expect(cajaB.status).toBe(200);
            expect(cajaB.datos.configuracionNegocio.nombre_negocio).toBe('Segundo negocio de prueba');
        } finally {
            await Promise.all([terminal.close(), propietario.close(), vecino.close()]);
        }
    });
});
