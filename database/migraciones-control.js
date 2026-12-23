/**
 * Esquema mínimo del control plane. Las bases operativas de cada negocio se
 * migrarán por separado y nunca dentro de esta misma transacción.
 */
const { obtenerPool, cerrarPoolsPostgres, enTransaccionPostgres } = require('./postgres');

async function ejecutarMigracionesControl() {
    const pool = obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 2 });
    await enTransaccionPostgres(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':migraciones-control', 0))");
        await client.query(`
            CREATE TABLE IF NOT EXISTS control_tenants (
                tenant_id UUID PRIMARY KEY,
                nombre TEXT NOT NULL,
                slug TEXT NOT NULL UNIQUE,
                database_name TEXT NOT NULL,
                database_secret_ref TEXT,
                plan TEXT NOT NULL DEFAULT 'standard',
                estado TEXT NOT NULL DEFAULT 'activo'
                    CHECK (estado IN ('activo', 'suspendido', 'migrando', 'error', 'archivado')),
                schema_version INTEGER NOT NULL DEFAULT 0,
                ultimo_backup_exitoso TIMESTAMPTZ,
                ultimo_error_provisionamiento TEXT,
                provisionamiento_iniciado_en TIMESTAMPTZ,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

            ALTER TABLE control_tenants ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE control_tenants ADD COLUMN IF NOT EXISTS ultimo_error_provisionamiento TEXT;
            ALTER TABLE control_tenants ADD COLUMN IF NOT EXISTS provisionamiento_iniciado_en TIMESTAMPTZ;

            -- Fijar el origen existente una sola vez. Repetir la migración nunca
            -- debe legitimar una sustitución, ni siquiera bajo el mismo nombre.
            DO $origen$
            BEGIN
                IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'control_tenants'::regclass
                               AND attname = 'base_oid' AND NOT attisdropped) THEN
                    ALTER TABLE control_tenants ADD COLUMN base_oid oid;
                    UPDATE control_tenants t SET base_oid = d.oid
                    FROM pg_catalog.pg_database d WHERE d.datname = t.database_name;
                END IF;
            END $origen$;
            ALTER TABLE control_tenants ADD COLUMN IF NOT EXISTS generacion_acceso UUID NOT NULL DEFAULT gen_random_uuid();
            ALTER TABLE control_tenants ADD COLUMN IF NOT EXISTS registro_oid oid NOT NULL DEFAULT 'control_tenants'::regclass::oid;
            CREATE OR REPLACE FUNCTION fijar_base_inicial() RETURNS trigger LANGUAGE plpgsql AS $alta$
            BEGIN
                SELECT oid INTO NEW.base_oid FROM pg_catalog.pg_database WHERE datname = NEW.database_name;
                RETURN NEW;
            END $alta$;
            CREATE OR REPLACE TRIGGER control_base_inicial BEFORE INSERT ON control_tenants
                FOR EACH ROW EXECUTE FUNCTION fijar_base_inicial();

            ALTER TABLE control_tenants DROP CONSTRAINT IF EXISTS control_tenants_estado_check;
            ALTER TABLE control_tenants ADD CONSTRAINT control_tenants_estado_check
                CHECK (estado IN ('activo', 'suspendido', 'migrando', 'error', 'archivado'));

            CREATE INDEX IF NOT EXISTS control_tenants_estado_idx
                ON control_tenants (estado);
        `);
    });
}

