const bcrypt = require('bcryptjs');
const { interpretarPaso, modalidades, pasos } = require('../domain/asistente');
const { resumenCupos } = require('../domain/cupos');
const { ErrorEntrada, exigirEntradaNegocio } = require('../tenancy/host-plataforma');
const { obtenerContextoTenantActual, ejecutarConContextoTenant } = require('../tenancy/tenant-context');
const { NOMBRE_COOKIE_SESION, obtenerUsuarioSesion, verificarSesionIncorporacion } = require('../lib/sesion');
const { getQuery, allQuery, runQuery } = require('./db');
const { conAltaParaAsistente, iniciarVigenciaAlta } = require('./alta.repo');
const { conBloqueoCupos } = require('./cupos.repo');
const { bloquearEstaciones, crearCajaFisica } = require('./cajas.repo');
const { sistemaEstaInstalado } = require('./configuracion.repo');
const { BCRYPT_ROUNDS, validarPoliticaPin, verificarPruebaDispositivo } = require('./auth.repo');
const { emparejarDispositivo } = require('./dispositivos.repo');

class ErrorAsistente extends Error {
    constructor(status, codigo, mensaje) {
        super(mensaje);
        this.status = status;
        this.codigo = codigo;
    }
}

const exito = data => ({ ok: true, status: 200, data });
const fallo = (status, codigo, error) => ({ ok: false, status, codigo, error });
const conflicto = (codigo, mensaje) => new ErrorAsistente(409, codigo, mensaje);
const sinAcceso = () => new ErrorAsistente(403, 'sin_acceso', 'Se requiere la sesión del primer propietario.');

async function verificarPropietario(request, origen, contexto, usuarioOrdinario) {
    const { tenantId, tenant } = contexto;
    const { client } = obtenerContextoTenantActual();
    const destino = await getQuery(`
        SELECT current_database() = $1 AND to_regclass('control_tenants') IS NULL
            AND to_regclass('invitaciones_primer_propietario') IS NOT NULL AS correcto
    `, [tenant.base_fisica]);
    if (!destino.correcto) throw new Error('Base de incorporación incompatible.');
    const propietario = await getQuery(`
        SELECT u.id, i.invitacion_id FROM invitaciones_primer_propietario i
        JOIN usuarios u ON (u.tenant_id, u.id) = (i.tenant_id, i.usuario_id)
        JOIN cupos_operaciones c ON (c.tenant_id, c.operacion_id, c.usuario_id) = (i.tenant_id, i.invitacion_id, u.id)
        WHERE i.tenant_id = $1 AND i.operacion_id = $2 AND i.origen = $3 AND i.canjeada_en IS NOT NULL
          AND u.rol = 'propietario' AND u.activo = 1 AND c.tipo = 'alta' AND c.revision_plan = $4
          AND c.codigo_plan = $5 AND c.version_plan = $6 AND c.limite = $7
          AND NOT EXISTS (SELECT FROM usuarios WHERE tenant_id <> $1)
        FOR SHARE OF u
    `, [tenantId, tenant.operacion_id, origen, tenant.revision, tenant.codigo, tenant.version, tenant.usuarios]);
    if (!propietario) throw sinAcceso();
    if (await verificarSesionIncorporacion(request.cookies, { tenantId, pool: client }, propietario.id)) return propietario;
    if (usuarioOrdinario?.rol === 'propietario' && usuarioOrdinario.tenantId === tenantId
        && String(usuarioOrdinario.id) === String(propietario.id)) return propietario;
    throw sinAcceso();
}

function leerRecibos(propietarioId, altaId) {
    return allQuery(`
        SELECT evento AS paso, despues->>'operacionId' AS "operacionId", despues->>'decision' AS decision,
            despues->>'recursoId' AS "recursoId"
        FROM eventos_auditoria WHERE entidad = 'configuracion_inicial' AND entidad_id = $1
          AND despues->>'altaId' = $2 AND actor_id = $1 ORDER BY id
    `, [propietarioId, altaId]);
}

function leerConfig() {
    return getQuery(`
        SELECT configurado, nombre_negocio, modalidad_nombre, usa_vencimiento, usa_recetas_ensamblaje,
            habilita_delivery FROM configuracion_negocio WHERE id = 1 FOR UPDATE
    `);
}

