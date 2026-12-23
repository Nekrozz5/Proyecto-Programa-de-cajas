const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { obtenerPool, cerrarPoolsPostgres, enTransaccionPostgres } = require('./postgres');
const { ejecutarMigracionesEnPool } = require('./migraciones-tenant');
const { obtenerPoolTenant, validarSlug } = require('../server/tenancy/tenant-registry');
const { motivoPasswordDeveloperInvalida } = require('../server/lib/secretos');

const BCRYPT_ROUNDS = 10;

class ErrorAprovisionamiento extends Error {}

async function sincronizarDeveloper(client, tenantId, password, rotar = false, verificador = null) {
    const { rows } = await client.query(`
        SELECT id, rol, activo, nombre_usuario, pin_o_password
        FROM usuarios
        WHERE tenant_id = $1 AND (LOWER(nombre_usuario) = 'developer' OR rol = 'developer')
        FOR UPDATE
    `, [tenantId]);
    const [usuario] = rows;
    if (rows.length > 1 || (usuario && usuario.rol !== 'developer')) {
        throw new ErrorAprovisionamiento('La cuenta developer entra en conflicto con usuarios existentes del tenant.');
    }

    const hashVigente = usuario && /^\$2[aby]\$\d{2}\$/.test(usuario.pin_o_password);
    if (verificador && usuario && (usuario.pin_o_password !== verificador || usuario.activo !== 1
        || usuario.nombre_usuario !== 'developer')) throw new ErrorAprovisionamiento('Perfil técnico incompatible.');
    const hash = verificador ?? ((!usuario || rotar) ? await bcrypt.hash(password, BCRYPT_ROUNDS) : usuario.pin_o_password);
    if (!usuario) {
        await client.query(`
            INSERT INTO usuarios (tenant_id, nombre, nombre_usuario, pin_o_password, rol)
            VALUES ($1, 'developer', 'developer', $2, 'developer')
        `, [tenantId, hash]);
        return { cambiada: true };
    } else if (rotar || usuario.activo !== 1 || usuario.nombre_usuario !== 'developer' || !hashVigente) {
        await client.query(`
            UPDATE usuarios SET nombre_usuario = 'developer', pin_o_password = $2, activo = 1
            WHERE tenant_id = $1 AND id = $3
        `, [tenantId, hash, usuario.id]);
    }
    return { cambiada: Boolean(rotar) };
}

function generarPasswordDeveloper() {
    const alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
    return Array.from(crypto.randomBytes(24), (byte) => alfabeto[byte % alfabeto.length]).join('');
}

// El doble de custodia solo conserva un verificador. La clave en sí nunca
// viaja por el registro, la acción ni los argumentos del proceso.
async function prepararVerificador() {
    return bcrypt.hash(generarPasswordDeveloper(), BCRYPT_ROUNDS);
}

async function provisionarAlta(slug, { pool, operacionId, tenantId, baseFisica, secretoId, paso }) {
    if (process.env.NODE_ENV !== 'test' || !process.env.POSTGRES_TEST_URL ||
        !/^pos_f3_[a-f0-9]{20}_\d+$/.test(baseFisica)) throw new ErrorAprovisionamiento('Alta fuera de laboratorio.');
    const { rows: [recurso] } = await pool.query(`
        SELECT s.verificador FROM ensayo_alta.base b
        JOIN ensayo_alta.secreto s USING (operacion_id, tenant_id)
        WHERE b.operacion_id = $1 AND b.tenant_id = $2 AND b.slug = $3 AND s.id = $4
          AND current_database() = $5 AND to_regclass('control_tenants') IS NULL
    `, [operacionId, tenantId, slug, secretoId, baseFisica]);
    if (!recurso || !/^\$2[aby]\$10\$[./A-Za-z0-9]{53}$/.test(recurso.verificador)) {
        throw new ErrorAprovisionamiento('Destino de alta incompatible.');
    }
    if (paso === 'migrar') return ejecutarMigracionesEnPool(pool);
    if (paso !== 'configurar') throw new ErrorAprovisionamiento('Etapa desconocida.');
    return enTransaccionPostgres(pool, async client => {
        const { rowCount } = await client.query(`
            SELECT FROM usuarios WHERE tenant_id <> $1 OR rol <> 'developer'
            UNION ALL SELECT FROM configuracion_negocio WHERE configurado <> 0
        `, [tenantId]);
        if (rowCount) throw new ErrorAprovisionamiento('Base operativa ocupada.');
        await inicializarConfiguracion(client);
        await sincronizarDeveloper(client, tenantId, null, false, recurso.verificador);
    });
}

function inicializarConfiguracion(client) {
    return client.query(`
        INSERT INTO configuracion_negocio (id, modalidad_nombre, configurado)
        VALUES (1, 'Venta Directa No Perecedera', 0)
        ON CONFLICT (id) DO NOTHING
    `);
}