// Solo por petición explícita de mantenimiento. El bootstrap ordinario no crea
// tablas de identidad ni necesita privilegios para administrar el panel.
// La instalación de identidad (15.04) sigue disponible por separado. Repetirla
// en un control con planes instalados no modifica ni retrocede su historial.
async function ejecutarMigracionesPlataforma({
    planes = false, suscripciones = false, pruebas = false, cobros = false, altas = false, soporte = false
} = {}) {
    if (pruebas === true || cobros === true || altas === true) suscripciones = true;
    const pool = obtenerPool(process.env.CONTROL_DATABASE_URL, { max: 2 });
    await enTransaccionPostgres(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':migraciones-control', 0))");
        const { rows: [destino] } = await client.query(`
            SELECT current_database() AS base, to_regclass('control_tenants') IS NOT NULL
                AND to_regclass('schema_migrations') IS NULL AS control
        `);
        if (!destino.control) throw new Error('Se requiere una base de control preparada.');
        if ((cobros === true || altas === true) && (process.env.NODE_ENV === 'production' || !process.env.POSTGRES_TEST_URL
            || !(process.env.NODE_ENV === 'test' || process.env.POS_E2E_BOUND_PORT)
            || !/^pos_f3_[a-f0-9]{20}_\d+$/.test(destino.base))) {
            throw new Error(altas ? 'Altas disponibles solo en un control temporal de pruebas.'
                : 'Cobros disponibles solo en un control temporal de pruebas.');
        }
        await client.query(`CREATE TABLE IF NOT EXISTS plataforma_migraciones (
            version INTEGER PRIMARY KEY, aplicada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        )`);
        const { rows } = await client.query('SELECT version FROM plataforma_migraciones ORDER BY version');
        if (rows.length > 3 || rows.some(({ version }, i) => version !== i + 1)) {
            throw new Error('Historial de plataforma incompatible.');
        }
        if (!rows.length) await client.query(`
            CREATE TABLE plataforma_identidad (
                id UUID PRIMARY KEY,
                titular BOOLEAN NOT NULL UNIQUE DEFAULT TRUE CHECK (titular),
                usuario TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                estado TEXT NOT NULL DEFAULT 'pendiente'
                    CHECK (estado IN ('pendiente','activa','reinscripcion','bloqueada')),
                permisos TEXT[] NOT NULL DEFAULT '{}',
                factor TEXT,
                ultimo_paso BIGINT,
                CHECK (estado <> 'activa' OR (factor IS NOT NULL AND ultimo_paso IS NOT NULL))
            );
            CREATE TABLE plataforma_retos (
                resumen TEXT PRIMARY KEY,
                actor UUID NOT NULL REFERENCES plataforma_identidad,
                fase TEXT NOT NULL CHECK (fase IN ('alta','inscripcion','ingreso','reinscripcion')),
                expira_en TIMESTAMPTZ NOT NULL,
                consumido_en TIMESTAMPTZ,
                factor TEXT
            );
            CREATE INDEX plataforma_retos_actor ON plataforma_retos (actor, consumido_en);
            CREATE TABLE plataforma_reservas (
                resumen TEXT PRIMARY KEY,
                actor UUID NOT NULL REFERENCES plataforma_identidad,
                consumido_en TIMESTAMPTZ,
                invalidado_en TIMESTAMPTZ
            );
            CREATE INDEX plataforma_reservas_actor ON plataforma_reservas (actor);
            CREATE TABLE plataforma_sesiones (
                resumen TEXT PRIMARY KEY,
                actor UUID NOT NULL REFERENCES plataforma_identidad,
                mfa_en TIMESTAMPTZ NOT NULL,
                actividad_en TIMESTAMPTZ NOT NULL,
                revocada_en TIMESTAMPTZ
            );
            CREATE INDEX plataforma_sesiones_actor ON plataforma_sesiones (actor, revocada_en);
            CREATE TABLE plataforma_limites (
                clave TEXT PRIMARY KEY,
                fallos TIMESTAMPTZ[] NOT NULL,
                bloqueo_hasta TIMESTAMPTZ
            );
            CREATE TABLE plataforma_eventos (
                id UUID PRIMARY KEY,
                instante TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                actor UUID,
                operacion TEXT NOT NULL,
                destino UUID,
                resultado TEXT NOT NULL CHECK (resultado IN ('aceptado','rechazado')),
                motivo TEXT NOT NULL,
                correlacion UUID NOT NULL
            );
            CREATE INDEX plataforma_eventos_instante ON plataforma_eventos (instante, id);
            CREATE FUNCTION proteger_eventos_plataforma() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    RAISE EXCEPTION 'Historial de solo inserción';
                END
            $$;
            CREATE TRIGGER plataforma_eventos_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE
                ON plataforma_eventos FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
            -- Un bloqueo de custodia también invalida portadores y retos en
            -- otras instancias, aunque se quite el bloqueo más adelante.
            CREATE FUNCTION bloquear_titular_plataforma() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    UPDATE plataforma_sesiones SET revocada_en = clock_timestamp()
                        WHERE actor = NEW.id AND revocada_en IS NULL;
                    UPDATE plataforma_retos SET consumido_en = clock_timestamp(), factor = NULL
                        WHERE actor = NEW.id AND consumido_en IS NULL;
                    UPDATE plataforma_reservas SET invalidado_en = clock_timestamp()
                        WHERE actor = NEW.id AND consumido_en IS NULL AND invalidado_en IS NULL;
                    INSERT INTO plataforma_eventos (id, operacion, destino, resultado, motivo, correlacion)
                        VALUES (gen_random_uuid(), 'bloquear', NEW.id, 'aceptado', 'custodia', gen_random_uuid());
                    RETURN NEW;
                END
            $$;
            CREATE TRIGGER plataforma_bloqueo AFTER UPDATE OF estado ON plataforma_identidad
                FOR EACH ROW WHEN (NEW.estado = 'bloqueada' AND OLD.estado <> NEW.estado)
                EXECUTE FUNCTION bloquear_titular_plataforma();
            INSERT INTO plataforma_migraciones (version) VALUES (1);
        `);
        if ((planes === true || suscripciones === true) && rows.length < 2) await client.query(`
            -- Propuestas sin tarifa. Una asignación fija una versión concreta.
            -- control_tenants.plan conserva el texto original, incluso "standard".
            CREATE TABLE plataforma_planes (
                codigo TEXT NOT NULL CHECK (codigo IN ('basico','estandar','premium')),
                version INTEGER NOT NULL CHECK (version > 0),
                comparacion TEXT NOT NULL CHECK (comparacion IN ('ninguna','general','completa')),
                precio_menor BIGINT CHECK (precio_menor BETWEEN 0 AND 9007199254740991),
                moneda TEXT CHECK (moneda ~ '^[A-Z]{3}$'),
                efectiva_desde TIMESTAMPTZ NOT NULL,
                operacion_id UUID UNIQUE,
                PRIMARY KEY (codigo, version),
                CHECK ((precio_menor IS NULL) = (moneda IS NULL)),
                CHECK ((version = 1) = (operacion_id IS NULL))
            );
            INSERT INTO plataforma_planes (codigo, version, comparacion, efectiva_desde)
                VALUES ('basico', 1, 'ninguna', CURRENT_TIMESTAMP),
                       ('estandar', 1, 'general', CURRENT_TIMESTAMP),
                       ('premium', 1, 'completa', CURRENT_TIMESTAMP);
            CREATE TABLE plataforma_asignaciones (
                tenant_id UUID NOT NULL REFERENCES control_tenants,
                revision INTEGER NOT NULL CHECK (revision > 0),
                codigo TEXT NOT NULL,
                version INTEGER NOT NULL,
                asignada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                operacion_id UUID NOT NULL UNIQUE,
                PRIMARY KEY (tenant_id, revision),
                FOREIGN KEY (codigo, version) REFERENCES plataforma_planes
            );
            CREATE INDEX plataforma_asignaciones_plan ON plataforma_asignaciones (codigo, version);
            CREATE TRIGGER plataforma_planes_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE
                ON plataforma_planes FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
            CREATE TRIGGER plataforma_asignaciones_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE
                ON plataforma_asignaciones FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
            INSERT INTO plataforma_migraciones (version) VALUES (2);
        `);
        if (suscripciones === true && rows.length < 3) await client.query(`
            -- Fechas civiles de La Paz. Cada revisión describe el resultado del
            -- cambio desde su corte, sin modificar el estado técnico ni el plan.
            CREATE TABLE plataforma_suscripciones (
                tenant_id UUID NOT NULL REFERENCES control_tenants,
                revision INTEGER NOT NULL CHECK (revision > 0),
                operacion_id UUID NOT NULL UNIQUE,
                tipo TEXT NOT NULL CHECK (tipo IN ('alta','renovar','cancelar','reactivar')),
                efectiva_desde DATE NOT NULL CHECK (isfinite(efectiva_desde)),
                vence_el DATE,
                dia_ancla SMALLINT,
                registrada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                PRIMARY KEY (tenant_id, revision),
                CHECK ((revision = 1) = (tipo = 'alta')),
                CHECK (CASE WHEN tipo = 'cancelar' THEN vence_el IS NULL AND dia_ancla IS NULL
                        ELSE vence_el IS NOT NULL AND isfinite(vence_el) AND vence_el > efectiva_desde
                             AND dia_ancla IS NOT NULL AND dia_ancla BETWEEN 1 AND 31 END)
            );
            CREATE INDEX plataforma_suscripciones_fecha
                ON plataforma_suscripciones (tenant_id, efectiva_desde, revision);
            CREATE TRIGGER plataforma_suscripciones_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE
                ON plataforma_suscripciones FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
            INSERT INTO plataforma_migraciones (version) VALUES (3);
        `);
        if (pruebas === true) await instalarPruebas(client);
        if (cobros === true) await instalarCobros(client);
        if (altas === true) await instalarAltas(client);
        if (pruebas === true || altas === true) await protegerPruebaAlta(client);
        if (soporte === true) await instalarSoporte(client);
    });
}