function leerRecursos(tenantId) {
    return getQuery(`
        SELECT (SELECT id FROM cajas_fisicas WHERE activa = 1 ORDER BY id LIMIT 1) AS caja,
            (SELECT count(*)::int FROM usuarios WHERE tenant_id = $1 AND activo = 1 AND rol <> 'developer') AS usuarios,
            EXISTS (SELECT FROM usuarios WHERE tenant_id = $1 AND activo = 1 AND rol = 'user') AS hay_cajeros,
            (SELECT count(*)::int FROM dispositivos_pos WHERE tenant_id = $1 AND estado = 'activo') AS terminales,
            (SELECT id FROM dispositivos_pos WHERE tenant_id = $1 AND estado = 'activo' ORDER BY id LIMIT 1) AS terminal,
            (EXISTS (SELECT FROM productos) OR EXISTS (SELECT FROM categorias)
             OR EXISTS (SELECT FROM insumos) OR EXISTS (SELECT FROM grupos_modificadores)) AS hay_catalogo
    `, [tenantId]);
}

function operacionValida(config) {
    return config?.modalidad_nombre?.trim() && [0, 1].includes(config.usa_vencimiento)
        && [0, 1].includes(config.usa_recetas_ensamblaje) && [0, 1].includes(config.habilita_delivery);
}

function faltantes(config, recursos) {
    const pendientes = [];
    if (!config?.nombre_negocio?.trim()) pendientes.push('identidad');
    if (!operacionValida(config)) pendientes.push('operacion');
    if (!recursos.caja) pendientes.push('caja');
    if (recursos.hay_cajeros && !recursos.terminales) pendientes.push('terminal');
    return pendientes;
}

function presentar(alta, config, recursos, recibos, vigencia) {
    const completo = alta.etapa === 'activada' && sistemaEstaInstalado(config);
    const identidadEditable = identidadInicial(config);
    return {
        estado: completo ? 'completado' : recibos.length === pasos.length ? 'confirmacion_pendiente' : 'en_configuracion',
        pasoPendiente: completo ? null : pasos[recibos.length] ?? 'finalizar',
        pasos: recibos.map(({ paso, decision, recursoId, operacionId }) => ({ paso, decision, recursoId, operacionId })),
        opciones: {
            identidadEditable,
            nombreActual: config.nombre_negocio?.trim() || null,
            conservarOperacion: Boolean(operacionValida(config)),
            modalidades: estaEnBlanco(config) ? Object.entries(modalidades).map(([id, { nombre }]) => ({ id, nombre })) : []
        },
        resumen: {
            nombreNegocio: !recibos.length && identidadEditable
                ? alta.nombre : config.nombre_negocio,
            modalidadNombre: config.modalidad_nombre,
            usaVencimiento: config.usa_vencimiento === 1,
            usaRecetas: config.usa_recetas_ensamblaje === 1,
            delivery: config.habilita_delivery === 1,
            cajaFisicaId: recursos.caja,
            terminalId: recursos.terminal,
            terminalObligatoria: recursos.hay_cajeros,
            catalogoExistente: recursos.hay_catalogo,
            cupos: resumenCupos(alta, recursos),
            faltantes: faltantes(config, recursos)
        },
        vigencia: vigencia ?? (alta.etapa === 'activada' ? { inicio: alta.inicio, vencimiento: alta.vencimiento } : null)
    };
}

function estaEnBlanco(config) {
    return config.modalidad_nombre === 'Venta Directa No Perecedera' && config.usa_vencimiento === 0
        && config.usa_recetas_ensamblaje === 0 && config.habilita_delivery === 0;
}

function identidadInicial(config) {
    return !config.nombre_negocio?.trim() || config.nombre_negocio === 'Mi Negocio';
}

async function guardarIdentidad(config, datos) {
    if (datos.decision === 'definir' && identidadInicial(config)) {
        await runQuery('UPDATE configuracion_negocio SET nombre_negocio = $1 WHERE id = 1', [datos.nombre]);
    } else if (datos.decision !== 'conservar' || !config.nombre_negocio?.trim()) {
        throw conflicto('identidad', 'Define el nombre inicial o confirma el nombre existente.');
    }
}