async function provisionarTenant(slug, opciones = {}) {
    const slugNormalizado = validarSlug(slug);
    if (opciones.alta) return provisionarAlta(slugNormalizado, opciones.alta);
    const passwordEntorno = String(process.env.DEVELOPER_PASSWORD || '').trim();
    const motivo = passwordEntorno ? motivoPasswordDeveloperInvalida(passwordEntorno) : null;
    if (motivo) throw new ErrorAprovisionamiento(motivo);
    if (opciones.rotarDeveloper && !passwordEntorno && typeof opciones.custodiarDeveloper !== 'function') {
        throw new ErrorAprovisionamiento('La rotación requiere un canal de custodia configurado.');
    }
    const password = passwordEntorno || generarPasswordDeveloper();
    if (passwordEntorno) console.warn('Advertencia: DEVELOPER_PASSWORD está obsoleta; usa la credencial generada por tenant y un gestor de contraseñas.');

    const control = obtenerPool(process.env.CONTROL_DATABASE_URL);
    const clientControl = await control.connect();
    let tenant;
    const claveBloqueo = `provisionar-tenant:${slugNormalizado}`;

    try {
        await clientControl.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [claveBloqueo]);
        await clientControl.query('BEGIN');
        try {
            const { rows: [encontrado] } = await clientControl.query(`
                SELECT tenant_id, slug, database_name, database_secret_ref, base_oid, generacion_acceso FROM control_tenants
                WHERE slug = $1 AND estado IN ('activo', 'error')
                  AND registro_oid = 'control_tenants'::regclass::oid
                FOR UPDATE
            `, [slugNormalizado]);
            if (!encontrado) {
                throw new ErrorAprovisionamiento('El tenant debe estar registrado y activo o en estado de error en control_tenants.');
            }

            await clientControl.query(`
                UPDATE control_tenants
                SET estado = 'migrando',
                    ultimo_error_provisionamiento = NULL,
                    provisionamiento_iniciado_en = CURRENT_TIMESTAMP
                WHERE tenant_id = $1
            `, [encontrado.tenant_id]);
            tenant = encontrado;
            await clientControl.query('COMMIT');
        } catch (error) {
            await clientControl.query('ROLLBACK').catch(() => {});
            throw error;
        }

        const poolTenant = await obtenerPoolTenant(tenant);
        const poolMigracion = opciones.databaseUrlMigracion
            ? obtenerPool(opciones.databaseUrlMigracion, { max: 2 })
            : poolTenant;
        if (poolTenant === control || poolMigracion === control) {
            throw new ErrorAprovisionamiento('El tenant requiere una base operativa separada del control plane.');
        }
        for (const pool of new Set([poolTenant, poolMigracion])) {
            const { rows: [{ coincide }] } = await pool.query(
                'SELECT current_database() = $1 AS coincide', [tenant.database_name]
            );
            if (!coincide) throw new ErrorAprovisionamiento('La base operativa no coincide con el registro del tenant.');
        }

        let generada = false;
        const version = await ejecutarMigracionesEnPool(poolMigracion, async (clientTenant) => {
            await inicializarConfiguracion(clientTenant);
            const credenciales = await sincronizarDeveloper(clientTenant, tenant.tenant_id, password, Boolean(opciones.rotarDeveloper));
            generada = credenciales.cambiada && !passwordEntorno;
            if (generada && opciones.custodiarDeveloper) {
                try {
                    await opciones.custodiarDeveloper(tenant.tenant_id, password);
                } catch {
                    throw new ErrorAprovisionamiento('No se pudo custodiar la credencial técnica.');
                }
            }
        });

        await clientControl.query(`
            UPDATE control_tenants
            SET schema_version = $2,
                estado = 'activo',
                ultimo_error_provisionamiento = NULL,
                actualizado_en = CASE
                    WHEN schema_version IS DISTINCT FROM $2 THEN CURRENT_TIMESTAMP
                    ELSE actualizado_en
                END
            WHERE tenant_id = $1
        `, [tenant.tenant_id, version]);
        return opciones.returnCredentials ? { version, generada } : version;
    } catch (error) {
        const mensaje = error instanceof ErrorAprovisionamiento ? error.message : 'Error de aprovisionamiento.';
        if (tenant) {
            await clientControl.query(`
                UPDATE control_tenants
                SET estado = 'error',
                    ultimo_error_provisionamiento = $2,
                    actualizado_en = CURRENT_TIMESTAMP
                WHERE tenant_id = $1
            `, [tenant.tenant_id, mensaje]).catch(() => {});
        }
        throw error;
    } finally {
        await clientControl.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [claveBloqueo]).catch(() => {});
        clientControl.release();
    }
}

if (require.main === module) {
    const slug = process.argv[2];
    const rotarDeveloper = process.argv.includes('--rotar-developer');
    if (!slug) {
        console.error('Uso: npm run provision:tenant -- <slug> [--rotar-developer]');
        process.exitCode = 1;
    } else {
        provisionarTenant(slug, { rotarDeveloper })
            .finally(cerrarPoolsPostgres)
            .then((version) => {
                console.log(`Tenant aprovisionado (versión ${version}).`);
            })
            .catch((error) => {
                console.error(error instanceof ErrorAprovisionamiento
                    ? error.message
                    : 'No se pudo aprovisionar el tenant.');
                process.exitCode = 1;
            });
    }
}

module.exports = { provisionarTenant, prepararVerificador };