// Extensión optativa desde identidad v1. No asigna permisos ni modifica
// el inventario, el historial comercial o las bases operativas.
async function instalarSoporte(client) {
    const { rows: [estado] } = await client.query(`
        SELECT to_regclass('soporte_casos') IS NOT NULL AS casos,
               to_regclass('soporte_historial') IS NOT NULL AS historial,
               to_regclass('soporte_limites') IS NOT NULL AS limites,
               EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('soporte_historial')
                       AND tgname = 'soporte_historial_inmutable' AND tgenabled = 'O') AS protegido
    `);
    if (Object.values(estado).every(Boolean)) return;
    if (Object.values(estado).some(Boolean)) throw new Error('Instalación de soporte incompleta.');
    await client.query(`
        CREATE TABLE soporte_casos (
            id UUID PRIMARY KEY,
            numero BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
            tenant_id UUID NOT NULL REFERENCES control_tenants,
            solicitante BIGINT NOT NULL CHECK (solicitante > 0),
            asunto TEXT NOT NULL CHECK (char_length(asunto) BETWEEN 1 AND 120),
            responsable UUID REFERENCES plataforma_identidad,
            estado TEXT NOT NULL DEFAULT 'abierto' CHECK (estado IN ('abierto','cerrado')),
            creado_en TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
            actualizado_en TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
            cerrado_en TIMESTAMPTZ,
            CHECK ((estado = 'cerrado') = (cerrado_en IS NOT NULL)),
            UNIQUE (tenant_id, id, solicitante)
        );
        CREATE INDEX soporte_solicitante ON soporte_casos (tenant_id, solicitante, numero);
        CREATE INDEX soporte_retencion ON soporte_casos (cerrado_en) WHERE cerrado_en IS NOT NULL;
        CREATE TABLE soporte_historial (
            id UUID PRIMARY KEY,
            orden BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
            tenant_id UUID NOT NULL,
            caso_id UUID NOT NULL,
            solicitante BIGINT NOT NULL,
            titular UUID REFERENCES plataforma_identidad,
            operacion_id UUID NOT NULL,
            tipo TEXT NOT NULL CHECK (tipo IN ('crear','comentar','asignar','nota','responder','cerrar','reabrir')),
            interno BOOLEAN GENERATED ALWAYS AS (tipo IN ('nota','asignar')) STORED,
            texto TEXT CHECK (char_length(texto) BETWEEN 1 AND 2000),
            instante TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
            FOREIGN KEY (tenant_id, caso_id, solicitante)
                REFERENCES soporte_casos (tenant_id, id, solicitante),
            CHECK ((tipo IN ('crear','comentar','nota','responder')) = (texto IS NOT NULL)),
            CHECK (CASE WHEN tipo IN ('crear','comentar') THEN titular IS NULL
                        WHEN tipo IN ('asignar','nota','responder') THEN titular IS NOT NULL
                        ELSE TRUE END)
        );
        CREATE UNIQUE INDEX soporte_reintento_local ON soporte_historial
            (tenant_id, solicitante, operacion_id) WHERE titular IS NULL;
        CREATE UNIQUE INDEX soporte_reintento_panel ON soporte_historial
            (titular, operacion_id) WHERE titular IS NOT NULL;
        CREATE INDEX soporte_cronologia ON soporte_historial (caso_id, interno, orden);
        CREATE TRIGGER soporte_historial_inmutable BEFORE UPDATE OR DELETE OR TRUNCATE
            ON soporte_historial FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
        CREATE TABLE soporte_limites (
            clave TEXT PRIMARY KEY,
            inicio TIMESTAMPTZ NOT NULL,
            cantidad INTEGER NOT NULL CHECK (cantidad > 0)
        );
    `);
}