async function guardarOperacion(config, datos) {
    if (datos.decision === 'conservar') {
        if (!operacionValida(config)) {
            throw conflicto('configuracion_operativa', 'La modalidad operativa existente está incompleta.');
        }
        return;
    }
    if (!estaEnBlanco(config)) throw conflicto('configuracion_existente', 'Confirma la modalidad operativa existente.');
    const modalidad = modalidades[datos.modalidad];
    await runQuery(`UPDATE configuracion_negocio SET modalidad_nombre = $1, usa_vencimiento = $2,
        usa_recetas_ensamblaje = $3, habilita_delivery = $4 WHERE id = 1`,
    [modalidad.nombre, Number(modalidad.vencimiento), Number(modalidad.recetas), Number(datos.delivery)]);
}

async function guardarCaja(datos, actorId, tenantId) {
    await bloquearEstaciones();
    const { caja } = await leerRecursos(tenantId);
    if (datos.decision === 'conservar' && caja) return caja;
    if (datos.decision !== 'crear' || caja) throw conflicto('caja_existente', 'Revisa la estación de caja existente.');
    if (await getQuery('SELECT id FROM cajas_fisicas WHERE lower(nombre) = lower($1)', [datos.nombre])) {
        throw conflicto('caja_existente', 'Ya existe una estación con ese nombre.');
    }
    return crearCajaFisica(datos.nombre, actorId);
}

