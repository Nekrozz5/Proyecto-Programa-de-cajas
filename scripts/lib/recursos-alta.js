// Adaptador exclusivo del proceso de ensayo. No acepta conexiones, comandos,
// destinatarios ni credenciales como parte de la solicitud del panel.
const { obtenerPool, enTransaccionPostgres } = require('../../database/postgres');
const { provisionarTenant, prepararVerificador } = require('../../database/provisionar-tenant');
const { instalarInvitacionesEnPool } = require('../../database/migraciones-tenant');
const { validarSlug } = require('../../server/tenancy/tenant-registry');

const baseTemporal = /^(pos_f3_[a-f0-9]{20}_)\d{1,10}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function exigir(condicion) {
    if (!condicion) throw new Error('Referencia de ensayo incompatible.');
}

function verificarBases(control, operativa) {
    const lote = baseTemporal.exec(control)?.[1];
    exigir(typeof control === 'string' && typeof operativa === 'string'
        && lote && baseTemporal.exec(operativa)?.[1] === lote && control !== operativa);
}

function entradaEnsayo(argumentos, entorno = process.env) {
    const [control, operacionId, fisica] = argumentos;
    exigir(entorno.NODE_ENV === 'test' && [2, 3].includes(argumentos.length) && argumentos.every(v => typeof v === 'string')
        && baseTemporal.test(control) && uuid.test(operacionId));
    if (argumentos.length === 3) verificarBases(control, fisica);
    return { control, operacionId, fisica };
}

function urlEnsayo(nombre, entorno = process.env) {
    exigir(entorno.NODE_ENV === 'test' && baseTemporal.test(nombre));
    const url = new URL(entorno.POSTGRES_TEST_URL);
    const parametros = url.searchParams;
    exigir(['postgres:', 'postgresql:'].includes(url.protocol) && url.pathname === '/postgres' && !url.hash);
    for (const clave of parametros.keys()) {
        exigir(['host', 'port', 'user'].includes(clave) && parametros.getAll(clave).length === 1);
    }
    // No dejar que un parámetro reemplace host, base, usuario o search_path.
    if (parametros.has('host')) {
        exigir(!url.hostname && /^\/[\w./-]+$/.test(parametros.get('host')));
    } else {
        exigir(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    }
    if (parametros.has('port')) exigir(!url.port && /^[1-9]\d{0,4}$/.test(parametros.get('port')));
    if (parametros.has('user')) exigir(!url.username && /^[\w.-]+$/.test(parametros.get('user')));
    url.pathname = '/' + nombre;
    return url.href;
}

function referencias(control, alta) {
    verificarBases(control, alta.base_fisica);
    exigir([alta.operacion_id, alta.tenant_id, alta.secreto_id].every(id => typeof id === 'string' && uuid.test(id))
        && typeof alta.slug === 'string' && validarSlug(alta.slug) === alta.slug && alta.slug.length <= 55);
    return Object.freeze({
        operacion_id: alta.operacion_id, tenant_id: alta.tenant_id, slug: alta.slug,
        base_fisica: alta.base_fisica, secreto_id: alta.secreto_id
    });
}

// Dobles persistentes. El fixture ya creó la base vacía. La marca exclusiva
// simula la creación con identidad en el proveedor, incluso si se pierde el ACK.
async function prepararBase(pool, alta, etapa) {
    await enTransaccionPostgres(pool, async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('ensayo_alta', 0))");
        const { rows: [base] } = await client.query(`
            SELECT current_database() AS nombre, to_regnamespace('ensayo_alta') IS NOT NULL AS marcada,
                to_regclass('control_tenants') IS NOT NULL AS control,
                EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
                    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema') AS ocupada
        `);
        if (base.nombre !== alta.base_fisica || base.control) throw new Error();
        const identidad = [alta.operacion_id, alta.tenant_id, alta.slug];
        if (!base.marcada) {
            if (base.ocupada || etapa !== 'registrada') throw new Error();
            await client.query(`
                CREATE SCHEMA ensayo_alta;
                CREATE TABLE ensayo_alta.base (
                    unica BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (unica),
                    operacion_id UUID NOT NULL, tenant_id UUID NOT NULL, slug TEXT NOT NULL
                );
                CREATE TABLE ensayo_alta.secreto (
                    unico BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (unico),
                    id UUID NOT NULL, operacion_id UUID NOT NULL, tenant_id UUID NOT NULL, verificador TEXT NOT NULL
                )
            `);
            await client.query('INSERT INTO ensayo_alta.base (operacion_id, tenant_id, slug) VALUES ($1,$2,$3)', identidad);
        }
        const { rowCount } = await client.query(`
            SELECT FROM ensayo_alta.base WHERE operacion_id = $1 AND tenant_id = $2 AND slug = $3
                AND (SELECT count(*) FROM ensayo_alta.base) = 1
        `, identidad);
        exigir(rowCount === 1);
    });
}