// Extensión optativa de v3. Una colisión histórica cancela toda la instalación.
// El registro habitual y sus estados siguen sirviendo a mantenimiento y al POS.
async function instalarAltas(client) {
    const { rows: [estado] } = await client.query(`
        SELECT to_regclass('plataforma_altas') IS NOT NULL AS instalada,
            to_regclass('altas_slug') IS NOT NULL AND to_regclass('altas_base') IS NOT NULL AS reservas,
            (SELECT count(*)::int FROM pg_trigger WHERE tgenabled = 'O' AND
                (tgrelid, tgname) IN (('control_tenants'::regclass, 'altas_activacion'),
                    ('plataforma_asignaciones'::regclass, 'altas_plan'),
                    ('plataforma_suscripciones'::regclass, 'altas_vigencia'))) AS controles
    `);
    if (estado.controles !== (estado.instalada ? 3 : 0) || estado.instalada !== estado.reservas) {
        throw new Error('Instalación de altas incompleta.');
    }
    if (estado.instalada) return;
    await client.query(`
        CREATE UNIQUE INDEX altas_slug ON control_tenants (lower(btrim(slug)));
        CREATE UNIQUE INDEX altas_base ON control_tenants (left(lower(btrim(database_name)), 63));
        CREATE TABLE plataforma_altas (
            operacion_id UUID PRIMARY KEY,
            tenant_id UUID NOT NULL UNIQUE REFERENCES control_tenants,
            actor UUID NOT NULL REFERENCES plataforma_identidad,
            nombre TEXT NOT NULL,
            slug TEXT NOT NULL UNIQUE CHECK (slug <> 'panel' AND slug ~ '^[a-z0-9]([a-z0-9-]{0,53}[a-z0-9])?$'),
            codigo TEXT NOT NULL,
            version INTEGER NOT NULL,
            usuarios INTEGER NOT NULL CHECK (usuarios > 0),
            terminales INTEGER NOT NULL CHECK (terminales > 0),
            dias_prueba SMALLINT CHECK (dias_prueba BETWEEN 1 AND 365),
            etapa TEXT NOT NULL DEFAULT 'registrada' CHECK (etapa IN
                ('registrada','base','secreto','migrada','configurada','incorporacion','activada')),
            base_fisica TEXT UNIQUE CHECK (base_fisica ~ '^pos_f3_[a-f0-9]{20}_[0-9]+$'),
            secreto_id UUID UNIQUE,
            intentos INTEGER NOT NULL DEFAULT 0 CHECK (intentos >= 0),
            error TEXT CHECK (error IN ('base','secreto','migracion','configuracion','asignacion')),
            creada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            actualizada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            inicio DATE,
            vencimiento DATE,
            CHECK ((base_fisica IS NULL) = (secreto_id IS NULL)),
            CHECK (etapa = 'registrada' OR base_fisica IS NOT NULL),
            CHECK ((inicio IS NULL) = (vencimiento IS NULL)),
            CHECK ((etapa = 'activada') = (inicio IS NOT NULL)),
            CHECK (vencimiento > inicio),
            FOREIGN KEY (codigo, version) REFERENCES plataforma_planes
        );
        CREATE INDEX altas_actor ON plataforma_altas (actor);
        CREATE INDEX altas_plan_version ON plataforma_altas (codigo, version);

        -- Los módulos de planes y suscripciones también aceptan suspendidos.
        -- Proteger la primera asignación incluso frente a esas otras entradas.
        CREATE FUNCTION proteger_comercial_alta() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE alta plataforma_altas%ROWTYPE;
        BEGIN
            IF EXISTS (SELECT FROM plataforma_altas WHERE operacion_id = NEW.operacion_id
                AND tenant_id <> NEW.tenant_id) THEN
                RAISE EXCEPTION 'Identificador reservado';
            END IF;
            SELECT * INTO alta FROM plataforma_altas WHERE tenant_id = NEW.tenant_id FOR UPDATE;
            IF FOUND AND alta.etapa <> 'activada' THEN
                IF alta.etapa <> 'incorporacion' OR NEW.operacion_id <> alta.operacion_id THEN
                    RAISE EXCEPTION 'Incorporación pendiente';
                END IF;
                IF TG_TABLE_NAME = 'plataforma_asignaciones' THEN
                    IF NEW.revision <> 1 OR (NEW.codigo, NEW.version) <> (alta.codigo, alta.version) THEN
                        RAISE EXCEPTION 'Plan incompatible';
                    END IF;
                ELSIF (TG_TABLE_NAME = 'plataforma_pruebas') <> (alta.dias_prueba IS NOT NULL) OR NOT EXISTS (
                    SELECT FROM control_tenants WHERE tenant_id = NEW.tenant_id AND estado = 'activo'
                ) THEN
                    RAISE EXCEPTION 'Vigencia prematura';
                END IF;
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER altas_plan BEFORE INSERT ON plataforma_asignaciones
            FOR EACH ROW EXECUTE FUNCTION proteger_comercial_alta();
        CREATE TRIGGER altas_vigencia BEFORE INSERT ON plataforma_suscripciones
            FOR EACH ROW EXECUTE FUNCTION proteger_comercial_alta();

        -- 17.04 podrá activar y conceder la prueba en una única transacción.
        -- Ninguna otra conexión debe observar un activo sin su vigencia.
        CREATE FUNCTION comprobar_activacion_alta() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF EXISTS (SELECT FROM plataforma_altas WHERE tenant_id <> NEW.tenant_id
                AND left(lower(btrim(NEW.database_name)), 63) IN (base_fisica, 'negocio_' || replace(slug, '-', '_'))) THEN
                RAISE EXCEPTION 'Base reservada para otra alta';
            END IF;
            IF EXISTS (SELECT FROM plataforma_altas a JOIN control_tenants t USING (tenant_id)
                WHERE a.tenant_id = NEW.tenant_id AND a.etapa <> 'activada'
                  AND (t.estado <> 'suspendido' OR t.slug <> a.slug
                    OR t.database_name <> 'negocio_' || replace(a.slug, '-', '_')
                    OR t.database_secret_ref IS NOT NULL)) THEN
                RAISE EXCEPTION 'Alta pendiente de activación';
            END IF;
            RETURN NULL;
        END $$;
        CREATE CONSTRAINT TRIGGER altas_activacion AFTER INSERT OR UPDATE ON control_tenants
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION comprobar_activacion_alta();
    `);
}