// 16.08 obtiene su asignación de negocios activos. Durante la incorporación
// se usa la primera asignación bloqueada en control y el mismo libro de cupos.
async function concederPlazaInicial(alta, { operacionId, tipo, actorId }, activar) {
    const terminal = tipo === 'emparejamiento';
    const categoria = terminal ? 'terminales' : 'usuarios';
    const recursos = await leerRecursos(alta.tenant_id);
    if (!resumenCupos(alta, recursos)[categoria].permiteAlta) {
        throw conflicto('cupo_agotado', 'No hay plazas disponibles de ' + categoria + '.');
    }
    if (await getQuery('SELECT 1 FROM cupos_operaciones WHERE tenant_id = $1 AND operacion_id = $2', [alta.tenant_id, operacionId])) {
        throw conflicto('operacion_repetida', 'El identificador ya corresponde a otra operación.');
    }
    const resultado = await activar();
    await runQuery(`
        INSERT INTO cupos_operaciones (tenant_id, operacion_id, tipo, actor_id, usuario_id, dispositivo_id,
            revision_plan, codigo_plan, version_plan, limite) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, [alta.tenant_id, operacionId, tipo, actorId, terminal ? null : resultado, terminal ? resultado.id : null,
        alta.revision, alta.codigo, alta.version, alta[categoria]]);
    return resultado;
}

async function guardarUsuario(alta, actorId, { datos, operacionId }) {
    if (datos.decision === 'omitir') return null;
    let pin;
    try {
        pin = validarPoliticaPin(datos.pin, datos.rol);
        if (Buffer.byteLength(pin) > 72) throw new Error();
    } catch {
        throw new ErrorAsistente(400, 'credencial_invalida', 'La credencial no cumple la política del rol.');
    }
    return concederPlazaInicial(alta, { operacionId, tipo: 'alta', actorId }, async () => {
        const hash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
        const usuario = await getQuery(`
            INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            SELECT $1, $2, lower($2), $3, $4 WHERE NOT EXISTS (
                SELECT FROM usuarios WHERE tenant_id = $1 AND lower(nombre_usuario) = lower($2)
            ) ON CONFLICT DO NOTHING RETURNING id
        `, [alta.tenant_id, datos.nombre, hash, datos.rol]);
        if (!usuario) throw conflicto('usuario_existente', 'Ya existe una cuenta con ese nombre.');
        await runQuery(`INSERT INTO eventos_auditoria (entidad, entidad_id, evento, actor_id)
            VALUES ('usuarios', $1, 'alta_usuario', $2)`, [usuario.id, actorId]);
        return usuario.id;
    });
}

async function guardarTerminal(alta, actorId, origen, { datos, operacionId }) {
    const recursos = await leerRecursos(alta.tenant_id);
    if (datos.decision === 'conservar' && recursos.terminal) return recursos.terminal;
    if (datos.decision === 'omitir' && !recursos.hay_cajeros) return null;
    if (datos.decision !== 'emparejar') throw conflicto('terminal_requerida', 'Confirma una terminal activa para los cajeros.');
    const { nombre, clavePublica, firma } = datos;
    if (!clavePublica.trim().startsWith('-----BEGIN PUBLIC KEY-----') || !firma) {
        throw new ErrorAsistente(400, 'prueba_terminal', 'La prueba de la terminal no es válida.');
    }
    if (await getQuery('SELECT id FROM dispositivos_pos WHERE tenant_id = $1 AND clave_publica = $2',
        [alta.tenant_id, clavePublica.trim()])) throw conflicto('terminal_existente', 'La terminal ya está registrada.');
    const dispositivo = await emparejarDispositivo({ tenantId: alta.tenant_id, administradorId: actorId,
        nombre, clavePublica, operacionId }, true, (plaza, activar) => concederPlazaInicial(alta, plaza, activar));
    try {
        await verificarPruebaDispositivo({ tenantId: alta.tenant_id, deviceId: dispositivo.id,
            challenge: `incorporacion:${origen}:${operacionId}`, signature: firma });
    } catch (error) {
        if (error.status !== 403) throw error;
        throw new ErrorAsistente(400, 'prueba_terminal', 'La prueba de la terminal no es válida.');
    }
    return dispositivo.id;
}

async function guardarCatalogo(alta, datos) {
    if (datos.decision === 'omitir') return null;
    await runQuery('LOCK TABLE categorias, productos, insumos, grupos_modificadores IN SHARE ROW EXCLUSIVE MODE');
    if ((await leerRecursos(alta.tenant_id)).hay_catalogo) throw conflicto('catalogo_existente', 'El catálogo ya tiene datos.');
    await runQuery("INSERT INTO categorias (nombre) VALUES ('Ejemplos')");
    const muestra = await getQuery(`INSERT INTO productos (nombre, categoria, precio, tipo_inventario)
        VALUES ('Artículo de ejemplo', 'Ejemplos', 10.00, 'libre') RETURNING id`);
    return muestra.id;
}

async function aplicarPaso(alta, actorId, origen, config, comando) {
    const { datos } = comando;
    switch (comando.paso) {
        case 'identidad': return guardarIdentidad(config, datos);
        case 'operacion': return guardarOperacion(config, datos);
        case 'caja': return guardarCaja(datos, actorId, alta.tenant_id);
        case 'usuarios': return guardarUsuario(alta, actorId, comando);
        case 'terminal': return guardarTerminal(alta, actorId, origen, comando);
        case 'catalogo': return guardarCatalogo(alta, datos);
        case 'finalizar': return validarFinalizacion(alta, config);
    }
}

async function validarFinalizacion(alta, config) {
    const recursos = await leerRecursos(alta.tenant_id);
    if (faltantes(config, recursos).length) throw conflicto('requisitos_pendientes', 'Completa los requisitos para abrir el POS.');
    if (recursos.usuarios > alta.usuarios || recursos.terminales > alta.terminales) {
        throw conflicto('cupo_agotado', 'El consumo supera los cupos del plan.');
    }
}

async function avanzar(alta, actorId, origen, config, recibos, comando) {
    const { paso, operacionId, datos } = comando;
    const anterior = recibos.find(r => r.operacionId === operacionId);
    if (anterior?.paso === paso && anterior.decision === datos.decision) return;
    if (anterior) throw conflicto('operacion_repetida', 'El identificador ya corresponde a otra operación.');
    if (paso === 'finalizar' && recibos.at(-1)?.paso === 'finalizar') return;
    if (paso !== pasos[recibos.length]) throw conflicto('paso_desordenado', 'Recarga el progreso y continúa en el paso pendiente.');
    await runQuery("SELECT set_config('app.actor_id', $1, true)", [String(actorId)]);
    const recursoId = await aplicarPaso(alta, actorId, origen, config, comando) ?? null;
    const recibo = { altaId: alta.operacion_id, operacionId, decision: datos.decision, recursoId };
    await runQuery(`INSERT INTO eventos_auditoria (entidad, entidad_id, evento, despues, actor_id)
        VALUES ('configuracion_inicial', $1, $2, $3, $1)`, [actorId, paso, recibo]);
    recibos.push({ paso, ...recibo });
}

function enNegocio(contexto, fn) {
    return ejecutarConContextoTenant(contexto, () => conBloqueoCupos(fn));
}

async function sesionOrdinaria(request) {
    if (!request.cookies.get(NOMBRE_COOKIE_SESION)?.value) return null;
    try {
        return await obtenerUsuarioSesion(request);
    } catch (error) {
        if (error instanceof ErrorEntrada && error.status === 404) return null;
        throw error;
    }
}

async function marcarInstalado(contexto, request, origen, vigencia) {
    const { tenant, tenantId } = contexto;
    const usuario = await sesionOrdinaria(request);
    return enNegocio(contexto, async () => {
        const actor = await verificarPropietario(request, origen, contexto, usuario);
        const config = await leerConfig();
        const recibos = await leerRecibos(actor.id, tenant.operacion_id);
        if (!config || recibos.at(-1)?.paso !== 'finalizar') throw conflicto('no_disponible', 'No hay confirmación local de la instalación.');
        if (!sistemaEstaInstalado(config)) {
            await validarFinalizacion(tenant, config);
            await runQuery("SELECT set_config('app.actor_id', $1, true)", [String(actor.id)]);
            await runQuery('UPDATE configuracion_negocio SET configurado = 1 WHERE id = 1');
            config.configurado = 1;
        }
        return presentar({ ...tenant, etapa: 'activada' }, config, await leerRecursos(tenantId), recibos, vigencia);
    });
}

async function ejecutar(request, datos, confirmar = false) {
    try {
        if (request.method !== 'POST' || obtenerContextoTenantActual()) throw sinAcceso();
        const { slug, origen } = exigirEntradaNegocio(request);
        const comando = confirmar ? interpretarPaso(datos) : null;
        if (confirmar && !comando) return fallo(400, 'entrada_invalida', 'Revisa los datos de la configuración inicial.');
        const usuario = await sesionOrdinaria(request);
        const resultado = await conAltaParaAsistente(slug, async (central, contexto) => {
            const { tenant, tenantId } = contexto;
            const activada = tenant.etapa === 'activada';
            const local = await enNegocio(contexto, async () => {
                const actor = await verificarPropietario(request, origen, contexto, activada ? usuario : null);
                const config = await leerConfig();
                const recibos = await leerRecibos(actor.id, tenant.operacion_id);
                if (!config || (sistemaEstaInstalado(config) && (!activada || recibos.at(-1)?.paso !== 'finalizar'))) {
                    throw conflicto('no_disponible', 'La configuración inicial no está disponible.');
                }
                if (comando) await avanzar(tenant, actor.id, origen, config, recibos, comando);
                if (comando?.paso === 'finalizar' && !activada) await validarFinalizacion(tenant, config);
                const estado = presentar(tenant, await leerConfig(), await leerRecursos(tenantId), recibos);
                return { estado, actor };
            });
            if (comando?.paso !== 'finalizar') return local;
            if (activada) return { contexto, vigencia: local.estado.vigencia };

            // Si falla el control, el recibo local se conserva y 17.03 aún
            // permite volver a ingresar. La suscripción usa el UUID del alta.
            await central.query(`INSERT INTO plataforma_eventos (id, operacion, destino, resultado, motivo, correlacion)
                VALUES ($1,'altas.propietario',$2,'aceptado','ok',$3) ON CONFLICT (id) DO NOTHING`,
            [local.actor.invitacion_id, tenantId, tenant.operacion_id]);
            await central.query("UPDATE control_tenants SET estado = 'activo' WHERE tenant_id = $1", [tenantId]);
            const { inicio, vencimiento } = await iniciarVigenciaAlta(central, tenantId);
            return { contexto, vigencia: { inicio, vencimiento } };
        });
        if (!resultado) return fallo(409, 'no_disponible', 'La configuración inicial no está disponible.');
        return exito(resultado.contexto ? await marcarInstalado(resultado.contexto, request, origen, resultado.vigencia) : resultado.estado);
    } catch (error) {
        if (error instanceof ErrorAsistente) return fallo(error.status, error.codigo, error.message);
        if ([401, 403, 404].includes(error.status)) {
            return fallo(error.status, 'sin_acceso', 'Solicitud o sesión de configuración no permitida.');
        }
        return fallo(503, 'reintentar', 'No se confirmó la operación. Consulta el progreso y reintenta.');
    }
}

module.exports = {
    consultarAsistente: request => ejecutar(request),
    confirmarPasoAsistente: (request, datos) => ejecutar(request, datos, true)
};