async function prepararSecreto(pool, alta, etapa) {
    const identidad = [alta.secreto_id, alta.operacion_id, alta.tenant_id];
    const verificar = async () => (await pool.query(`
        SELECT FROM ensayo_alta.secreto WHERE id = $1 AND operacion_id = $2 AND tenant_id = $3
            AND current_database() = $4 AND (SELECT count(*) FROM ensayo_alta.secreto) = 1
    `, [...identidad, alta.base_fisica])).rowCount === 1;
    if (await verificar()) return;
    if (etapa !== 'base' || (await pool.query('SELECT FROM ensayo_alta.secreto')).rowCount) throw new Error();
    await pool.query(`
        INSERT INTO ensayo_alta.secreto (id, operacion_id, tenant_id, verificador)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING
    `, [...identidad, await prepararVerificador()]);
    if (!await verificar()) throw new Error();
}

function recursosDeEnsayo(control, trabajo) {
    const alta = referencias(control, trabajo);
    const pool = obtenerPool(urlEnsayo(alta.base_fisica), { max: 2 });
    const ejecutar = paso => provisionarTenant(alta.slug, { alta: {
        paso, pool, tenantId: alta.tenant_id, operacionId: alta.operacion_id,
        baseFisica: alta.base_fisica, secretoId: alta.secreto_id
    } });
    return {
        base: etapa => prepararBase(pool, alta, etapa),
        credencial: etapa => prepararSecreto(pool, alta, etapa),
        async migrar(etapa) {
            if (etapa === 'migrada' || etapa === 'configurada') {
                // No reconstruir una base que perdió un efecto ya confirmado.
                const { rows: [historial] } = await pool.query('SELECT count(*)::int AS versiones FROM schema_migrations');
                exigir(historial.versiones >= 28);
            }
            const version = await ejecutar('migrar');
            await instalarInvitacionesEnPool(pool);
            return version;
        },
        async entregarPrivada(etapa) {
            // El único receptor del verificador es el perfil técnico de esta
            // base. Su fila es el recibo durable, incluso si se pierde el acuse.
            if (etapa !== 'configurada') await ejecutar('configurar');
            const { rowCount } = await pool.query(`
                SELECT FROM ensayo_alta.secreto s
                JOIN usuarios u ON u.tenant_id = s.tenant_id AND u.pin_o_password = s.verificador
                WHERE current_database() = $1 AND s.operacion_id = $2 AND s.tenant_id = $3 AND s.id = $4
                  AND u.rol = 'developer' AND u.nombre_usuario = 'developer' AND u.activo = 1
                  AND (SELECT count(*) FROM usuarios) = 1
                  AND EXISTS (SELECT FROM configuracion_negocio WHERE id = 1 AND configurado = 0)
            `, [alta.base_fisica, alta.operacion_id, alta.tenant_id, alta.secreto_id]);
            exigir(rowCount === 1);
        }
    };
}

module.exports = { entradaEnsayo, urlEnsayo, referencias, recursosDeEnsayo };