// Cualquiera de las dos extensiones puede instalarse primero.
async function protegerPruebaAlta(client) {
    const { rows: [estado] } = await client.query(`
        SELECT to_regclass('plataforma_pruebas') IS NOT NULL AND to_regclass('plataforma_altas') IS NOT NULL AS ambas,
            EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('plataforma_pruebas')
                AND tgname = 'altas_prueba' AND tgenabled = 'O') AS protegida
    `);
    if (estado.ambas && !estado.protegida) await client.query(`
        CREATE TRIGGER altas_prueba BEFORE INSERT ON plataforma_pruebas
            FOR EACH ROW EXECUTE FUNCTION proteger_comercial_alta()
    `);
}

// Extensión opcional sobre v3. La pareja de tablas se instala bajo el mismo
// bloqueo de migraciones y en la misma transacción que sus dependencias.
async function instalarPruebas(client) {
    const { rows: [estado] } = await client.query(`
        SELECT to_regclass('plataforma_pruebas') IS NOT NULL AS pruebas,
               to_regclass('plataforma_conversiones') IS NOT NULL AS conversiones
    `);
    if (estado.pruebas !== estado.conversiones) throw new Error('Instalación de pruebas incompleta.');
    if (estado.pruebas) return;
    await client.query(`
        CREATE TABLE plataforma_pruebas (
            tenant_id UUID PRIMARY KEY REFERENCES control_tenants,
            operacion_id UUID NOT NULL UNIQUE,
            concedida_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            inicio DATE NOT NULL CHECK (isfinite(inicio)),
            duracion_dias SMALLINT NOT NULL CHECK (duracion_dias BETWEEN 1 AND 365),
            fin DATE NOT NULL CHECK (fin = inicio + duracion_dias::integer)
        );
        CREATE TABLE plataforma_conversiones (
            tenant_id UUID PRIMARY KEY REFERENCES plataforma_pruebas,
            revision_plan INTEGER NOT NULL,
            revision_suscripcion INTEGER NOT NULL CHECK (revision_suscripcion = 1),
            FOREIGN KEY (tenant_id, revision_plan) REFERENCES plataforma_asignaciones,
            FOREIGN KEY (tenant_id, revision_suscripcion) REFERENCES plataforma_suscripciones
        );
        CREATE TRIGGER plataforma_pruebas_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE
            ON plataforma_pruebas FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
        CREATE TRIGGER plataforma_conversiones_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE
            ON plataforma_conversiones FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
    `);
}

// Extensión independiente de las pruebas gratuitas. La clave compuesta
// impide vincular un movimiento a otra empresa, periodo, moneda o tipo.
async function instalarCobros(client) {
    const { rows: [estado] } = await client.query(`
        SELECT to_regclass('plataforma_suscripciones') IS NOT NULL AS suscripciones,
               to_regclass('plataforma_cobros') IS NOT NULL AS instalada,
               EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('plataforma_cobros')
                       AND tgname = 'plataforma_cobros_inmutables' AND tgenabled = 'O') AS protegida
    `);
    if (!estado.suscripciones || estado.instalada !== estado.protegida) throw new Error('Instalación de cobros incompleta.');
    if (estado.instalada) return;
    await client.query(`
        CREATE TABLE plataforma_cobros (
            operacion_id UUID PRIMARY KEY,
            tenant_id UUID NOT NULL REFERENCES control_tenants,
            periodo DATE NOT NULL CHECK (isfinite(periodo) AND EXTRACT(DAY FROM periodo) = 1),
            moneda TEXT NOT NULL CHECK (moneda IN ('BOB','USD')),
            importe_menor BIGINT NOT NULL CHECK (importe_menor BETWEEN 1 AND 9007199254740991),
            fecha_efectiva DATE NOT NULL CHECK (isfinite(fecha_efectiva)),
            referencia TEXT NOT NULL CHECK (referencia ~ '^[A-Z]{2,6}-[0-9]{1,8}$'),
            motivo TEXT NOT NULL,
            actor UUID NOT NULL REFERENCES plataforma_identidad,
            registrado_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            tipo TEXT NOT NULL,
            origen_id UUID,
            tipo_origen TEXT GENERATED ALWAYS AS
                (CASE tipo WHEN 'pago' THEN 'compromiso' WHEN 'reversion' THEN 'pago' END) STORED,
            CHECK ((tipo = 'compromiso' AND origen_id IS NULL AND motivo = 'acuerdo')
                OR (tipo = 'pago' AND origen_id IS NOT NULL AND motivo = 'recepcion_confirmada')
                OR (tipo = 'reversion' AND origen_id IS NOT NULL AND motivo IN
                    ('duplicado','importe_erroneo','fecha_erronea','imputacion_erronea'))),
            UNIQUE (tenant_id, referencia),
            UNIQUE (tenant_id, periodo, moneda, tipo, operacion_id),
            FOREIGN KEY (tenant_id, periodo, moneda, tipo_origen, origen_id)
                REFERENCES plataforma_cobros (tenant_id, periodo, moneda, tipo, operacion_id)
        );
        CREATE UNIQUE INDEX plataforma_cobros_pacto ON plataforma_cobros (tenant_id, periodo)
            WHERE tipo = 'compromiso';
        CREATE UNIQUE INDEX plataforma_cobros_reversion ON plataforma_cobros (origen_id)
            WHERE tipo = 'reversion';
        CREATE INDEX plataforma_cobros_periodo ON plataforma_cobros (periodo, moneda);
        CREATE INDEX plataforma_cobros_fecha ON plataforma_cobros (fecha_efectiva)
            WHERE tipo <> 'compromiso';
        CREATE TRIGGER plataforma_cobros_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE
            ON plataforma_cobros FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_plataforma();
    `);
}

// Los errores del controlador pueden incluir la URL o credenciales.
function diagnosticoControl(error) {
    if (!process.env.CONTROL_DATABASE_URL?.trim()) {
        return 'Falta CONTROL_DATABASE_URL. Configúrala en .env.local o en el entorno.';
    }
    switch (error?.code) {
        case 'ERR_INVALID_URL': return 'Revisa el formato de CONTROL_DATABASE_URL.';
        case 'ECONNREFUSED':
        case 'ENOTFOUND':
        case 'ETIMEDOUT': return 'Revisa que PostgreSQL esté disponible y que el servidor y puerto sean correctos.';
        case '28P01':
        case '28000': return 'PostgreSQL rechazó la autenticación. Revisa las credenciales de control.';
        case '3D000': return 'La base de control indicada en CONTROL_DATABASE_URL no existe.';
        case '42501': return 'El rol de migración no tiene los permisos necesarios en la base de control.';
        default: return /^[A-Z0-9]{5}$/.test(error?.code) ? `Código PostgreSQL ${error.code}.`
            : 'Revisa la configuración de CONTROL_DATABASE_URL y los registros de PostgreSQL.';
    }
}

if (require.main === module) {
    const conSuscripciones = process.argv[3] === '--planes' && process.argv[4] === '--suscripciones';
    const extensiones = conSuscripciones ? process.argv.slice(5) : [];
    const migrar = process.argv[2] === '--plataforma'
        ? () => ejecutarMigracionesPlataforma({
            planes: process.argv[3] === '--planes',
            suscripciones: conSuscripciones,
            pruebas: extensiones.includes('--pruebas'),
            cobros: extensiones.includes('--cobros'),
            altas: extensiones.includes('--altas'),
            soporte: process.argv.slice(3).includes('--soporte')
        })
        : ejecutarMigracionesControl;
    migrar()
        .finally(cerrarPoolsPostgres)
        .then(() => console.log('Migraciones del control plane completadas.'))
        .catch(error => {
            console.error('No se pudieron completar las migraciones del control plane.', diagnosticoControl(error));
            process.exitCode = 1;
        });
}

module.exports = { ejecutarMigracionesControl, ejecutarMigracionesPlataforma };
