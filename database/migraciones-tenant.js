/**
 * Historial canónico del esquema operativo PostgreSQL.
 * Las versiones publicadas son inmutables y se aplican en orden por base.
 */
const { obtenerPool, cerrarPoolsPostgres, enTransaccionPostgres } = require('./postgres');
const { obtenerPoolTenant, obtenerTenantPorId } = require('../server/tenancy/tenant-registry');
const { cifrarPasswordSmtp, PREFIJO, obtenerClaveSmtp } = require('../server/lib/cifrado-smtp');

const migraciones = [
    {
        version: 1,
        sql: `
            CREATE TABLE IF NOT EXISTS configuracion_negocio (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                nombre_negocio TEXT DEFAULT 'Mi Negocio',
                modalidad_nombre TEXT DEFAULT 'Artículos No Perecederos',
                usa_stock_directo INTEGER DEFAULT 1,
                usa_vencimiento INTEGER DEFAULT 0,
                usa_recetas_ensamblaje INTEGER DEFAULT 0,
                habilita_apps_comida INTEGER DEFAULT 0,
                habilita_delivery INTEGER DEFAULT 0,
                configurado INTEGER DEFAULT 0,
                nit_negocio TEXT DEFAULT '',
                regimen_tributario TEXT DEFAULT 'simplificado_control_interno',
                emite_factura INTEGER DEFAULT 0,
                iva_porcentaje DOUBLE PRECISION DEFAULT 13,
                it_porcentaje DOUBLE PRECISION DEFAULT 3,
                usa_respaldo_compras_egresos INTEGER DEFAULT 1,
                it_base TEXT DEFAULT 'todas_las_ventas'
            );

            CREATE TABLE IF NOT EXISTS usuarios (
                id BIGSERIAL PRIMARY KEY,
                tenant_id UUID NOT NULL,
                nombre TEXT NOT NULL,
                nombre_usuario TEXT NOT NULL,
                pin_o_password TEXT NOT NULL,
                rol TEXT NOT NULL,
                activo INTEGER NOT NULL DEFAULT 1,
                puede_registrar_respaldo_fiscal INTEGER NOT NULL DEFAULT 1,
                CONSTRAINT usuarios_tenant_id_id_uq UNIQUE (tenant_id, id),
                CONSTRAINT usuarios_tenant_nombre_usuario_uq UNIQUE (tenant_id, nombre_usuario)
            );

            CREATE TABLE IF NOT EXISTS cajas_fisicas (
                id BIGSERIAL PRIMARY KEY,
                nombre TEXT NOT NULL UNIQUE,
                activa INTEGER NOT NULL DEFAULT 1,
                creada_en TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                habilita_respaldo_fiscal INTEGER DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS categorias (
                id BIGSERIAL PRIMARY KEY,
                nombre TEXT NOT NULL UNIQUE,
                activo INTEGER DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS productos (
                id BIGSERIAL PRIMARY KEY,
                nombre TEXT NOT NULL,
                precio DOUBLE PRECISION NOT NULL,
                costo DOUBLE PRECISION DEFAULT 0,
                categoria TEXT DEFAULT 'General',
                unidad_medida TEXT DEFAULT 'unidades',
                tipo_inventario TEXT DEFAULT 'libre',
                stock DOUBLE PRECISION,
                stock_minimo DOUBLE PRECISION DEFAULT 0,
                fecha_vencimiento TEXT,
                activo INTEGER DEFAULT 1,
                limite_maximo_activo INTEGER DEFAULT 0,
                limite_unidades_total DOUBLE PRECISION,
                limite_unidades_restante DOUBLE PRECISION,
                fecha_inicio_vigencia TEXT,
                fecha_fin_vigencia TEXT
            );

            CREATE TABLE IF NOT EXISTS insumos (
                id BIGSERIAL PRIMARY KEY,
                nombre TEXT NOT NULL,
                unidad_medida TEXT NOT NULL,
                stock_actual DOUBLE PRECISION DEFAULT 0,
                costo_por_unidad DOUBLE PRECISION DEFAULT 0,
                stock_seguridad DOUBLE PRECISION DEFAULT 0,
                tiempo_entrega_dias INTEGER DEFAULT 1,
                fecha_vencimiento TEXT,
                activo INTEGER DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS grupos_modificadores (
                id BIGSERIAL PRIMARY KEY,
                nombre TEXT NOT NULL,
                tipo_seleccion TEXT NOT NULL DEFAULT 'unica',
                es_obligatorio INTEGER NOT NULL DEFAULT 0,
                activo INTEGER NOT NULL DEFAULT 1,
                creado_en TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS recetas (
                id BIGSERIAL PRIMARY KEY,
                producto_id BIGINT NOT NULL REFERENCES productos(id),
                insumo_id BIGINT NOT NULL REFERENCES insumos(id),
                cantidad_requerida DOUBLE PRECISION NOT NULL,
                UNIQUE (producto_id, insumo_id)
            );

            CREATE TABLE IF NOT EXISTS producto_grupos_modificadores (
                producto_id BIGINT NOT NULL REFERENCES productos(id),
                grupo_id BIGINT NOT NULL REFERENCES grupos_modificadores(id),
                PRIMARY KEY (producto_id, grupo_id)
            );

            CREATE TABLE IF NOT EXISTS modificadores_opciones (
                id BIGSERIAL PRIMARY KEY,
                grupo_id BIGINT NOT NULL REFERENCES grupos_modificadores(id),
                nombre TEXT NOT NULL,
                insumo_id BIGINT REFERENCES insumos(id),
                cantidad_insumo DOUBLE PRECISION DEFAULT 0,
                precio_adicional DOUBLE PRECISION NOT NULL DEFAULT 0,
                insumo_reemplazado_id BIGINT REFERENCES insumos(id),
                es_default INTEGER NOT NULL DEFAULT 0,
                activo INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS combo_componentes (
                id BIGSERIAL PRIMARY KEY,
                combo_producto_id BIGINT NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
                componente_producto_id BIGINT NOT NULL REFERENCES productos(id) ON DELETE RESTRICT,
                cantidad DOUBLE PRECISION NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cajas (
                id BIGSERIAL PRIMARY KEY,
                usuario_id BIGINT NOT NULL REFERENCES usuarios(id),
                caja_fisica_id BIGINT REFERENCES cajas_fisicas(id),
                monto_inicial DOUBLE PRECISION NOT NULL,
                efectivo_esperado DOUBLE PRECISION,
                efectivo_real DOUBLE PRECISION,
                qr_esperado DOUBLE PRECISION DEFAULT 0,
                qr_real DOUBLE PRECISION,
                diferencia_efectivo DOUBLE PRECISION,
                diferencia_qr DOUBLE PRECISION,
                estado TEXT DEFAULT 'abierta',
                veces_reabierta INTEGER DEFAULT 0,
                historial_reaperturas TEXT DEFAULT '',
                observaciones_cierre TEXT DEFAULT '',
                fecha_apertura TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                fecha_cierre TIMESTAMPTZ
            );

            CREATE TABLE IF NOT EXISTS movimientos (
                id BIGSERIAL PRIMARY KEY,
                caja_id BIGINT NOT NULL REFERENCES cajas(id),
                usuario_id BIGINT NOT NULL REFERENCES usuarios(id),
                tipo TEXT NOT NULL,
                categoria_contable TEXT NOT NULL DEFAULT 'venta',
                subtotal_bruto DOUBLE PRECISION NOT NULL DEFAULT 0,
                descuento_total DOUBLE PRECISION NOT NULL DEFAULT 0,
                monto DOUBLE PRECISION NOT NULL,
                metodo_pago TEXT NOT NULL,
                monto_efectivo DOUBLE PRECISION NOT NULL DEFAULT 0,
                monto_qr DOUBLE PRECISION NOT NULL DEFAULT 0,
                referencia_qr TEXT,
                monto_recibido DOUBLE PRECISION,
                cambio DOUBLE PRECISION DEFAULT 0,
                tipo_comprobante TEXT NOT NULL DEFAULT 'recibo',
                nro_factura TEXT,
                cuf_autorizacion TEXT DEFAULT '',
                codigo_control TEXT DEFAULT '0',
                tipo_compra INTEGER DEFAULT 1,
                cliente_nit_ci TEXT,
                cliente_razon_social TEXT,
                descripcion TEXT DEFAULT '',
                canal_venta TEXT DEFAULT 'local',
                datos_entrega TEXT DEFAULT '',
                referencia_externa TEXT DEFAULT '',
                estado TEXT DEFAULT 'completado',
                fecha_hora TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                anulado_por BIGINT REFERENCES usuarios(id),
                fecha_anulacion TIMESTAMPTZ,
                motivo_anulacion TEXT,
                regimen_tributario TEXT,
                iva_porcentaje DOUBLE PRECISION DEFAULT 0,
                it_porcentaje DOUBLE PRECISION DEFAULT 0,
                iva_monto DOUBLE PRECISION DEFAULT 0,
                it_monto DOUBLE PRECISION DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS movimientos_pagos (
                id BIGSERIAL PRIMARY KEY,
                movimiento_id BIGINT NOT NULL REFERENCES movimientos(id) ON DELETE CASCADE,
                metodo_pago TEXT NOT NULL,
                monto DOUBLE PRECISION NOT NULL,
                referencia TEXT
            );

            CREATE TABLE IF NOT EXISTS detalle_movimientos (
                id BIGSERIAL PRIMARY KEY,
                movimiento_id BIGINT NOT NULL REFERENCES movimientos(id),
                producto_id BIGINT NOT NULL REFERENCES productos(id),
                cantidad DOUBLE PRECISION NOT NULL,
                precio_unitario DOUBLE PRECISION NOT NULL,
                costo_unitario DOUBLE PRECISION NOT NULL,
                subtotal DOUBLE PRECISION NOT NULL
            );

            CREATE TABLE IF NOT EXISTS detalle_movimientos_combos (
                id BIGSERIAL PRIMARY KEY,
                detalle_movimiento_id BIGINT NOT NULL REFERENCES detalle_movimientos(id) ON DELETE CASCADE,
                componente_producto_id BIGINT NOT NULL REFERENCES productos(id),
                cantidad_unitaria DOUBLE PRECISION NOT NULL,
                cantidad_total DOUBLE PRECISION NOT NULL,
                costo_unitario_congelado DOUBLE PRECISION NOT NULL
            );

            CREATE TABLE IF NOT EXISTS detalle_movimientos_modificadores (
                id BIGSERIAL PRIMARY KEY,
                detalle_movimiento_id BIGINT NOT NULL REFERENCES detalle_movimientos(id),
                modificador_opcion_id BIGINT REFERENCES modificadores_opciones(id),
                nombre TEXT NOT NULL,
                precio_adicional DOUBLE PRECISION NOT NULL DEFAULT 0,
                costo_adicional DOUBLE PRECISION NOT NULL DEFAULT 0,
                insumo_id BIGINT REFERENCES insumos(id),
                cantidad_insumo DOUBLE PRECISION DEFAULT 0,
                insumo_reemplazado_id BIGINT REFERENCES insumos(id)
            );

            CREATE TABLE IF NOT EXISTS movimientos_productos_directos (
                id BIGSERIAL PRIMARY KEY,
                producto_id BIGINT NOT NULL REFERENCES productos(id),
                movimiento_id BIGINT REFERENCES movimientos(id),
                usuario_id BIGINT REFERENCES usuarios(id),
                tipo TEXT NOT NULL,
                cantidad DOUBLE PRECISION NOT NULL,
                stock_resultante DOUBLE PRECISION NOT NULL,
                costo_unitario DOUBLE PRECISION NOT NULL,
                costo_promedio_resultante DOUBLE PRECISION DEFAULT 0,
                monto_total DOUBLE PRECISION NOT NULL DEFAULT 0,
                proveedor_nombre TEXT,
                proveedor_nit TEXT,
                nro_factura_compra TEXT,
                nro_autorizacion_cuf TEXT DEFAULT '',
                codigo_control TEXT DEFAULT '0',
                tipo_compra INTEGER DEFAULT 1,
                con_factura INTEGER DEFAULT 0,
                motivo TEXT DEFAULT '',
                fecha_hora TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS movimientos_insumos (
                id BIGSERIAL PRIMARY KEY,
                insumo_id BIGINT NOT NULL REFERENCES insumos(id),
                movimiento_id BIGINT REFERENCES movimientos(id),
                usuario_id BIGINT REFERENCES usuarios(id),
                tipo TEXT NOT NULL,
                cantidad DOUBLE PRECISION NOT NULL,
                stock_resultante DOUBLE PRECISION NOT NULL DEFAULT 0,
                costo_unitario DOUBLE PRECISION NOT NULL,
                costo_promedio_resultante DOUBLE PRECISION NOT NULL DEFAULT 0,
                monto_total_compra DOUBLE PRECISION DEFAULT 0,
                proveedor_nombre TEXT,
                proveedor_nit TEXT,
                nro_factura_compra TEXT,
                nro_autorizacion_cuf TEXT DEFAULT '',
                codigo_control TEXT DEFAULT '0',
                tipo_compra INTEGER DEFAULT 1,
                con_factura INTEGER DEFAULT 0,
                motivo TEXT DEFAULT '',
                fecha_hora TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS producto_lotes (
                id BIGSERIAL PRIMARY KEY,
                producto_id BIGINT NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
                fecha_vencimiento TEXT NOT NULL,
                stock DOUBLE PRECISION NOT NULL DEFAULT 0,
                costo_unitario DOUBLE PRECISION NOT NULL DEFAULT 0,
                activo INTEGER NOT NULL DEFAULT 1,
                creado_en TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS configuracion_smtp (
                id INTEGER PRIMARY KEY,
                host TEXT,
                puerto INTEGER,
                secure INTEGER,
                usuario TEXT,
                password TEXT,
                remitente_nombre TEXT,
                activo INTEGER DEFAULT 0,
                actualizado_en TIMESTAMPTZ
            );

            CREATE TABLE IF NOT EXISTS notificacion_destinatarios (
                id BIGSERIAL PRIMARY KEY,
                email TEXT UNIQUE,
                nombre TEXT,
                verificado INTEGER DEFAULT 0,
                codigo_verificacion TEXT,
                codigo_expira TIMESTAMPTZ,
                intentos_fallidos INTEGER DEFAULT 0,
                activo INTEGER DEFAULT 1,
                creado_por BIGINT REFERENCES usuarios(id),
                creado_en TIMESTAMPTZ,
                verificado_en TIMESTAMPTZ
            );

            CREATE TABLE IF NOT EXISTS dispositivos_pos (
                id BIGSERIAL PRIMARY KEY,
                tenant_id UUID NOT NULL,
                nombre TEXT NOT NULL,
                clave_publica TEXT NOT NULL,
                estado TEXT NOT NULL DEFAULT 'pendiente'
                    CHECK (estado IN ('pendiente', 'activo', 'revocado')),
                creado_por BIGINT NOT NULL,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                ultimo_acceso TIMESTAMPTZ,
                revocado_en TIMESTAMPTZ,
                CONSTRAINT dispositivos_pos_tenant_creador_fk
                    FOREIGN KEY (tenant_id, creado_por) REFERENCES usuarios (tenant_id, id),
                CONSTRAINT dispositivos_pos_tenant_clave_uq UNIQUE (tenant_id, clave_publica),
                CONSTRAINT dispositivos_pos_revocacion_ck CHECK (
                    (estado = 'revocado' AND revocado_en IS NOT NULL)
                    OR (estado <> 'revocado' AND revocado_en IS NULL)
                )
            );

            CREATE INDEX IF NOT EXISTS movimientos_fecha_hora_idx ON movimientos (fecha_hora);
            CREATE INDEX IF NOT EXISTS movimientos_caja_idx ON movimientos (caja_id);
            CREATE INDEX IF NOT EXISTS detalle_movimientos_movimiento_idx ON detalle_movimientos (movimiento_id);
            CREATE INDEX IF NOT EXISTS producto_lotes_producto_vencimiento_idx ON producto_lotes (producto_id, fecha_vencimiento);
            CREATE INDEX IF NOT EXISTS dispositivos_pos_tenant_estado_idx ON dispositivos_pos (tenant_id, estado);
        `
    },
    {
        version: 2,
        sql: `
            ALTER TABLE configuracion_negocio
                ALTER COLUMN iva_porcentaje TYPE NUMERIC,
                ALTER COLUMN it_porcentaje TYPE NUMERIC;
            ALTER TABLE usuarios
                ADD CONSTRAINT usuarios_rol_ck CHECK (rol IN ('user', 'admin', 'propietario', 'developer'));
            ALTER TABLE productos
                ALTER COLUMN precio TYPE NUMERIC,
                ALTER COLUMN costo TYPE NUMERIC,
                ALTER COLUMN fecha_inicio_vigencia TYPE TIMESTAMPTZ
                    USING NULLIF(BTRIM(fecha_inicio_vigencia), '')::timestamptz,
                ALTER COLUMN fecha_fin_vigencia TYPE TIMESTAMPTZ
                    USING NULLIF(BTRIM(fecha_fin_vigencia), '')::timestamptz,
                ADD CONSTRAINT productos_tipo_inventario_ck
                    CHECK (tipo_inventario IN ('libre', 'directo', 'receta', 'combo'));
            ALTER TABLE insumos ALTER COLUMN costo_por_unidad TYPE NUMERIC;
            ALTER TABLE grupos_modificadores
                ADD CONSTRAINT grupos_modificadores_tipo_ck CHECK (tipo_seleccion IN ('unica', 'multiple'));
            ALTER TABLE modificadores_opciones ALTER COLUMN precio_adicional TYPE NUMERIC;
            ALTER TABLE combo_componentes
                ADD CONSTRAINT combo_componentes_cantidad_ck CHECK (cantidad > 0);
            ALTER TABLE cajas
                ALTER COLUMN caja_fisica_id SET DEFAULT 1,
                ALTER COLUMN monto_inicial TYPE NUMERIC,
                ALTER COLUMN efectivo_esperado TYPE NUMERIC,
                ALTER COLUMN efectivo_real TYPE NUMERIC,
                ALTER COLUMN qr_esperado TYPE NUMERIC,
                ALTER COLUMN qr_real TYPE NUMERIC,
                ALTER COLUMN diferencia_efectivo TYPE NUMERIC,
                ALTER COLUMN diferencia_qr TYPE NUMERIC,
                ADD CONSTRAINT cajas_estado_ck CHECK (estado IN ('abierta', 'cerrada'));
            ALTER TABLE movimientos
                ALTER COLUMN subtotal_bruto TYPE NUMERIC,
                ALTER COLUMN descuento_total TYPE NUMERIC,
                ALTER COLUMN monto TYPE NUMERIC,
                ALTER COLUMN monto_efectivo TYPE NUMERIC,
                ALTER COLUMN monto_qr TYPE NUMERIC,
                ALTER COLUMN monto_recibido TYPE NUMERIC,
                ALTER COLUMN cambio TYPE NUMERIC,
                ALTER COLUMN iva_porcentaje TYPE NUMERIC,
                ALTER COLUMN it_porcentaje TYPE NUMERIC,
                ALTER COLUMN iva_monto TYPE NUMERIC,
                ALTER COLUMN it_monto TYPE NUMERIC,
                ADD CONSTRAINT movimientos_tipo_ck CHECK (tipo IN ('ingreso', 'egreso')),
                ADD CONSTRAINT movimientos_categoria_ck CHECK (categoria_contable IN (
                    'venta', 'aporte_cambio', 'gasto_operativo', 'compra_insumo', 'pago_proveedor', 'retiro_dueno', 'otro'
                )),
                ADD CONSTRAINT movimientos_metodo_pago_ck CHECK (metodo_pago IN ('efectivo', 'qr', 'mixto')),
                ADD CONSTRAINT movimientos_comprobante_ck CHECK (tipo_comprobante IN ('recibo', 'factura', 'sin_respaldo')),
                ADD CONSTRAINT movimientos_estado_ck CHECK (estado IN ('completado', 'anulado'));
            ALTER TABLE movimientos_pagos
                ALTER COLUMN monto TYPE NUMERIC,
                ADD CONSTRAINT movimientos_pagos_metodo_ck CHECK (metodo_pago IN ('efectivo', 'qr', 'pedidos_ya', 'yango')),
                ADD CONSTRAINT movimientos_pagos_monto_ck CHECK (monto > 0);
            ALTER TABLE detalle_movimientos
                ALTER COLUMN precio_unitario TYPE NUMERIC,
                ALTER COLUMN costo_unitario TYPE NUMERIC,
                ALTER COLUMN subtotal TYPE NUMERIC;
            ALTER TABLE detalle_movimientos_combos ALTER COLUMN costo_unitario_congelado TYPE NUMERIC;
            ALTER TABLE detalle_movimientos_modificadores
                ALTER COLUMN precio_adicional TYPE NUMERIC,
                ALTER COLUMN costo_adicional TYPE NUMERIC;
            ALTER TABLE movimientos_productos_directos
                ALTER COLUMN costo_unitario TYPE NUMERIC,
                ALTER COLUMN costo_promedio_resultante TYPE NUMERIC,
                ALTER COLUMN monto_total TYPE NUMERIC,
                ADD CONSTRAINT movimientos_productos_directos_tipo_ck CHECK (tipo IN (
                    'inventario_inicial', 'compra', 'venta', 'merma', 'reingreso_anulacion', 'ajuste'
                ));
            ALTER TABLE movimientos_insumos
                ALTER COLUMN costo_unitario TYPE NUMERIC,
                ALTER COLUMN costo_promedio_resultante TYPE NUMERIC,
                ALTER COLUMN monto_total_compra TYPE NUMERIC,
                ADD CONSTRAINT movimientos_insumos_tipo_ck CHECK (tipo IN (
                    'inventario_inicial', 'compra', 'consumo_venta', 'merma', 'reingreso_anulacion', 'ajuste'
                ));
            ALTER TABLE producto_lotes ALTER COLUMN costo_unitario TYPE NUMERIC;
            ALTER TABLE configuracion_smtp ADD CONSTRAINT configuracion_smtp_singleton_ck CHECK (id = 1);
            ALTER TABLE notificacion_destinatarios
                DROP CONSTRAINT notificacion_destinatarios_creado_por_fkey,
                ADD CONSTRAINT notificacion_destinatarios_creado_por_fkey
                    FOREIGN KEY (creado_por) REFERENCES usuarios(id) ON DELETE SET NULL;

            CREATE UNIQUE INDEX usuarios_tenant_nombre_visible_ci_uq ON usuarios (tenant_id, LOWER(nombre));
            CREATE UNIQUE INDEX usuarios_tenant_nombre_usuario_ci_uq ON usuarios (tenant_id, LOWER(nombre_usuario));
            CREATE UNIQUE INDEX categorias_nombre_ci_uq ON categorias (LOWER(nombre));
            CREATE UNIQUE INDEX una_caja_abierta_por_usuario ON cajas (usuario_id) WHERE estado = 'abierta';
            CREATE UNIQUE INDEX una_caja_abierta_por_estacion ON cajas (caja_fisica_id) WHERE estado = 'abierta';
            CREATE INDEX idx_mod_opc_grupo ON modificadores_opciones (grupo_id);
            CREATE INDEX idx_det_mov_mod ON detalle_movimientos_modificadores (detalle_movimiento_id);
            CREATE INDEX idx_combo_comp_combo ON combo_componentes (combo_producto_id);
            CREATE INDEX idx_combo_comp_prod ON combo_componentes (componente_producto_id);
            CREATE INDEX idx_det_mov_combos ON detalle_movimientos_combos (detalle_movimiento_id);
            CREATE INDEX idx_movimientos_cat ON movimientos (categoria_contable);
            CREATE INDEX idx_mov_pagos_movimiento ON movimientos_pagos (movimiento_id);
            CREATE INDEX idx_mov_prod_dir_prod ON movimientos_productos_directos (producto_id);
            CREATE INDEX idx_mov_prod_dir_mov ON movimientos_productos_directos (movimiento_id);
            CREATE INDEX idx_movimientos_insumos_insumo_id ON movimientos_insumos (insumo_id);
            CREATE INDEX idx_movimientos_insumos_movimiento_id ON movimientos_insumos (movimiento_id);
            CREATE INDEX idx_producto_lotes_fecha_vencimiento ON producto_lotes (fecha_vencimiento);
        `
    },
    {
        version: 3,
        sql: `
            ALTER TABLE configuracion_negocio
                ADD COLUMN IF NOT EXISTS nombre_corto TEXT DEFAULT '',
                ADD COLUMN IF NOT EXISTS logo_url TEXT DEFAULT '',
                ADD COLUMN IF NOT EXISTS color_primario TEXT NOT NULL DEFAULT '#0284C7',
                ADD COLUMN IF NOT EXISTS color_secundario TEXT NOT NULL DEFAULT '#0F172A',
                ADD COLUMN IF NOT EXISTS tema_visual TEXT NOT NULL DEFAULT 'claro';

            ALTER TABLE configuracion_negocio
                DROP CONSTRAINT IF EXISTS configuracion_negocio_color_primario_ck,
                DROP CONSTRAINT IF EXISTS configuracion_negocio_color_secundario_ck,
                DROP CONSTRAINT IF EXISTS configuracion_negocio_tema_visual_ck;

            ALTER TABLE configuracion_negocio
                ADD CONSTRAINT configuracion_negocio_color_primario_ck
                    CHECK (color_primario ~ '^#[0-9A-Fa-f]{6}$'),
                ADD CONSTRAINT configuracion_negocio_color_secundario_ck
                    CHECK (color_secundario ~ '^#[0-9A-Fa-f]{6}$'),
                ADD CONSTRAINT configuracion_negocio_tema_visual_ck
                    CHECK (tema_visual IN ('claro', 'oscuro', 'sistema'));
        `
    }
    ,{
        version: 4,
        sql: `
            CREATE TABLE IF NOT EXISTS login_intentos (
                clave TEXT PRIMARY KEY,
                contador INTEGER NOT NULL DEFAULT 0,
                primer_intento TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                bloqueado_hasta TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS login_intentos_bloqueado_idx ON login_intentos (bloqueado_hasta);
            CREATE TABLE IF NOT EXISTS dispositivo_pruebas_usadas (
                tenant_id UUID NOT NULL,
                device_id BIGINT NOT NULL,
                hash_desafio TEXT NOT NULL,
                expira_en TIMESTAMPTZ NOT NULL,
                PRIMARY KEY (tenant_id, device_id, hash_desafio)
            );
            CREATE INDEX IF NOT EXISTS dispositivo_pruebas_expira_idx ON dispositivo_pruebas_usadas (expira_en);
        `,
        async aplicar(client) {
            const { rows } = await client.query("SELECT id, password FROM configuracion_smtp WHERE password IS NOT NULL AND password <> '' FOR UPDATE");
            if (rows.length) obtenerClaveSmtp();
            for (const fila of rows) {
                if (!String(fila.password).startsWith(PREFIJO)) {
                    await client.query('UPDATE configuracion_smtp SET password = $1 WHERE id = $2', [cifrarPasswordSmtp(fila.password), fila.id]);
                }
            }
        }
    },
    {
        version: 5,
        sql: `
            CREATE TABLE IF NOT EXISTS sesiones_admin (
                tenant_id UUID NOT NULL,
                sesion_id UUID PRIMARY KEY,
                usuario_id BIGINT NOT NULL,
                creada_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                expira_en TIMESTAMPTZ NOT NULL,
                revocada_en TIMESTAMPTZ,
                CONSTRAINT sesiones_admin_tenant_usuario_fk FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS sesiones_admin_tenant_idx ON sesiones_admin (tenant_id, usuario_id, revocada_en);
            CREATE INDEX IF NOT EXISTS sesiones_admin_expira_idx ON sesiones_admin (expira_en);
        `
    },
    {
        version: 6,
        sql: `
            CREATE TABLE IF NOT EXISTS dispositivos_pos_desafios (
                tenant_id UUID NOT NULL,
                hash_codigo TEXT NOT NULL,
                administrador_id BIGINT NOT NULL,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                expira_en TIMESTAMPTZ NOT NULL,
                usado_en TIMESTAMPTZ,
                PRIMARY KEY (tenant_id, hash_codigo),
                FOREIGN KEY (tenant_id, administrador_id) REFERENCES usuarios (tenant_id, id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS dispositivos_pos_desafios_expira_idx ON dispositivos_pos_desafios (expira_en);
        `
    },
    {
        version: 7,
        sql: `
            CREATE TABLE correos_cierre (
                caja_id BIGINT NOT NULL REFERENCES cajas (id),
                veces_reabierta INTEGER NOT NULL CHECK (veces_reabierta >= 0),
                datos JSONB,
                message_id TEXT NOT NULL UNIQUE,
                intentos INTEGER NOT NULL DEFAULT 0,
                disponible_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                reserva_token UUID,
                destinatarios_pendientes TEXT[],
                enviado_en TIMESTAMPTZ,
                ultimo_error TEXT,
                PRIMARY KEY (caja_id, veces_reabierta),
                CHECK ((enviado_en IS NULL) = (datos IS NOT NULL))
            );
            CREATE INDEX correos_cierre_disponibles_idx
                ON correos_cierre (disponible_en, caja_id, veces_reabierta) WHERE enviado_en IS NULL;
        `
    },
    {
        version: 8,
        sql: `
            CREATE TABLE presentaciones_stock (
                id BIGSERIAL PRIMARY KEY,
                insumo_id BIGINT NOT NULL REFERENCES insumos(id),
                nombre TEXT NOT NULL,
                cantidad_base NUMERIC(18,4) NOT NULL CHECK (cantidad_base > 0),
                activo INTEGER NOT NULL DEFAULT 1,
                UNIQUE (insumo_id, nombre)
            );
            CREATE INDEX presentaciones_stock_insumo_idx ON presentaciones_stock (insumo_id);
            ALTER TABLE movimientos_insumos
                ADD COLUMN presentacion_id BIGINT REFERENCES presentaciones_stock(id),
                ADD COLUMN cantidad_presentaciones NUMERIC(18,4),
                ADD COLUMN factor_base_snapshot NUMERIC(18,4),
                ADD COLUMN nombre_presentacion_snapshot TEXT,
                ADD COLUMN movimiento_origen_id BIGINT REFERENCES movimientos_insumos(id),
                ADD COLUMN stock_antes NUMERIC(18,4),
                ADD COLUMN cpp_antes NUMERIC(18,6),
                ADD COLUMN conteo_envases_cerrados INTEGER,
                ADD COLUMN conteo_sueltos_base NUMERIC(18,4),
                ADD COLUMN conteo_factor_base_snapshot NUMERIC(18,4);
            ALTER TABLE movimientos_insumos
                DROP CONSTRAINT movimientos_insumos_tipo_ck,
                ADD CONSTRAINT movimientos_insumos_tipo_ck CHECK (tipo IN (
                    'inventario_inicial', 'compra', 'consumo_venta', 'merma',
                    'reingreso_anulacion', 'ajuste', 'reverso_compra'
                ));
        `
    },
    {
        version: 9,
        sql: `
            -- Conserva referencias históricas y oculta combos que perderán componentes con stock directo.
            UPDATE productos p SET activo = 0
            WHERE p.tipo_inventario = 'combo' AND EXISTS (
                SELECT 1 FROM combo_componentes cc
                JOIN productos componente ON componente.id = cc.componente_producto_id
                WHERE cc.combo_producto_id = p.id AND componente.tipo_inventario = 'directo'
            );
            -- Archiva las referencias de detalle histórico sin conservarlas como artículos de stock.
            UPDATE productos SET tipo_inventario = 'libre', activo = 0 WHERE tipo_inventario = 'directo';
            ALTER TABLE productos
                DROP CONSTRAINT productos_tipo_inventario_ck,
                ADD CONSTRAINT productos_tipo_inventario_ck
                    CHECK (tipo_inventario IN ('libre', 'receta', 'combo'));
            DROP TABLE IF EXISTS movimientos_productos_directos;
            DROP TABLE IF EXISTS producto_lotes;
            ALTER TABLE productos
                DROP COLUMN IF EXISTS stock,
                DROP COLUMN IF EXISTS stock_minimo,
                DROP COLUMN IF EXISTS fecha_vencimiento;
            ALTER TABLE configuracion_negocio DROP COLUMN IF EXISTS usa_stock_directo;
        `
    },
    {
        version: 10,
        sql: `
            CREATE TABLE proveedores (
                id BIGSERIAL PRIMARY KEY,
                nit TEXT,
                nombre TEXT NOT NULL,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX proveedores_nit_idx ON proveedores (nit) WHERE nit IS NOT NULL AND btrim(nit) <> '';

            ALTER TABLE movimientos
                ADD COLUMN proveedor_id BIGINT REFERENCES proveedores(id),
                ADD COLUMN proveedor_nit_snapshot TEXT,
                ADD COLUMN proveedor_nombre_snapshot TEXT,
                ADD COLUMN cliente_tipo_documento TEXT,
                ADD COLUMN cliente_complemento TEXT,
                ADD COLUMN cliente_correo TEXT,
                ADD COLUMN cliente_excepcion_identificacion TEXT,
                ADD COLUMN fecha_factura DATE,
                ADD COLUMN motivo_descuento TEXT,
                ADD COLUMN subcategoria_gasto TEXT,
                ADD COLUMN motivo_diferencia TEXT,
                ADD COLUMN nro_recibo_interno BIGINT,
                ADD COLUMN fiscal_ambito TEXT;
            ALTER TABLE movimientos_insumos
                ADD COLUMN proveedor_id BIGINT REFERENCES proveedores(id),
                ADD COLUMN fecha_factura DATE,
                ADD COLUMN datos_fiscales_pendientes BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE cajas ADD COLUMN motivo_diferencia TEXT;

            CREATE SEQUENCE recibos_internos_seq;
            ALTER TABLE movimientos ALTER COLUMN nro_recibo_interno SET DEFAULT nextval('recibos_internos_seq');
            CREATE UNIQUE INDEX movimientos_recibo_interno_uq ON movimientos (nro_recibo_interno) WHERE nro_recibo_interno IS NOT NULL;
            -- El ámbito lo entrega el emisor; sin él no se presupone que el número sea global.
            CREATE UNIQUE INDEX movimientos_cuf_emitido_uq ON movimientos (cuf_autorizacion)
                WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura' AND estado <> 'anulado'
                  AND fiscal_ambito IS NOT NULL
                  AND NULLIF(btrim(cuf_autorizacion), '') IS NOT NULL AND btrim(cuf_autorizacion) <> '0';
            CREATE UNIQUE INDEX movimientos_numero_fiscal_ambito_uq ON movimientos (fiscal_ambito, nro_factura)
                WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura' AND estado <> 'anulado'
                  AND fiscal_ambito IS NOT NULL AND nro_factura IS NOT NULL;

            ALTER TABLE movimientos_pagos DROP CONSTRAINT movimientos_pagos_movimiento_id_fkey;
            ALTER TABLE movimientos_pagos ADD CONSTRAINT movimientos_pagos_movimiento_id_fkey
                FOREIGN KEY (movimiento_id) REFERENCES movimientos(id) ON DELETE RESTRICT;

            UPDATE movimientos
               SET proveedor_nit_snapshot = NULLIF(btrim(cliente_nit_ci), ''),
                   proveedor_nombre_snapshot = NULLIF(btrim(cliente_razon_social), '')
             WHERE tipo = 'egreso' AND tipo_comprobante = 'factura';

            CREATE TABLE eventos_auditoria (
                id BIGSERIAL PRIMARY KEY,
                entidad TEXT NOT NULL,
                entidad_id BIGINT NOT NULL,
                evento TEXT NOT NULL,
                antes JSONB,
                despues JSONB,
                actor_id BIGINT REFERENCES usuarios(id),
                motivo TEXT,
                ocurrido_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX eventos_auditoria_entidad_idx ON eventos_auditoria (entidad, entidad_id, id);
            CREATE FUNCTION proteger_eventos_auditoria() RETURNS trigger LANGUAGE plpgsql AS $audit$
            BEGIN
                RAISE EXCEPTION 'La bitácora de auditoría es inmutable';
            END $audit$;
            CREATE TRIGGER eventos_auditoria_inmutables BEFORE UPDATE OR DELETE ON eventos_auditoria
                FOR EACH ROW EXECUTE FUNCTION proteger_eventos_auditoria();

            CREATE FUNCTION auditar_historia_v10() RETURNS trigger LANGUAGE plpgsql AS $audit$
            DECLARE nombre_evento TEXT;
            BEGIN
                IF TG_OP = 'TRUNCATE' THEN
                    RAISE EXCEPTION 'No se puede vaciar la tabla histórica %', TG_TABLE_NAME;
                END IF;
                IF TG_OP = 'DELETE' THEN
                    RAISE EXCEPTION 'No se pueden borrar registros históricos de %', TG_TABLE_NAME;
                END IF;
                IF TG_TABLE_NAME IN ('movimientos_pagos', 'detalle_movimientos') THEN
                    RAISE EXCEPTION 'No se pueden modificar registros históricos de %', TG_TABLE_NAME;
                ELSIF TG_TABLE_NAME = 'movimientos' THEN
                    -- La aplicación v9 añade texto al anular; se conserva el original también durante rollback.
                    IF OLD.estado = 'completado' AND NEW.estado = 'anulado' THEN
                        NEW.descripcion := OLD.descripcion;
                    END IF;
                    IF (to_jsonb(NEW) - 'estado' - 'anulado_por' - 'fecha_anulacion' - 'motivo_anulacion')
                        IS DISTINCT FROM (to_jsonb(OLD) - 'estado' - 'anulado_por' - 'fecha_anulacion' - 'motivo_anulacion')
                        OR OLD.estado IS DISTINCT FROM 'completado' OR NEW.estado IS DISTINCT FROM 'anulado'
                        OR NEW.anulado_por IS NULL OR NULLIF(btrim(NEW.motivo_anulacion), '') IS NULL
                        OR NEW.fecha_anulacion IS NULL THEN
                        RAISE EXCEPTION 'Solo se permite la anulación auditada de movimientos';
                    END IF;
                    nombre_evento := 'anulacion';
                ELSIF TG_TABLE_NAME = 'cajas' THEN
                    IF (to_jsonb(NEW) - 'estado' - 'veces_reabierta' - 'historial_reaperturas'
                        - 'efectivo_esperado' - 'efectivo_real' - 'qr_esperado' - 'qr_real'
                        - 'diferencia_efectivo' - 'diferencia_qr' - 'observaciones_cierre'
                        - 'fecha_cierre' - 'motivo_diferencia')
                        IS DISTINCT FROM (to_jsonb(OLD) - 'estado' - 'veces_reabierta' - 'historial_reaperturas'
                        - 'efectivo_esperado' - 'efectivo_real' - 'qr_esperado' - 'qr_real'
                        - 'diferencia_efectivo' - 'diferencia_qr' - 'observaciones_cierre'
                        - 'fecha_cierre' - 'motivo_diferencia') THEN
                        RAISE EXCEPTION 'No se pueden modificar datos originales de caja';
                    END IF;
                    IF OLD.estado = 'abierta' AND NEW.estado = 'cerrada' AND NEW.fecha_cierre IS NOT NULL THEN
                        nombre_evento := 'cierre';
                    ELSIF OLD.estado = 'cerrada' AND NEW.estado = 'abierta'
                        AND NEW.veces_reabierta = OLD.veces_reabierta + 1
                        AND NEW.historial_reaperturas IS DISTINCT FROM OLD.historial_reaperturas THEN
                        nombre_evento := 'reapertura';
                    ELSE
                        RAISE EXCEPTION 'Transición de caja no autorizada';
                    END IF;
                ELSE
                    nombre_evento := 'cambio_configuracion';
                END IF;
                INSERT INTO eventos_auditoria (entidad, entidad_id, evento, antes, despues, actor_id, motivo)
                VALUES (TG_TABLE_NAME, OLD.id, nombre_evento, to_jsonb(OLD), to_jsonb(NEW),
                    CASE WHEN TG_TABLE_NAME = 'movimientos' THEN (to_jsonb(NEW)->>'anulado_por')::BIGINT
                         ELSE NULLIF(current_setting('app.actor_id', true), '')::BIGINT END,
                    CASE WHEN TG_TABLE_NAME = 'movimientos' THEN to_jsonb(NEW)->>'motivo_anulacion'
                         WHEN TG_TABLE_NAME = 'cajas' AND nombre_evento = 'reapertura'
                             THEN current_setting('app.audit_reason', true)
                         WHEN TG_TABLE_NAME = 'cajas' THEN to_jsonb(NEW)->>'motivo_diferencia' ELSE NULL END);
                RETURN NEW;
            END $audit$;
            CREATE TRIGGER movimientos_historia_v10 BEFORE UPDATE OR DELETE ON movimientos
                FOR EACH ROW EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER pagos_historia_v10 BEFORE UPDATE OR DELETE ON movimientos_pagos
                FOR EACH ROW EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER detalles_historia_v10 BEFORE UPDATE OR DELETE ON detalle_movimientos
                FOR EACH ROW EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER cajas_historia_v10 BEFORE UPDATE OR DELETE ON cajas
                FOR EACH ROW EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER configuracion_historia_v10 BEFORE UPDATE OR DELETE ON configuracion_negocio
                FOR EACH ROW EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER movimientos_no_truncar_v10 BEFORE TRUNCATE ON movimientos
                FOR EACH STATEMENT EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER pagos_no_truncar_v10 BEFORE TRUNCATE ON movimientos_pagos
                FOR EACH STATEMENT EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER detalles_no_truncar_v10 BEFORE TRUNCATE ON detalle_movimientos
                FOR EACH STATEMENT EXECUTE FUNCTION auditar_historia_v10();
            CREATE TRIGGER cajas_no_truncar_v10 BEFORE TRUNCATE ON cajas
                FOR EACH STATEMENT EXECUTE FUNCTION auditar_historia_v10();

            -- Los datos anteriores siguen disponibles; los vacíos se señalan para revisión fiscal.
            UPDATE movimientos_insumos SET datos_fiscales_pendientes = TRUE
                WHERE tipo = 'compra' AND con_factura = 1;
        `
    },
    {
        version: 11,
        sql: `
            -- La v10 publicada permanece intacta. Una identidad confirmada conserva
            -- su unicidad incluso si la venta se anula posteriormente.
            DROP INDEX movimientos_cuf_emitido_uq;
            DROP INDEX movimientos_numero_fiscal_ambito_uq;
            CREATE UNIQUE INDEX movimientos_cuf_confirmado_uq ON movimientos (btrim(cuf_autorizacion))
                WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura'
                  AND fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
                  AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
                  AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0');
            CREATE UNIQUE INDEX movimientos_numero_confirmado_uq
                ON movimientos (btrim(fiscal_ambito), btrim(nro_factura))
                WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura'
                  AND fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
                  AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
                  AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0');

            DROP TRIGGER movimientos_historia_v10 ON movimientos;
            CREATE FUNCTION auditar_movimiento_v11() RETURNS trigger LANGUAGE plpgsql AS $audit$
            BEGIN
                IF TG_OP = 'DELETE' THEN
                    RAISE EXCEPTION 'No se pueden borrar registros históricos de movimientos';
                END IF;

                IF OLD.tipo = 'ingreso' AND OLD.tipo_comprobante = 'factura'
                    AND OLD.estado = 'completado' AND NEW.estado = OLD.estado
                    AND NOT (
                        OLD.fiscal_ambito IS NOT NULL AND btrim(OLD.fiscal_ambito) NOT IN ('', '0')
                        AND OLD.nro_factura IS NOT NULL AND btrim(OLD.nro_factura) NOT IN ('', '0')
                        AND OLD.cuf_autorizacion IS NOT NULL AND btrim(OLD.cuf_autorizacion) NOT IN ('', '0')
                    )
                    AND NEW.fiscal_ambito IS NOT NULL AND btrim(NEW.fiscal_ambito) NOT IN ('', '0')
                    AND NEW.nro_factura IS NOT NULL AND btrim(NEW.nro_factura) NOT IN ('', '0')
                    AND NEW.cuf_autorizacion IS NOT NULL AND btrim(NEW.cuf_autorizacion) NOT IN ('', '0')
                    AND NEW.fiscal_ambito = btrim(NEW.fiscal_ambito)
                    AND NEW.nro_factura = btrim(NEW.nro_factura)
                    AND NEW.cuf_autorizacion = btrim(NEW.cuf_autorizacion)
                    AND (OLD.fiscal_ambito, OLD.nro_factura, OLD.cuf_autorizacion)
                        IS DISTINCT FROM (NEW.fiscal_ambito, NEW.nro_factura, NEW.cuf_autorizacion)
                    AND (to_jsonb(NEW) - 'fiscal_ambito' - 'nro_factura' - 'cuf_autorizacion')
                        = (to_jsonb(OLD) - 'fiscal_ambito' - 'nro_factura' - 'cuf_autorizacion') THEN
                    INSERT INTO eventos_auditoria (entidad, entidad_id, evento, antes, despues, actor_id, motivo)
                    VALUES ('movimientos', OLD.id, 'confirmacion_fiscal', to_jsonb(OLD), to_jsonb(NEW),
                        NULLIF(current_setting('app.actor_id', true), '')::BIGINT,
                        NULLIF(current_setting('app.audit_reason', true), ''));
                    RETURN NEW;
                END IF;

                -- Preserva exactamente la anulación auditada que permitía v10.
                IF OLD.estado = 'completado' AND NEW.estado = 'anulado' THEN
                    NEW.descripcion := OLD.descripcion;
                END IF;
                IF (to_jsonb(NEW) - 'estado' - 'anulado_por' - 'fecha_anulacion' - 'motivo_anulacion')
                    IS DISTINCT FROM (to_jsonb(OLD) - 'estado' - 'anulado_por' - 'fecha_anulacion' - 'motivo_anulacion')
                    OR OLD.estado IS DISTINCT FROM 'completado' OR NEW.estado IS DISTINCT FROM 'anulado'
                    OR NEW.anulado_por IS NULL OR NULLIF(btrim(NEW.motivo_anulacion), '') IS NULL
                    OR NEW.fecha_anulacion IS NULL THEN
                    RAISE EXCEPTION 'Solo se permite la anulación auditada o confirmación fiscal de movimientos';
                END IF;
                INSERT INTO eventos_auditoria (entidad, entidad_id, evento, antes, despues, actor_id, motivo)
                VALUES ('movimientos', OLD.id, 'anulacion', to_jsonb(OLD), to_jsonb(NEW),
                    NEW.anulado_por, NEW.motivo_anulacion);
                RETURN NEW;
            END $audit$;
            CREATE TRIGGER movimientos_historia_v11 BEFORE UPDATE OR DELETE ON movimientos
                FOR EACH ROW EXECUTE FUNCTION auditar_movimiento_v11();
        `
    },
    {
        version: 12,
        sql: `
            -- La integración se habilita por negocio; las bases sin facturación no generan trabajo fiscal.
            ALTER TABLE configuracion_negocio
                ADD COLUMN iva_modo TEXT NOT NULL DEFAULT 'incluido'
                    CHECK (iva_modo IN ('incluido', 'separado')),
                ADD COLUMN proveedor_fiscal TEXT,
                ADD COLUMN proveedor_fiscal_habilitado BOOLEAN NOT NULL DEFAULT FALSE,
                ADD COLUMN modalidad_fiscal_autorizada BOOLEAN NOT NULL DEFAULT FALSE,
                ADD COLUMN actividad_economica_sin TEXT,
                ADD COLUMN sucursal_fiscal INTEGER NOT NULL DEFAULT 0,
                ADD COLUMN punto_venta_fiscal INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE movimientos ADD COLUMN iva_modo TEXT NOT NULL DEFAULT 'incluido'
                CHECK (iva_modo IN ('incluido', 'separado'));
            ALTER TABLE movimientos ADD COLUMN clave_venta UUID;
            CREATE UNIQUE INDEX movimientos_clave_venta_uq ON movimientos (clave_venta)
                WHERE clave_venta IS NOT NULL;
            ALTER TABLE productos
                ADD COLUMN codigo_producto_fiscal TEXT,
                ADD COLUMN codigo_sin INTEGER,
                ADD COLUMN unidad_medida_sin INTEGER;

            CREATE TABLE solicitudes_fiscales (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                movimiento_id BIGINT NOT NULL UNIQUE REFERENCES movimientos(id) ON DELETE RESTRICT,
                proveedor TEXT NOT NULL,
                idempotencia TEXT NOT NULL UNIQUE,
                estado TEXT NOT NULL DEFAULT 'pendiente'
                    CHECK (estado IN ('pendiente', 'incierta', 'rechazada', 'emitida', 'anulada',
                        'simulada', 'simulada_anulada')),
                proveedor_documento_id TEXT,
                estado_proveedor TEXT,
                cuf TEXT,
                numero_fiscal TEXT,
                fiscal_ambito TEXT,
                fecha_emision TIMESTAMPTZ,
                url_comprobante TEXT,
                monto_proveedor NUMERIC(14, 2),
                iva_proveedor NUMERIC(14, 2),
                iva_diferencia NUMERIC(14, 2),
                ultimo_error TEXT,
                ultimo_intento TIMESTAMPTZ,
                bloqueo_hasta TIMESTAMPTZ,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX solicitudes_fiscales_cuf_uq ON solicitudes_fiscales (btrim(cuf))
                WHERE cuf IS NOT NULL AND btrim(cuf) <> '';
            CREATE UNIQUE INDEX solicitudes_fiscales_numero_uq
                ON solicitudes_fiscales (btrim(fiscal_ambito), btrim(numero_fiscal))
                WHERE fiscal_ambito IS NOT NULL AND numero_fiscal IS NOT NULL;
            CREATE INDEX solicitudes_fiscales_estado_idx ON solicitudes_fiscales (estado, id)
                WHERE estado IN ('pendiente', 'incierta', 'rechazada');

            CREATE TABLE intentos_fiscales (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                solicitud_id BIGINT NOT NULL REFERENCES solicitudes_fiscales(id) ON DELETE RESTRICT,
                operacion TEXT NOT NULL,
                idempotencia TEXT NOT NULL,
                resultado TEXT NOT NULL CHECK (resultado IN ('iniciado', 'incierto', 'rechazado', 'confirmado')),
                codigo_http INTEGER,
                detalle TEXT,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                terminado_en TIMESTAMPTZ
            );
            CREATE INDEX intentos_fiscales_solicitud_idx ON intentos_fiscales (solicitud_id, id);

            CREATE TABLE ajustes_fiscales (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                solicitud_id BIGINT NOT NULL REFERENCES solicitudes_fiscales(id) ON DELETE RESTRICT,
                tipo TEXT NOT NULL CHECK (tipo IN ('anulacion', 'nota_credito', 'nota_debito')),
                idempotencia TEXT NOT NULL UNIQUE,
                estado TEXT NOT NULL DEFAULT 'pendiente'
                    CHECK (estado IN ('pendiente', 'incierta', 'rechazada', 'emitida', 'simulada')),
                cuf TEXT,
                numero_fiscal TEXT,
                proveedor_documento_id TEXT,
                motivo TEXT,
                monto NUMERIC(14, 2),
                respuesta JSONB,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX ajustes_fiscales_solicitud_idx ON ajustes_fiscales (solicitud_id, id);

            -- Los documentos anteriores se conservan. La identidad v11 señala los confirmados.
            INSERT INTO solicitudes_fiscales (movimiento_id, proveedor, idempotencia, estado,
                cuf, numero_fiscal, fiscal_ambito)
            SELECT id, 'historico', 'historico-' || id,
                CASE WHEN fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
                    AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
                    AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0')
                    THEN 'emitida' ELSE 'pendiente' END,
                CASE WHEN fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
                    AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
                    AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0')
                    THEN btrim(cuf_autorizacion) END,
                CASE WHEN fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
                    AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
                    AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0')
                    THEN btrim(nro_factura) END,
                CASE WHEN fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
                    AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
                    AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0')
                    THEN btrim(fiscal_ambito) END
            FROM movimientos WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura'
                AND EXISTS (SELECT 1 FROM configuracion_negocio WHERE id = 1 AND emite_factura = 1);
        `
    },
    {
        version: 13,
        sql: `
            ALTER TABLE movimientos
                ADD COLUMN IF NOT EXISTS origen_offline BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE movimientos
                ADD COLUMN IF NOT EXISTS sincronizado_en TIMESTAMPTZ;
            COMMENT ON COLUMN movimientos.origen_offline IS
                'TRUE si la venta fue registrada sin conexión y sincronizada después.';
        `
    },
    {
        version: 14,
        sql: `
            ALTER TABLE movimientos_insumos
                ADD COLUMN IF NOT EXISTS observacion TEXT DEFAULT '';
            ALTER TABLE movimientos_insumos
                DROP CONSTRAINT movimientos_insumos_tipo_ck,
                ADD CONSTRAINT movimientos_insumos_tipo_ck CHECK (tipo IN (
                    'inventario_inicial', 'compra', 'consumo_venta', 'merma',
                    'reingreso_anulacion', 'ajuste', 'reverso_compra', 'ajuste_offline'
                ));
        `
    },
    {
        version: 15,
        sql: `
            CREATE TABLE pines_supervisor (
                tenant_id UUID NOT NULL,
                usuario_id BIGINT NOT NULL,
                version_pin UUID NOT NULL,
                pin_hash TEXT,
                expira_en TIMESTAMPTZ NOT NULL,
                revocado_en TIMESTAMPTZ,
                PRIMARY KEY (tenant_id, usuario_id),
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id),
                CHECK ((pin_hash IS NULL) = (revocado_en IS NOT NULL))
            );

            -- Una baja y posterior reactivación tampoco debe rehabilitar el PIN.
            CREATE FUNCTION invalidar_pin_supervisor() RETURNS trigger LANGUAGE plpgsql AS $pin$
            BEGIN
                UPDATE pines_supervisor SET pin_hash = NULL, revocado_en = clock_timestamp()
                WHERE tenant_id = OLD.tenant_id AND usuario_id = OLD.id AND revocado_en IS NULL;
                RETURN NEW;
            END $pin$;
            CREATE TRIGGER usuarios_invalidar_pin AFTER UPDATE OF activo, rol, pin_o_password ON usuarios
                FOR EACH ROW WHEN (OLD.activo IS DISTINCT FROM NEW.activo OR OLD.rol IS DISTINCT FROM NEW.rol
                    OR OLD.pin_o_password IS DISTINCT FROM NEW.pin_o_password)
                EXECUTE FUNCTION invalidar_pin_supervisor();

            CREATE TABLE autorizaciones_descuento (
                id UUID PRIMARY KEY,
                tenant_id UUID NOT NULL,
                operador_id BIGINT NOT NULL,
                aprobador_id BIGINT NOT NULL,
                version_pin UUID NOT NULL,
                caja_id BIGINT NOT NULL REFERENCES cajas(id),
                reapertura INTEGER NOT NULL,
                dispositivo_id BIGINT NOT NULL REFERENCES dispositivos_pos(id),
                clave_venta UUID NOT NULL,
                huella_solicitud TEXT NOT NULL,
                huella_catalogo TEXT NOT NULL,
                bruto_centavos BIGINT NOT NULL,
                descuento_centavos BIGINT NOT NULL,
                motivo TEXT NOT NULL CHECK (btrim(motivo) <> ''),
                emitida_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                expira_en TIMESTAMPTZ NOT NULL,
                cancelada_en TIMESTAMPTZ,
                consumida_en TIMESTAMPTZ,
                movimiento_id BIGINT UNIQUE REFERENCES movimientos(id),
                FOREIGN KEY (tenant_id, operador_id) REFERENCES usuarios (tenant_id, id),
                FOREIGN KEY (tenant_id, aprobador_id) REFERENCES usuarios (tenant_id, id),
                CHECK (operador_id <> aprobador_id),
                CHECK (descuento_centavos > 0 AND descuento_centavos < bruto_centavos),
                CHECK ((consumida_en IS NULL) = (movimiento_id IS NULL)),
                CHECK (cancelada_en IS NULL OR consumida_en IS NULL)
            );
            CREATE UNIQUE INDEX autorizaciones_descuento_clave_uq
                ON autorizaciones_descuento (clave_venta) WHERE cancelada_en IS NULL;
            CREATE INDEX autorizaciones_operador_idx ON autorizaciones_descuento (tenant_id, operador_id);
            CREATE INDEX autorizaciones_aprobador_idx ON autorizaciones_descuento (tenant_id, aprobador_id);
            CREATE INDEX autorizaciones_caja_idx ON autorizaciones_descuento (caja_id);
            CREATE INDEX autorizaciones_dispositivo_idx ON autorizaciones_descuento (dispositivo_id);
        `
    },
    {
        version: 16,
        sql: `
            -- NULL identifica el histórico sin atribución de insumos por detalle.
            ALTER TABLE detalle_movimientos ADD COLUMN consumo_congelado JSONB;
            ALTER TABLE movimientos_pagos ADD COLUMN pago_origen_id BIGINT REFERENCES movimientos_pagos(id);
            CREATE INDEX pagos_origen_idx ON movimientos_pagos (pago_origen_id) WHERE pago_origen_id IS NOT NULL;

            ALTER TABLE movimientos
                DROP CONSTRAINT movimientos_categoria_ck,
                ADD CONSTRAINT movimientos_categoria_ck CHECK (categoria_contable IN (
                    'venta', 'aporte_cambio', 'gasto_operativo', 'compra_insumo', 'pago_proveedor',
                    'retiro_dueno', 'otro', 'devolucion'
                )),
                ADD CONSTRAINT devolucion_egreso_ck CHECK (categoria_contable <> 'devolucion' OR
                    (tipo = 'egreso' AND estado = 'completado' AND tipo_comprobante = 'recibo'
                     AND monto > 0 AND monto = monto_efectivo + monto_qr));
            ALTER TABLE movimientos_insumos
                DROP CONSTRAINT movimientos_insumos_tipo_ck,
                ADD CONSTRAINT movimientos_insumos_tipo_ck CHECK (tipo IN (
                    'inventario_inicial', 'compra', 'consumo_venta', 'merma', 'reingreso_anulacion',
                    'ajuste', 'reverso_compra', 'ajuste_offline', 'reingreso_devolucion'
                ));

            -- El egreso y sus pagos conservan titular, fecha, turno y medios originales.
            CREATE TABLE devoluciones (
                movimiento_id BIGINT PRIMARY KEY REFERENCES movimientos(id),
                venta_id BIGINT NOT NULL REFERENCES movimientos(id),
                clave UUID NOT NULL UNIQUE,
                huella TEXT NOT NULL,
                rol_autorizante TEXT NOT NULL CHECK (rol_autorizante IN ('admin', 'propietario')),
                motivo TEXT NOT NULL CHECK (length(btrim(motivo)) BETWEEN 3 AND 500),
                resultado JSONB NOT NULL,
                CHECK (venta_id <> movimiento_id)
            );
            CREATE INDEX devoluciones_venta_idx ON devoluciones (venta_id);
            CREATE TABLE devoluciones_detalle (
                movimiento_id BIGINT NOT NULL REFERENCES devoluciones(movimiento_id),
                detalle_id BIGINT NOT NULL REFERENCES detalle_movimientos(id),
                cantidad NUMERIC(16,4) NOT NULL CHECK (cantidad > 0),
                reponer BOOLEAN NOT NULL,
                neto NUMERIC(16,2) NOT NULL CHECK (neto >= 0),
                descuento NUMERIC(16,2) NOT NULL CHECK (descuento >= 0),
                costo NUMERIC(16,2) NOT NULL CHECK (costo >= 0),
                PRIMARY KEY (movimiento_id, detalle_id)
            );
            CREATE INDEX devoluciones_detalle_idx ON devoluciones_detalle (detalle_id);
            CREATE FUNCTION proteger_devolucion() RETURNS trigger LANGUAGE plpgsql AS $dev$
            BEGIN
                IF TG_TABLE_NAME = 'movimientos' THEN
                    IF OLD.categoria_contable <> 'devolucion' AND NOT EXISTS (
                        SELECT 1 FROM devoluciones WHERE venta_id = OLD.id
                    ) THEN RETURN NEW; END IF;
                END IF;
                RAISE EXCEPTION 'La devolución y su venta son inmutables';
            END $dev$;
            CREATE TRIGGER movimientos_con_devolucion BEFORE UPDATE ON movimientos
                FOR EACH ROW EXECUTE FUNCTION proteger_devolucion();
            CREATE TRIGGER devoluciones_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON devoluciones
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_devolucion();
            CREATE TRIGGER devoluciones_detalle_inmutable BEFORE UPDATE OR DELETE OR TRUNCATE ON devoluciones_detalle
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_devolucion();
        `
    },
    {
        version: 17,
        sql: `
            -- El negocio ya está aislado por base. La ocupación se deriva de la cuenta sin venta.
            CREATE TABLE mesas (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                zona TEXT NOT NULL CHECK (zona = btrim(zona) AND length(zona) BETWEEN 1 AND 60),
                numero INTEGER NOT NULL CHECK (numero > 0)
            );
            CREATE UNIQUE INDEX mesas_zona_numero_uq ON mesas (lower(zona), numero);

            CREATE TABLE cuentas_mesa (
                id UUID PRIMARY KEY,
                mesa_id UUID NOT NULL REFERENCES mesas(id),
                caja_id BIGINT NOT NULL REFERENCES cajas(id),
                apertura INTEGER NOT NULL CHECK (apertura >= 0),
                abierta_por BIGINT NOT NULL REFERENCES usuarios(id),
                abierta_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                huella_apertura TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
                ocupacion INTEGER NOT NULL CHECK (ocupacion > 0),
                lineas JSONB NOT NULL CHECK (jsonb_typeof(lineas) = 'array' AND jsonb_array_length(lineas) > 0),
                total_estimado NUMERIC NOT NULL CHECK (total_estimado > 0 AND total_estimado = round(total_estimado, 2)),
                venta_id BIGINT UNIQUE REFERENCES movimientos(id),
                huella_cobro TEXT,
                CHECK ((venta_id IS NULL) = (huella_cobro IS NULL))
            );
            CREATE UNIQUE INDEX cuentas_mesa_abierta_uq ON cuentas_mesa (mesa_id) WHERE venta_id IS NULL;
            CREATE INDEX cuentas_mesa_caja_idx ON cuentas_mesa (caja_id, venta_id);
            CREATE INDEX cuentas_mesa_operador_idx ON cuentas_mesa (abierta_por);
        `
    },
    {
        version: 18,
        sql: `
            CREATE TABLE divisiones_mesa (
                cuenta_id UUID PRIMARY KEY REFERENCES cuentas_mesa(id),
                version_base INTEGER NOT NULL CHECK (version_base > 0),
                plan JSONB NOT NULL CHECK (CASE WHEN jsonb_typeof(plan -> 'partes') = 'array'
                    THEN jsonb_array_length(plan -> 'partes') BETWEEN 2 AND 50 ELSE FALSE END)
            );
            CREATE TABLE cobros_division_mesa (
                cuenta_id UUID NOT NULL REFERENCES divisiones_mesa(cuenta_id),
                parte INTEGER NOT NULL CHECK (parte BETWEEN 1 AND 50),
                movimiento_id BIGINT NOT NULL UNIQUE REFERENCES movimientos(id),
                huella TEXT NOT NULL,
                resultado JSONB NOT NULL,
                PRIMARY KEY (cuenta_id, parte)
            );

            CREATE FUNCTION proteger_cuenta_dividida() RETURNS trigger LANGUAGE plpgsql AS $division$
            DECLARE
                base INTEGER;
                partes JSONB;
                cantidad INTEGER;
                conciliado BOOLEAN;
            BEGIN
                SELECT version_base, plan -> 'partes' INTO base, partes
                    FROM divisiones_mesa WHERE cuenta_id = OLD.id;
                IF NOT FOUND THEN RETURN NEW; END IF;

                SELECT count(*), bool_and((p.parte <= jsonb_array_length(partes)
                    AND m.estado = 'completado' AND m.caja_id = OLD.caja_id
                    AND m.tipo = 'ingreso' AND m.categoria_contable = 'venta' AND m.tipo_comprobante = 'recibo'
                    AND m.monto * 100 = (asignada ->> 'netoCentavos')::numeric
                    AND m.descuento_total * 100 = (asignada ->> 'descuentoCentavos')::numeric
                    AND m.subtotal_bruto * 100 = (asignada ->> 'brutoCentavos')::numeric
                    AND m.monto = (SELECT sum(monto) FROM movimientos_pagos WHERE movimiento_id = m.id)
                    AND (SELECT jsonb_agg(jsonb_build_array(d.producto_id, d.cantidad::text::numeric, d.subtotal * 100)
                                          ORDER BY d.id) FROM detalle_movimientos d WHERE d.movimiento_id = m.id)
                      = (SELECT jsonb_agg(jsonb_build_array(
                            OLD.lineas -> ((l ->> 'linea')::integer - 1) -> 'productoId',
                            l -> 'cantidad', l -> 'brutoCentavos') ORDER BY (l ->> 'linea')::integer)
                         FROM jsonb_array_elements(asignada -> 'lineas') l)) IS TRUE)
                    INTO cantidad, conciliado
                    FROM cobros_division_mesa p JOIN movimientos m ON m.id = p.movimiento_id
                    CROSS JOIN LATERAL (SELECT partes -> (p.parte - 1) AS asignada) cuota
                    WHERE p.cuenta_id = OLD.id;
                IF (to_jsonb(NEW) - 'version' - 'venta_id' - 'huella_cobro')
                       IS DISTINCT FROM (to_jsonb(OLD) - 'version' - 'venta_id' - 'huella_cobro')
                    OR OLD.venta_id IS NOT NULL OR conciliado IS DISTINCT FROM TRUE
                    OR NEW.version <> OLD.version + 1 OR NEW.version <> base + cantidad
                    OR (NEW.venta_id IS NULL) <> (cantidad < jsonb_array_length(partes))
                    OR (NEW.venta_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM cobros_division_mesa WHERE cuenta_id = OLD.id
                            AND movimiento_id = NEW.venta_id AND huella = NEW.huella_cobro
                    ))
                THEN
                    RAISE EXCEPTION 'La mesa tiene una división en cobro.' USING ERRCODE = 'P1801';
                END IF;
                RETURN NEW;
            END $division$;
            CREATE TRIGGER cuentas_mesa_proteger_division BEFORE UPDATE ON cuentas_mesa
                FOR EACH ROW EXECUTE FUNCTION proteger_cuenta_dividida();

            CREATE FUNCTION proteger_cobro_dividido() RETURNS trigger LANGUAGE plpgsql AS $division$
            DECLARE venta BIGINT;
            BEGIN
                IF TG_TABLE_NAME = 'devoluciones' THEN
                    venta := NEW.venta_id;
                ELSE
                    venta := NEW.id;
                END IF;
                IF EXISTS (
                    SELECT 1 FROM cobros_division_mesa p JOIN cuentas_mesa c ON c.id = p.cuenta_id
                    WHERE p.movimiento_id = venta AND c.venta_id IS NULL
                ) THEN
                    RAISE EXCEPTION 'Primero concilia las partes pendientes de la mesa.' USING ERRCODE = 'P1802';
                END IF;
                RETURN NEW;
            END $division$;
            CREATE TRIGGER movimientos_proteger_division BEFORE UPDATE OF estado ON movimientos
                FOR EACH ROW WHEN (NEW.estado = 'anulado') EXECUTE FUNCTION proteger_cobro_dividido();
            CREATE TRIGGER devoluciones_proteger_division BEFORE INSERT ON devoluciones
                FOR EACH ROW EXECUTE FUNCTION proteger_cobro_dividido();

            CREATE FUNCTION proteger_historial_division() RETURNS trigger LANGUAGE plpgsql AS $division$
            BEGIN
                RAISE EXCEPTION 'El historial de división es inmutable.';
            END $division$;
            CREATE TRIGGER divisiones_mesa_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON divisiones_mesa
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_historial_division();
            CREATE TRIGGER cobros_division_mesa_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON cobros_division_mesa
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_historial_division();
        `
    },
    {
        version: 19,
        sql: `
            -- La venta identifica el turno y conserva su propia anulación auditada.
            CREATE TABLE propinas (
                venta_id BIGINT PRIMARY KEY REFERENCES movimientos(id),
                receptor_id BIGINT NOT NULL REFERENCES usuarios(id),
                importe NUMERIC NOT NULL CHECK (importe > 0 AND importe < 'Infinity' AND importe = round(importe, 2)),
                medio TEXT NOT NULL CHECK (medio IN ('efectivo', 'qr')),
                huella TEXT NOT NULL
            );
            CREATE INDEX propinas_receptor_idx ON propinas (receptor_id);

            CREATE TABLE operaciones_propina (
                clave UUID PRIMARY KEY,
                venta_id BIGINT NOT NULL REFERENCES propinas(venta_id),
                version INTEGER NOT NULL CHECK (version > 0),
                tipo TEXT NOT NULL CHECK (tipo IN ('liquidar', 'compensar')),
                actor_id BIGINT NOT NULL REFERENCES usuarios(id),
                motivo TEXT,
                reparto JSONB NOT NULL CHECK (jsonb_typeof(reparto) = 'array' AND jsonb_array_length(reparto) > 0),
                fecha TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                -- Si se opera tras cerrar, el saldo solo se recalcula al reabrir.
                desde_apertura INTEGER NOT NULL CHECK (desde_apertura >= 0),
                UNIQUE (venta_id, version),
                CHECK ((tipo = 'liquidar' AND version % 2 = 1 AND motivo IS NULL)
                    OR (tipo = 'compensar' AND version % 2 = 0 AND motivo IS NOT NULL
                        AND length(btrim(motivo)) BETWEEN 3 AND 500))
            );
            CREATE INDEX operaciones_propina_actor_idx ON operaciones_propina (actor_id);
            CREATE FUNCTION proteger_historial_propina() RETURNS trigger LANGUAGE plpgsql AS $propina$
            BEGIN
                RAISE EXCEPTION 'El historial de propinas es inmutable.';
            END $propina$;
            CREATE TRIGGER propinas_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON propinas
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_historial_propina();
            CREATE TRIGGER operaciones_propina_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON operaciones_propina
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_historial_propina();
        `
    },
    {
        version: 20,
        sql: `
            -- Cada base operativa tiene su propia agenda. El pago se consulta en la venta.
            CREATE TABLE pedidos_retiro (
                referencia TEXT PRIMARY KEY DEFAULT upper(left(replace(gen_random_uuid()::text, '-', ''), 12)),
                inicio TIMESTAMPTZ NOT NULL,
                fin TIMESTAMPTZ NOT NULL,
                estado TEXT NOT NULL CHECK (estado IN ('reservado', 'listo', 'retirado', 'cancelado')),
                version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
                lineas JSONB NOT NULL CHECK (jsonb_typeof(lineas) = 'array' AND jsonb_array_length(lineas) > 0),
                total_estimado NUMERIC NOT NULL CHECK (total_estimado > 0 AND total_estimado < 'Infinity'
                    AND total_estimado = round(total_estimado, 2)),
                venta_id BIGINT UNIQUE REFERENCES movimientos(id),
                CHECK ((estado = 'retirado') = (venta_id IS NOT NULL)),
                CHECK (inicio < fin AND (inicio AT TIME ZONE 'America/La_Paz')::date
                    = (fin AT TIME ZONE 'America/La_Paz')::date)
            );
            CREATE INDEX pedidos_retiro_agenda_idx ON pedidos_retiro (inicio, referencia);

            CREATE TABLE operaciones_retiro (
                clave UUID PRIMARY KEY,
                referencia TEXT NOT NULL REFERENCES pedidos_retiro(referencia),
                version INTEGER NOT NULL CHECK (version > 0),
                actor_id BIGINT NOT NULL REFERENCES usuarios(id),
                tipo TEXT NOT NULL CHECK (tipo IN ('reservar', 'reprogramar', 'listo', 'cancelar', 'cobrar')),
                fecha TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                inicio TIMESTAMPTZ NOT NULL,
                fin TIMESTAMPTZ NOT NULL,
                motivo TEXT,
                huella TEXT NOT NULL,
                UNIQUE (referencia, version),
                CHECK ((tipo = 'cancelar' AND motivo IS NOT NULL AND length(btrim(motivo)) BETWEEN 3 AND 250)
                    OR (tipo <> 'cancelar' AND motivo IS NULL))
            );
            CREATE INDEX operaciones_retiro_actor_idx ON operaciones_retiro (actor_id);
        `
    },
    {
        version: 21,
        sql: `
            -- La referencia identifica el alta incluso si se pierde la respuesta.
            -- El número comercial pertenece solo a esta base operativa.
            CREATE TABLE ordenes_compra (
                referencia UUID PRIMARY KEY,
                numero BIGSERIAL UNIQUE NOT NULL,
                huella TEXT NOT NULL,
                proveedor_nombre TEXT NOT NULL CHECK (btrim(proveedor_nombre) <> ''),
                proveedor_nit TEXT,
                estado TEXT NOT NULL DEFAULT 'borrador'
                    CHECK (estado IN ('borrador', 'emitida', 'parcial', 'recibida', 'cancelada')),
                creada_por BIGINT NOT NULL REFERENCES usuarios(id),
                creada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                emitida_por BIGINT REFERENCES usuarios(id),
                emitida_en TIMESTAMPTZ,
                cancelada_por BIGINT REFERENCES usuarios(id),
                cancelada_en TIMESTAMPTZ,
                motivo_cancelacion TEXT,
                CHECK ((emitida_por IS NULL) = (emitida_en IS NULL)),
                CHECK (estado = 'cancelada' OR (estado = 'borrador') = (emitida_en IS NULL)),
                CHECK ((estado = 'cancelada') = (cancelada_por IS NOT NULL)),
                CHECK ((estado = 'cancelada') = (cancelada_en IS NOT NULL)),
                CHECK ((estado = 'cancelada') = (motivo_cancelacion IS NOT NULL))
            );
            CREATE INDEX ordenes_creador_idx ON ordenes_compra (creada_por);
            CREATE INDEX ordenes_emisor_idx ON ordenes_compra (emitida_por);
            CREATE INDEX ordenes_cancelador_idx ON ordenes_compra (cancelada_por);

            CREATE TABLE ordenes_compra_lineas (
                orden UUID NOT NULL REFERENCES ordenes_compra(referencia),
                linea INTEGER NOT NULL CHECK (linea > 0),
                insumo_id BIGINT NOT NULL REFERENCES insumos(id),
                insumo_nombre TEXT NOT NULL,
                unidad_base TEXT NOT NULL,
                presentacion_id BIGINT REFERENCES presentaciones_stock(id),
                unidad TEXT NOT NULL,
                factor_base NUMERIC(18,4) NOT NULL CHECK (factor_base > 0),
                pedido NUMERIC(18,4) NOT NULL CHECK (pedido > 0),
                precio_acordado NUMERIC(18,6) NOT NULL CHECK (precio_acordado >= 0),
                PRIMARY KEY (orden, linea),
                CHECK (CASE WHEN presentacion_id IS NULL THEN factor_base = 1 AND unidad = unidad_base
                            ELSE pedido = trunc(pedido) END)
            );
            CREATE INDEX ordenes_insumo_idx ON ordenes_compra_lineas (insumo_id);
            CREATE INDEX ordenes_presentacion_idx ON ordenes_compra_lineas (presentacion_id);

            -- La cantidad comercial puede diferir del peso real guardado en la compra.
            CREATE TABLE ordenes_compra_recepciones (
                clave UUID PRIMARY KEY,
                huella TEXT NOT NULL,
                orden UUID NOT NULL,
                linea INTEGER NOT NULL,
                cantidad NUMERIC(18,4) NOT NULL CHECK (cantidad > 0),
                compra_id BIGINT UNIQUE NOT NULL REFERENCES movimientos_insumos(id),
                FOREIGN KEY (orden, linea) REFERENCES ordenes_compra_lineas(orden, linea)
            );
            CREATE INDEX ordenes_recepciones_linea_idx ON ordenes_compra_recepciones (orden, linea);
        `
    },
    {
        version: 22,
        sql: `
            -- Una fila contiene tanto el vínculo como la copia privada ya procesada.
            CREATE TABLE adjuntos_compra (
                id UUID PRIMARY KEY,
                tenant_id UUID NOT NULL,
                compra_id BIGINT NOT NULL REFERENCES movimientos_insumos(id),
                creado_por BIGINT NOT NULL,
                creado_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                huella BYTEA NOT NULL CHECK (octet_length(huella) = 32),
                ancho INTEGER NOT NULL CHECK (ancho BETWEEN 1 AND 8192),
                alto INTEGER NOT NULL CHECK (alto BETWEEN 1 AND 8192),
                imagen BYTEA NOT NULL CHECK (octet_length(imagen) BETWEEN 1 AND 5242880),
                CHECK (ancho * alto <= 20000000),
                FOREIGN KEY (tenant_id, creado_por) REFERENCES usuarios (tenant_id, id),
                UNIQUE (compra_id, tenant_id, huella)
            );
            CREATE INDEX adjuntos_compra_autor_idx ON adjuntos_compra (tenant_id, creado_por);

            CREATE FUNCTION proteger_adjuntos_compra() RETURNS trigger LANGUAGE plpgsql AS $adjunto$
            BEGIN
                RAISE EXCEPTION 'Los adjuntos de compra son inmutables.';
            END $adjunto$;
            CREATE TRIGGER adjuntos_compra_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON adjuntos_compra
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_adjuntos_compra();
        `
    },
    {
        version: 23,
        sql: `
            CREATE TABLE conteos (
                id UUID PRIMARY KEY,
                tenant_id UUID NOT NULL,
                iniciado_por BIGINT NOT NULL,
                corte TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
                version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
                estado TEXT NOT NULL DEFAULT 'abierto' CHECK (estado IN ('abierto','confirmado','cancelado')),
                cerrado_por BIGINT,
                cerrado_en TIMESTAMPTZ,
                motivo TEXT,
                FOREIGN KEY (tenant_id, iniciado_por) REFERENCES usuarios (tenant_id, id),
                FOREIGN KEY (tenant_id, cerrado_por) REFERENCES usuarios (tenant_id, id),
                CHECK ((estado = 'abierto') = (cerrado_por IS NULL)),
                CHECK ((estado = 'abierto') = (cerrado_en IS NULL)),
                CHECK ((estado = 'abierto') = (motivo IS NULL))
            );
            CREATE UNIQUE INDEX conteos_abierto_idx ON conteos (tenant_id) WHERE estado = 'abierto';
            CREATE INDEX conteos_inicio_idx ON conteos (tenant_id, iniciado_por);
            CREATE INDEX conteos_cierre_idx ON conteos (tenant_id, cerrado_por);

            -- Fotos del corte. El saldo operativo sigue en insumos.
            CREATE TABLE conteos_lineas (
                sesion UUID NOT NULL REFERENCES conteos(id),
                insumo_id BIGINT NOT NULL REFERENCES insumos(id),
                corte TIMESTAMPTZ NOT NULL,
                nombre TEXT NOT NULL,
                unidad TEXT NOT NULL,
                saldo_corte NUMERIC NOT NULL,
                movimientos_corte BIGINT NOT NULL,
                presentaciones JSONB NOT NULL,
                captura JSONB,
                recuento_pendiente BOOLEAN NOT NULL DEFAULT FALSE,
                ajuste_id BIGINT UNIQUE REFERENCES movimientos_insumos(id),
                PRIMARY KEY (sesion, insumo_id),
                CHECK (saldo_corte = trunc(saldo_corte, 4)),
                CHECK (NOT recuento_pendiente OR captura IS NULL),
                CHECK (ajuste_id IS NULL OR captura IS NOT NULL)
            );
            CREATE INDEX conteos_insumo_idx ON conteos_lineas (insumo_id);

            -- Cada versión acepta una sola orden, también tras perder la respuesta.
            CREATE TABLE conteos_operaciones (
                sesion UUID NOT NULL REFERENCES conteos(id),
                version INTEGER NOT NULL,
                actor BIGINT NOT NULL REFERENCES usuarios(id),
                fecha TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                solicitud JSONB NOT NULL,
                PRIMARY KEY (sesion, version)
            );
            CREATE INDEX conteos_actor_idx ON conteos_operaciones (actor);
        `
    },
    {
        version: 24,
        sql: `
            -- Una fórmula vigente por insumo. Cada elaboración conserva su propia copia valorada.
            CREATE TABLE formulas_intermedios (
                salida_id BIGINT PRIMARY KEY REFERENCES insumos(id),
                tenant_id UUID NOT NULL,
                usuario_id BIGINT NOT NULL,
                version INTEGER NOT NULL CHECK (version > 0),
                unidad_salida TEXT NOT NULL CHECK (btrim(unidad_salida) <> ''),
                rendimiento_esperado NUMERIC(18,4) NOT NULL CHECK (rendimiento_esperado > 0),
                componentes JSONB NOT NULL CHECK (jsonb_typeof(componentes) = 'array' AND jsonb_array_length(componentes) > 0),
                actualizada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios(tenant_id, id)
            );
            CREATE INDEX formulas_intermedios_usuario_idx ON formulas_intermedios (tenant_id, usuario_id);

            ALTER TABLE movimientos_insumos
                DROP CONSTRAINT movimientos_insumos_tipo_ck,
                ADD CONSTRAINT movimientos_insumos_tipo_ck CHECK (tipo IN (
                    'inventario_inicial', 'compra', 'consumo_venta', 'merma', 'reingreso_anulacion',
                    'ajuste', 'reverso_compra', 'ajuste_offline', 'reingreso_devolucion',
                    'produccion', 'consumo_produccion'
                )),
                ADD CONSTRAINT movimientos_insumos_produccion_ck CHECK (
                    (tipo <> 'produccion' OR (cantidad > 0 AND movimiento_origen_id IS NULL))
                    AND (tipo <> 'consumo_produccion' OR (cantidad < 0 AND movimiento_origen_id IS NOT NULL))
                );
            CREATE UNIQUE INDEX consumo_produccion_idx ON movimientos_insumos (movimiento_origen_id, insumo_id)
                WHERE tipo = 'consumo_produccion';

            -- La entrada identifica el lote y es el origen de cada salida de componentes.
            CREATE TABLE elaboraciones (
                clave UUID PRIMARY KEY,
                tenant_id UUID NOT NULL,
                usuario_id BIGINT NOT NULL,
                fecha TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                entrada_id BIGINT UNIQUE NOT NULL REFERENCES movimientos_insumos(id),
                salida_id BIGINT NOT NULL REFERENCES insumos(id),
                detalle JSONB NOT NULL CHECK (jsonb_typeof(detalle) = 'object'),
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios(tenant_id, id)
            );
            CREATE INDEX elaboraciones_usuario_idx ON elaboraciones (tenant_id, usuario_id);
            CREATE INDEX elaboraciones_salida_idx ON elaboraciones (salida_id, fecha);
            CREATE TRIGGER elaboraciones_inmutables BEFORE UPDATE OR DELETE ON elaboraciones
                FOR EACH ROW EXECUTE FUNCTION proteger_eventos_auditoria();
        `
    },
    {
        version: 25,
        sql: `
            CREATE TABLE metas_venta (
                tenant_id UUID NOT NULL,
                tipo TEXT NOT NULL CHECK (tipo IN ('diaria', 'mensual')),
                desde DATE NOT NULL CHECK (tipo <> 'mensual' OR EXTRACT(DAY FROM desde) = 1),
                version INTEGER NOT NULL CHECK (version > 0),
                objetivo_centavos BIGINT NOT NULL CHECK (objetivo_centavos BETWEEN 1 AND 9007199254740991),
                usuario_id BIGINT NOT NULL,
                registrada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                clave UUID NOT NULL,
                PRIMARY KEY (tenant_id, tipo, desde, version),
                UNIQUE (tenant_id, clave),
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id),
                CHECK (registrada_en < ((desde + CASE WHEN tipo = 'diaria' THEN INTERVAL '1 day'
                    ELSE INTERVAL '1 month' END) AT TIME ZONE 'America/La_Paz'))
            );
            CREATE INDEX metas_venta_usuario_idx ON metas_venta (tenant_id, usuario_id);
            CREATE TRIGGER metas_venta_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON metas_venta
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
        `
    },
    {
        version: 26,
        sql: `
            CREATE TABLE avisos (
                tenant_id UUID NOT NULL,
                id BIGINT GENERATED ALWAYS AS IDENTITY,
                origen TEXT NOT NULL,
                incidencia TEXT NOT NULL CHECK (incidencia ~ '^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,119}$'),
                prioridad TEXT NOT NULL CHECK (prioridad IN ('baja', 'media', 'alta')),
                insumo_id BIGINT REFERENCES insumos(id),
                movimiento_id BIGINT REFERENCES movimientos(id),
                abierto_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                resuelto_en TIMESTAMPTZ CHECK (resuelto_en >= abierto_en),
                PRIMARY KEY (tenant_id, id),
                UNIQUE (tenant_id, origen, incidencia),
                CHECK (
                    (origen IN ('stock', 'vencimiento') AND insumo_id IS NOT NULL AND movimiento_id IS NULL)
                    OR (origen IN ('anulacion', 'descuento') AND movimiento_id IS NOT NULL AND insumo_id IS NULL)
                )
            );
            CREATE INDEX avisos_activos_idx ON avisos (tenant_id, id) WHERE resuelto_en IS NULL;
            CREATE INDEX avisos_insumo_idx ON avisos (insumo_id) WHERE insumo_id IS NOT NULL;
            CREATE INDEX avisos_movimiento_idx ON avisos (movimiento_id) WHERE movimiento_id IS NOT NULL;

            CREATE TABLE avisos_lecturas (
                tenant_id UUID NOT NULL,
                usuario_id BIGINT NOT NULL,
                aviso_id BIGINT NOT NULL,
                leido_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                PRIMARY KEY (tenant_id, usuario_id, aviso_id),
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id),
                FOREIGN KEY (tenant_id, aviso_id) REFERENCES avisos (tenant_id, id)
            );
            CREATE INDEX avisos_lecturas_aviso_idx ON avisos_lecturas (tenant_id, aviso_id);
        `
    },
    {
        version: 27,
        sql: `
            CREATE TABLE programacion_diario (
                tenant_id UUID PRIMARY KEY,
                activo BOOLEAN NOT NULL DEFAULT false,
                hora TEXT NOT NULL CHECK (hora ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
                usuario_id BIGINT NOT NULL,
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id)
            );
            CREATE TABLE reportes_diarios (
                tenant_id UUID NOT NULL REFERENCES programacion_diario(tenant_id),
                fecha DATE NOT NULL,
                version INTEGER NOT NULL CHECK (version > 0),
                resumen JSONB NOT NULL,
                generado_en TIMESTAMPTZ NOT NULL,
                PRIMARY KEY (tenant_id, fecha, version)
            );
            CREATE TRIGGER reportes_diarios_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON reportes_diarios
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();

            -- El borrado de un destinatario no debe borrar el historial ni impedir la baja.
            CREATE TABLE envios_diarios (
                tenant_id UUID NOT NULL,
                fecha DATE NOT NULL,
                version INTEGER NOT NULL,
                destinatario_id BIGINT NOT NULL,
                email TEXT,
                estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN
                    ('pendiente','reservado','enviando','enviado','fallido','incierto','cancelado')),
                intentos INTEGER NOT NULL DEFAULT 0 CHECK (intentos >= 0),
                disponible_en TIMESTAMPTZ NOT NULL,
                reserva_token UUID,
                enviado_en TIMESTAMPTZ,
                PRIMARY KEY (tenant_id, fecha, version, destinatario_id),
                FOREIGN KEY (tenant_id, fecha, version) REFERENCES reportes_diarios(tenant_id, fecha, version),
                CHECK ((estado IN ('reservado','enviando')) = (reserva_token IS NOT NULL)),
                CHECK ((estado = 'enviado') = (enviado_en IS NOT NULL)),
                CHECK ((estado IN ('enviado','cancelado','incierto')) = (email IS NULL))
            );
            CREATE INDEX envios_diarios_disponibles_idx ON envios_diarios (tenant_id, disponible_en)
                WHERE estado IN ('pendiente','fallido','reservado','enviando');
        `
    },
    {
        version: 28,
        sql: `
            -- Comprobantes de concesiones, nunca un contador ni una reserva.
            ALTER TABLE dispositivos_pos ADD UNIQUE (tenant_id, id);
            CREATE TABLE cupos_operaciones (
                tenant_id UUID NOT NULL,
                operacion_id UUID NOT NULL,
                tipo TEXT NOT NULL CHECK (tipo IN ('alta','reactivacion','emparejamiento')),
                actor_id BIGINT,
                usuario_id BIGINT,
                dispositivo_id BIGINT,
                revision_plan INTEGER NOT NULL CHECK (revision_plan >= 0),
                codigo_plan TEXT,
                version_plan INTEGER,
                limite INTEGER,
                confirmada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                PRIMARY KEY (tenant_id, operacion_id),
                FOREIGN KEY (tenant_id, actor_id) REFERENCES usuarios (tenant_id, id),
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id),
                FOREIGN KEY (tenant_id, dispositivo_id) REFERENCES dispositivos_pos (tenant_id, id),
                CHECK ((tipo = 'emparejamiento') = (dispositivo_id IS NOT NULL)),
                CHECK ((tipo = 'emparejamiento') = (usuario_id IS NULL)),
                CHECK (tipo = 'alta' OR actor_id IS NOT NULL),
                CHECK (CASE WHEN revision_plan = 0 THEN
                    codigo_plan IS NULL AND version_plan IS NULL AND limite IS NULL
                    ELSE codigo_plan IS NOT NULL AND version_plan IS NOT NULL AND version_plan > 0
                         AND limite IS NOT NULL AND limite > 0 END)
            );
            CREATE INDEX cupos_actor ON cupos_operaciones (tenant_id, actor_id);
            CREATE INDEX cupos_usuario ON cupos_operaciones (tenant_id, usuario_id);
            CREATE UNIQUE INDEX cupos_dispositivo ON cupos_operaciones (tenant_id, dispositivo_id)
                WHERE dispositivo_id IS NOT NULL;
            CREATE TRIGGER cupos_operaciones_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON cupos_operaciones
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();

            -- El vínculo para recuperar un canje caduca con el desafío original.
            ALTER TABLE dispositivos_pos_desafios ADD COLUMN operacion_cupo UUID,
                ADD FOREIGN KEY (tenant_id, operacion_cupo) REFERENCES cupos_operaciones (tenant_id, operacion_id),
                ADD CHECK (operacion_cupo IS NULL OR usado_en IS NOT NULL);
            CREATE UNIQUE INDEX desafios_operacion_cupo ON dispositivos_pos_desafios (tenant_id, operacion_cupo)
                WHERE operacion_cupo IS NOT NULL;
        `
    },
    {
        version: 29,
        sql: `
            CREATE TABLE costos_servicios (
                id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                tenant_id UUID NOT NULL,
                nombre TEXT NOT NULL CHECK (nombre = btrim(nombre) AND length(nombre) BETWEEN 1 AND 80),
                mes DATE NOT NULL CHECK (extract(day FROM mes) = 1),
                tipo TEXT NOT NULL CHECK (tipo IN ('fijo', 'variable', 'pausado')),
                centavos BIGINT CHECK (centavos BETWEEN 0 AND 9007199254740991),
                en_caja BOOLEAN NOT NULL DEFAULT FALSE,
                usuario_id BIGINT NOT NULL,
                registrado_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id),
                CHECK (tipo <> 'fijo' OR (centavos IS NOT NULL AND centavos > 0)),
                CHECK (tipo <> 'pausado' OR centavos IS NULL),
                CHECK (NOT en_caja OR centavos IS NOT NULL)
            );
            CREATE INDEX costos_servicios_vigencia ON costos_servicios (tenant_id, lower(nombre), mes DESC, id DESC);
            CREATE INDEX costos_servicios_usuario ON costos_servicios (tenant_id, usuario_id);
            CREATE TRIGGER costos_servicios_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON costos_servicios
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
        `
    },
    {
        version: 30,
        sql: `
            ALTER TABLE productos ADD COLUMN codigo_barras TEXT COLLATE "C"
                CONSTRAINT productos_codigo_barras_ck CHECK (codigo_barras ~ '^[!-~]{1,128}$');
            -- La baja lógica también reserva el código en esta base.
            CREATE UNIQUE INDEX productos_codigo_barras_uq ON productos (codigo_barras)
                WHERE codigo_barras IS NOT NULL;
        `
    }
];

function ejecutarMigracionesEnPool(pool, inicializar) {
    return ejecutarSecuencia(pool, migraciones, inicializar);
}

// Extensión de laboratorio. El historial operativo sigue siendo el de 17.02.
async function instalarInvitacionesEnPool(pool) {
    if (process.env.NODE_ENV === 'production' || !process.env.POSTGRES_TEST_URL) {
        throw new Error('La extensión requiere una base aislada de pruebas.');
    }
    return enTransaccionPostgres(pool, async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':migraciones-tenant', 0))");
        const { rows: [destino] } = await client.query(`
            SELECT current_database() AS nombre, to_regclass('control_tenants') IS NULL AS operativa,
                to_regclass('invitaciones_primer_propietario') IS NOT NULL AS instalada
        `);
        if (!/^pos_f3_[a-f0-9]{20}_\d+$/.test(destino.nombre) || !destino.operativa) {
            throw new Error('Destino de invitaciones no admitido.');
        }
        const { rows } = await client.query('SELECT version FROM schema_migrations ORDER BY version');
        if (rows.length < 28 || rows.some(({ version }, indice) => version !== migraciones[indice]?.version)) {
            throw new Error('El historial del negocio es incompatible con las invitaciones.');
        }
        if (destino.instalada) return;
        await client.query(`
            CREATE TABLE invitaciones_primer_propietario (
                tenant_id UUID PRIMARY KEY,
                operacion_id UUID NOT NULL UNIQUE,
                invitacion_id UUID NOT NULL UNIQUE,
                origen TEXT NOT NULL,
                destinatario TEXT,
                verificador BYTEA CHECK (octet_length(verificador) = 32),
                vence_en TIMESTAMPTZ NOT NULL,
                usuario_id BIGINT,
                canjeada_en TIMESTAMPTZ,
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id),
                CHECK ((usuario_id IS NULL) = (canjeada_en IS NULL)),
                CHECK ((usuario_id IS NULL) = (destinatario IS NOT NULL)),
                CHECK (usuario_id IS NULL OR verificador IS NULL)
            )
        `);
    });
}

// Extensión incremental 18.05. El CLI y el aprovisionamiento ordinario siguen en v28.
// La declaración de local único cubre todo el periodo, incluidas las compras sin turno.
async function instalarSucursalesEnPool(pool, acta, { operacion = false } = {}) {
    if (process.env.NODE_ENV !== 'test' || !process.env.POSTGRES_TEST_URL ||
        !process.env.CONTROL_DATABASE_URL || !acta?.tenantId) {
        throw new Error('Se requiere un entorno aislado de pruebas.');
    }
    const { tenantId, evidencia, responsable, usuarios, terminales } = acta;
    return enTransaccionPostgres(pool, async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':migraciones-tenant', 0))");
        const { rows: [destino] } = await client.query(`
            SELECT current_database() AS base, to_regclass('control_tenants') IS NULL AS operativa,
                   to_regclass('sucursal_corte') IS NOT NULL AS instalada
        `);
        if (!/^pos_f3_[a-f0-9]{20}_\d+$/.test(destino.base) || !destino.operativa) {
            throw new Error('Destino de sucursales no admitido.');
        }
        const registro = await obtenerTenantPorId(tenantId);
        const { rows } = await client.query('SELECT version FROM schema_migrations ORDER BY version');
        if (registro?.database_name !== destino.base || registro.schema_version !== migraciones.length || rows.length !== migraciones.length ||
            rows.some(({ version }, i) => version !== i + 1)) throw new Error('Historial o negocio incompatible.');
        if (destino.instalada) {
            const corte = await client.query(`
                SELECT 1 FROM sucursal_corte WHERE tenant_id = $1 AND version = 1 AND evidencia = $2
                    AND responsable = $3 AND declaracion = $4::jsonb
            `, [tenantId, evidencia, responsable, acta]);
            if (!corte.rowCount) throw new Error('El corte registrado es diferente.');
            return operacion ? instalarOperacion(client, tenantId) : 1;
        }

        await client.query(`LOCK TABLE usuarios, dispositivos_pos, cajas_fisicas, cajas, movimientos,
            movimientos_pagos, detalle_movimientos, movimientos_insumos, insumos, productos, mesas,
            pedidos_retiro, ordenes_compra, conteos, elaboraciones, avisos IN SHARE ROW EXCLUSIVE MODE`);
        if (acta.localUnico !== true || acta.colasVerificadas !== true ||
            typeof evidencia !== 'string' || !evidencia.trim() || typeof responsable !== 'string' ||
            !responsable.trim() || !Array.isArray(usuarios) || !Array.isArray(terminales) ||
            [...usuarios, ...terminales].some(id => !['string', 'number'].includes(typeof id) ||
                !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id))) ||
            Object.keys(acta).some(k => !['tenantId','localUnico','colasVerificadas','evidencia','responsable','usuarios','terminales'].includes(k))) {
            throw new Error('Corte pendiente de revisión de origen, accesos y colas.');
        }
        const { rows: excepciones } = await client.query(`
            SELECT 'negocio' AS origen, id::text AS referencia FROM usuarios WHERE tenant_id <> $1
            UNION ALL SELECT 'usuario', x.id::text FROM unnest($2::bigint[]) x(id) WHERE NOT EXISTS
                (SELECT FROM usuarios u WHERE u.id = x.id AND u.tenant_id = $1 AND activo = 1 AND rol <> 'developer')
            UNION ALL SELECT 'propietario', NULL WHERE EXISTS (SELECT FROM usuarios)
                AND NOT EXISTS (SELECT FROM usuarios WHERE rol = 'propietario' AND activo = 1 AND id = ANY($2))
            UNION ALL SELECT 'terminal', d.id::text FROM dispositivos_pos d
                WHERE d.tenant_id <> $1 OR (d.estado = 'activo') IS DISTINCT FROM (d.id = ANY($3::bigint[]))
            UNION ALL SELECT 'terminal', t.id::text FROM unnest($3::bigint[]) t(id)
                WHERE NOT EXISTS (SELECT FROM dispositivos_pos d WHERE d.id = t.id AND estado = 'activo')
            UNION ALL SELECT 'estación', NULL WHERE EXISTS (SELECT FROM cajas_fisicas)
                AND NOT EXISTS (SELECT FROM cajas_fisicas WHERE activa = 1)
            UNION ALL SELECT 'turno', c.id::text FROM cajas c
                LEFT JOIN cajas_fisicas f ON f.id = c.caja_fisica_id JOIN usuarios u ON u.id = c.usuario_id
                WHERE f.id IS NULL OR c.fecha_apertura IS NULL OR (c.estado = 'abierta' AND
                    (f.activa <> 1 OR NOT (u.id = ANY($2)) OR (u.rol = 'user' AND cardinality($3) = 0)))
            UNION ALL SELECT 'pagos', m.id::text FROM movimientos m WHERE m.monto <> round(m.monto, 2)
                OR m.monto IS DISTINCT FROM (SELECT sum(p.monto) FROM movimientos_pagos p WHERE p.movimiento_id = m.id)
            UNION ALL SELECT 'detalle', m.id::text FROM movimientos m JOIN detalle_movimientos d ON d.movimiento_id = m.id
                WHERE m.categoria_contable = 'venta' GROUP BY m.id HAVING sum(d.subtotal) - m.descuento_total <> m.monto
            UNION ALL SELECT 'saldo', i.id::text FROM insumos i WHERE i.stock_actual IS DISTINCT FROM
                COALESCE((SELECT k.stock_resultante FROM movimientos_insumos k
                    WHERE k.insumo_id = i.id AND k.tipo <> 'ajuste_offline' ORDER BY k.id DESC LIMIT 1), 0)
                OR i.stock_actual::numeric IS DISTINCT FROM COALESCE((SELECT sum(CASE
                    WHEN k.tipo IN ('consumo_venta','merma') THEN -abs(k.cantidad::numeric)
                    ELSE k.cantidad::numeric END) FROM movimientos_insumos k
                    WHERE k.insumo_id = i.id AND k.tipo <> 'ajuste_offline'), 0)
            UNION ALL SELECT 'conteo', id::text FROM conteos WHERE tenant_id <> $1
            UNION ALL SELECT 'elaboración', clave::text FROM elaboraciones WHERE tenant_id <> $1
            UNION ALL SELECT 'aviso', id::text FROM avisos WHERE tenant_id <> $1
        `, [tenantId, usuarios, terminales]);
        if (excepciones.length) {
            throw Object.assign(new Error('Corte pendiente de conciliación.'), { excepciones });
        }
        await client.query(`
            CREATE TABLE sucursal_corte (
                tenant_id UUID PRIMARY KEY, version INTEGER NOT NULL CHECK (version = 1),
                evidencia TEXT NOT NULL, responsable TEXT NOT NULL, declaracion JSONB NOT NULL,
                aplicado_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
            );
            CREATE UNIQUE INDEX sucursal_corte_unico ON sucursal_corte ((true));
            CREATE TABLE sucursales (
                tenant_id UUID NOT NULL REFERENCES sucursal_corte,
                id BIGINT GENERATED ALWAYS AS IDENTITY, codigo TEXT NOT NULL, nombre TEXT NOT NULL,
                principal BOOLEAN NOT NULL DEFAULT false, activa BOOLEAN NOT NULL DEFAULT true,
                creada_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), baja_en TIMESTAMPTZ,
                PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, codigo),
                CHECK (activa = (baja_en IS NULL)), CHECK (NOT principal OR activa)
            );
            CREATE UNIQUE INDEX sucursal_principal ON sucursales (tenant_id) WHERE principal;
            CREATE TABLE sucursal_accesos (
                tenant_id UUID NOT NULL, sede_id BIGINT NOT NULL, usuario_id BIGINT NOT NULL,
                vigencia UUID NOT NULL DEFAULT gen_random_uuid(), activo BOOLEAN NOT NULL DEFAULT true,
                consolidar BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (tenant_id, usuario_id, sede_id),
                FOREIGN KEY (tenant_id, sede_id) REFERENCES sucursales,
                FOREIGN KEY (tenant_id, usuario_id) REFERENCES usuarios (tenant_id, id)
            );
            CREATE INDEX accesos_sede ON sucursal_accesos (tenant_id, sede_id);
            CREATE TABLE sucursal_estaciones (
                tenant_id UUID NOT NULL, sede_id BIGINT NOT NULL,
                estacion_id BIGINT PRIMARY KEY REFERENCES cajas_fisicas,
                UNIQUE (tenant_id, sede_id, estacion_id),
                FOREIGN KEY (tenant_id, sede_id) REFERENCES sucursales
            );
            CREATE TABLE sucursal_terminales (
                tenant_id UUID NOT NULL, sede_id BIGINT NOT NULL, dispositivo_id BIGINT NOT NULL,
                PRIMARY KEY (tenant_id, dispositivo_id),
                FOREIGN KEY (tenant_id, dispositivo_id) REFERENCES dispositivos_pos (tenant_id, id),
                FOREIGN KEY (tenant_id, sede_id) REFERENCES sucursales
            );
            CREATE INDEX terminales_sede ON sucursal_terminales (tenant_id, sede_id);
            CREATE TABLE sucursal_turnos (
                turno_id BIGINT PRIMARY KEY REFERENCES cajas, tenant_id UUID NOT NULL,
                sede_id BIGINT NOT NULL, estacion_id BIGINT NOT NULL,
                FOREIGN KEY (tenant_id, sede_id, estacion_id) REFERENCES sucursal_estaciones (tenant_id, sede_id, estacion_id)
            );
            CREATE INDEX turnos_sede ON sucursal_turnos (tenant_id, sede_id, estacion_id);
            CREATE TABLE sucursal_origenes (
                tenant_id UUID NOT NULL, sede_id BIGINT NOT NULL, entidad TEXT NOT NULL, clave TEXT NOT NULL,
                PRIMARY KEY (entidad, clave), FOREIGN KEY (tenant_id, sede_id) REFERENCES sucursales
            );
            CREATE INDEX origenes_sede ON sucursal_origenes (tenant_id, sede_id, entidad);
        `);
        await client.query(`INSERT INTO sucursal_corte (tenant_id, version, evidencia, responsable, declaracion)
            VALUES ($1,1,$2,$3,$4)`, [tenantId, evidencia, responsable, acta]);
        await client.query(`INSERT INTO sucursales (tenant_id, codigo, nombre, principal)
            VALUES ($1, 'PRINCIPAL', 'Principal', true)`, [tenantId]);
        await client.query(`INSERT INTO sucursal_accesos (tenant_id, sede_id, usuario_id)
            SELECT $1, 1, unnest($2::bigint[])`, [tenantId, usuarios]);
        await client.query(`
            INSERT INTO cajas_fisicas (nombre) SELECT 'Principal' WHERE NOT EXISTS (SELECT FROM cajas_fisicas);
            INSERT INTO sucursal_estaciones SELECT tenant_id, 1, id FROM sucursal_corte CROSS JOIN cajas_fisicas;
            INSERT INTO sucursal_terminales SELECT tenant_id, 1, id FROM dispositivos_pos;
            INSERT INTO sucursal_turnos SELECT id, tenant_id, 1, caja_fisica_id FROM sucursal_corte CROSS JOIN cajas;

            CREATE FUNCTION fijar_sede_turno() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                INSERT INTO sucursal_turnos
                    SELECT NEW.id, e.tenant_id, e.sede_id, e.estacion_id FROM sucursal_estaciones e
                    JOIN sucursales s ON s.tenant_id = e.tenant_id AND s.id = e.sede_id AND s.activa
                    JOIN sucursal_accesos a ON a.tenant_id = e.tenant_id AND a.sede_id = e.sede_id
                    WHERE e.estacion_id = NEW.caja_fisica_id AND a.usuario_id = NEW.usuario_id AND a.activo;
                IF NOT FOUND THEN RAISE EXCEPTION 'Turno sin sede autorizada'; END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER sede_turno AFTER INSERT ON cajas FOR EACH ROW EXECUTE FUNCTION fijar_sede_turno();

            CREATE FUNCTION invalidar_accesos() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                UPDATE sucursal_accesos SET activo = false, vigencia = gen_random_uuid(), consolidar = false
                    WHERE tenant_id = OLD.tenant_id AND usuario_id = OLD.id;
                RETURN NEW;
            END $$;
            CREATE TRIGGER baja_accesos AFTER UPDATE OF activo, rol ON usuarios FOR EACH ROW
                WHEN (NEW.activo = 0 OR NEW.rol <> OLD.rol) EXECUTE FUNCTION invalidar_accesos();

            CREATE FUNCTION fijar_origen_unico() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF EXISTS (SELECT FROM sucursales WHERE NOT principal) THEN
                    RAISE EXCEPTION 'Operación pendiente de aislamiento por sede';
                END IF;
                INSERT INTO sucursal_origenes SELECT tenant_id, id, TG_TABLE_NAME, to_jsonb(NEW)->>TG_ARGV[0]
                    FROM sucursales WHERE principal;
                RETURN NEW;
            END $$;
        `);
        // Los hechos dependientes heredan la atribución de su raíz. Nunca copiar el saldo ni el CPP.
        for (const [tabla, clave] of Object.entries({
            insumos: 'id', movimientos_insumos: 'id', mesas: 'id', pedidos_retiro: 'referencia',
            ordenes_compra: 'referencia', conteos: 'id', elaboraciones: 'clave', avisos: 'id'
        })) {
            await client.query(`INSERT INTO sucursal_origenes
                SELECT $1, 1, $2, ${clave}::text FROM ${tabla}`, [tenantId, tabla]);
            await client.query(`CREATE TRIGGER sede_origen AFTER INSERT ON ${tabla}
                FOR EACH ROW EXECUTE FUNCTION fijar_origen_unico('${clave}')`);
        }
        for (const tabla of ['sucursal_corte', 'sucursal_estaciones', 'sucursal_terminales', 'sucursal_turnos', 'sucursal_origenes']) {
            await client.query(`CREATE TRIGGER origen_inmutable BEFORE UPDATE OR DELETE OR TRUNCATE
                ON ${tabla} FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria()`);
        }
        return operacion ? instalarOperacion(client, tenantId) : 1;
    });
}

// 18.06 es un segundo paso optativo del mismo ensayo. Conserva el acta v1.
// Solo el instalador anterior comprueba el destino, el registro y todas las versiones.
async function instalarOperacion(client, tenantId) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('cupos:' || $1, 0))", [tenantId]);
    if ((await client.query("SELECT to_regclass('sucursal_operacion') IS NOT NULL AS lista")).rows[0].lista) {
        const { rowCount } = await client.query(`SELECT FROM sucursal_operacion
            WHERE tenant_id = $1 AND version = 2 AND to_regclass('operacion.saldos') IS NOT NULL`, [tenantId]);
        if (!rowCount) throw new Error('Extensión de operación incompatible.');
        return 2;
    }
    await client.query(`LOCK TABLE sucursales, insumos, productos, movimientos, movimientos_insumos,
        cajas, mesas, conteos, correos_cierre, envios_diarios, solicitudes_fiscales IN SHARE ROW EXCLUSIVE MODE`);
    const pendientes = await client.query(`
        SELECT FROM correos_cierre WHERE enviado_en IS NULL
        UNION ALL SELECT FROM envios_diarios WHERE estado NOT IN ('enviado','cancelado')
        UNION ALL SELECT FROM solicitudes_fiscales WHERE estado IN ('pendiente','incierta')
        UNION ALL SELECT FROM cajas c LEFT JOIN sucursal_turnos t ON t.turno_id = c.id
            WHERE t.tenant_id IS DISTINCT FROM $1 OR t.estacion_id IS DISTINCT FROM c.caja_fisica_id
        UNION ALL SELECT FROM movimientos_insumos k
            LEFT JOIN sucursal_origenes o ON o.entidad = 'movimientos_insumos' AND o.clave = k.id::text
            LEFT JOIN movimientos m ON m.id = k.movimiento_id
            LEFT JOIN sucursal_turnos t ON t.turno_id = m.caja_id
            WHERE o.sede_id IS DISTINCT FROM 1 OR (k.movimiento_id IS NOT NULL AND t.sede_id IS DISTINCT FROM 1)
        UNION ALL SELECT FROM insumos i WHERE i.stock_actual::text::numeric IS DISTINCT FROM
            COALESCE((SELECT sum(CASE WHEN tipo IN ('consumo_venta','merma') THEN -abs(cantidad::text::numeric)
                ELSE cantidad::text::numeric END) FROM movimientos_insumos WHERE insumo_id = i.id AND tipo <> 'ajuste_offline'), 0)
            OR i.stock_actual IS DISTINCT FROM COALESCE((SELECT stock_resultante FROM movimientos_insumos
                WHERE insumo_id = i.id AND tipo <> 'ajuste_offline' ORDER BY id DESC LIMIT 1), 0)
        LIMIT 1`, [tenantId]);
    if (pendientes.rowCount) throw new Error('Operación pendiente de conciliación por sede.');
    await client.query(`
        CREATE SCHEMA operacion;
        CREATE TABLE sucursal_operacion (
            tenant_id uuid PRIMARY KEY REFERENCES sucursal_corte, version integer NOT NULL CHECK (version = 2),
            aplicado_en timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        INSERT INTO sucursal_operacion SELECT tenant_id, 2 FROM sucursal_corte;
        CREATE TRIGGER operacion_inmutable BEFORE UPDATE OR DELETE OR TRUNCATE ON sucursal_operacion
            FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();

        -- Sin una sesión validada dentro de la misma transacción las vistas no devuelven filas.
        CREATE FUNCTION operacion.sede() RETURNS bigint LANGUAGE sql STABLE AS $$
            SELECT NULLIF(current_setting('app.sede_id', true), '')::bigint
        $$;
        ALTER TABLE insumos SET SCHEMA operacion;
        ALTER TABLE productos SET SCHEMA operacion;
        CREATE TABLE operacion.saldos (
            tenant_id uuid NOT NULL, sede_id bigint NOT NULL, insumo_id bigint NOT NULL REFERENCES operacion.insumos,
            stock_actual numeric NOT NULL CHECK (stock_actual = round(stock_actual, 4)),
            costo_por_unidad numeric NOT NULL CHECK (costo_por_unidad = round(costo_por_unidad, 6)),
            stock_seguridad double precision, tiempo_entrega_dias integer, fecha_vencimiento text,
            PRIMARY KEY (tenant_id, sede_id, insumo_id),
            FOREIGN KEY (tenant_id, sede_id) REFERENCES sucursales
        );
        CREATE INDEX saldos_insumo ON operacion.saldos (insumo_id, sede_id);
        CREATE TABLE operacion.promociones (
            tenant_id uuid NOT NULL, sede_id bigint NOT NULL, producto_id bigint NOT NULL REFERENCES operacion.productos,
            limite_unidades_restante double precision,
            PRIMARY KEY (tenant_id, sede_id, producto_id),
            FOREIGN KEY (tenant_id, sede_id) REFERENCES sucursales
        );
        CREATE INDEX promociones_producto ON operacion.promociones (producto_id, sede_id);
        CREATE FUNCTION operacion.inicializar(s sucursales) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
            INSERT INTO operacion.saldos
            SELECT s.tenant_id, s.id, i.id, CASE WHEN s.principal THEN i.stock_actual::text::numeric ELSE 0 END,
                   CASE WHEN s.principal THEN i.costo_por_unidad ELSE 0 END,
                   CASE WHEN s.principal THEN i.stock_seguridad ELSE 0 END,
                   CASE WHEN s.principal THEN i.tiempo_entrega_dias ELSE 1 END,
                   CASE WHEN s.principal THEN i.fecha_vencimiento END
            FROM operacion.insumos i;
            INSERT INTO operacion.promociones
            SELECT s.tenant_id, s.id, p.id, CASE WHEN s.principal THEN p.limite_unidades_restante
                WHEN p.limite_maximo_activo = 1 THEN 0 END FROM operacion.productos p;
        END $$;
        SELECT operacion.inicializar(s) FROM sucursales s;
        CREATE FUNCTION operacion.abrir_sede() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            PERFORM operacion.inicializar(NEW);
            RETURN NEW;
        END $$;
        CREATE TRIGGER saldos_iniciales AFTER INSERT ON sucursales FOR EACH ROW EXECUTE FUNCTION operacion.abrir_sede();
        -- El catálogo de origen es evidencia inmutable del corte. No participa en sumas ni actualizaciones.
        CREATE TRIGGER insumos_corte BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON operacion.insumos
            FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
        CREATE TRIGGER productos_corte BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON operacion.productos
            FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
        CREATE VIEW insumos AS SELECT b.insumo_id AS id,
            (SELECT nombre FROM operacion.insumos WHERE id=b.insumo_id) AS nombre,
            (SELECT unidad_medida FROM operacion.insumos WHERE id=b.insumo_id) AS unidad_medida,
            (SELECT activo FROM operacion.insumos WHERE id=b.insumo_id) AS activo,
            b.stock_actual, b.costo_por_unidad, b.stock_seguridad, b.tiempo_entrega_dias, b.fecha_vencimiento
            FROM operacion.saldos b WHERE b.sede_id=operacion.sede() WITH LOCAL CHECK OPTION;
    `);
    // Las columnas comunes son de solo lectura. El costo de recetas y combos se
    // calcula al cotizar, con los CPP de la vista anterior y el dominio de consumo.
    const comunes = ['nombre', 'precio', 'categoria', 'tipo_inventario', 'activo', 'unidad_medida',
        'limite_maximo_activo', 'limite_unidades_total', 'fecha_inicio_vigencia', 'fecha_fin_vigencia'];
    const columnas = comunes.map(c => `(SELECT ${c} FROM operacion.productos WHERE id=b.producto_id) AS ${c}`);
    await client.query(`CREATE VIEW productos AS SELECT b.producto_id AS id, ${columnas.join(', ')},
        (SELECT costo FROM operacion.productos WHERE id=b.producto_id AND tipo_inventario='libre') AS costo,
        b.limite_unidades_restante FROM operacion.promociones b WHERE b.sede_id=operacion.sede() WITH LOCAL CHECK OPTION`);
    await instalarOrigenesOperacion(client);
    return 2;
}

async function instalarOrigenesOperacion(client) {
    // SET SCHEMA conserva claves, secuencias, referencias y disparadores de la historia.
    // Las vistas actualizables aplican el alcance antes de los agregados, bloqueos y LIMIT.
    await client.query(`
        CREATE OR REPLACE FUNCTION fijar_origen_unico() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_TABLE_NAME IN ('conteos','mesas') AND
                (to_jsonb(NEW)->>'sede_id')::bigint IS DISTINCT FROM operacion.sede() THEN
                RAISE EXCEPTION 'Origen incompatible';
            END IF;
            INSERT INTO sucursal_origenes SELECT tenant_id, id, TG_TABLE_NAME, to_jsonb(NEW)->>TG_ARGV[0]
                FROM sucursales WHERE id = operacion.sede() AND activa;
            IF NOT FOUND THEN RAISE EXCEPTION 'Falta el origen de la operación'; END IF;
            RETURN NEW;
        END $$;
        ALTER TABLE movimientos SET SCHEMA operacion;
        CREATE VIEW movimientos AS SELECT * FROM operacion.movimientos
            WHERE caja_id IN (SELECT turno_id FROM sucursal_turnos WHERE sede_id = operacion.sede())
            WITH LOCAL CHECK OPTION;
        CREATE TABLE operacion.cobros (
            movimiento_id bigint PRIMARY KEY REFERENCES operacion.movimientos,
            huella text NOT NULL, terminal_id bigint REFERENCES dispositivos_pos,
            apertura_origen integer NOT NULL, apertura_registro integer NOT NULL
        );
        CREATE TRIGGER cobros_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON operacion.cobros
            FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
        -- Solo se admiten cobros offline identificados por el responsable del corte.
        CREATE TABLE operacion.pendientes (
            clave uuid PRIMARY KEY, turno_id bigint NOT NULL REFERENCES sucursal_turnos,
            usuario_id bigint NOT NULL REFERENCES usuarios, terminal_id bigint REFERENCES dispositivos_pos,
            apertura integer NOT NULL, huella text NOT NULL, responsable_id bigint NOT NULL REFERENCES usuarios,
            declarado_en timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX pendientes_turno ON operacion.pendientes(turno_id);
        CREATE TRIGGER pendientes_inmutables BEFORE UPDATE OR DELETE OR TRUNCATE ON operacion.pendientes
            FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
    `);
    // Las raíces sin turno adquieren el vínculo en su AFTER INSERT. Una fila
    // nueva aún no es visible al evaluar el CHECK OPTION de esa misma vista.
    for (const [tabla, clave] of Object.entries({
        movimientos_insumos: 'id', mesas: 'id', pedidos_retiro: 'referencia',
        ordenes_compra: 'referencia', conteos: 'id', elaboraciones: 'clave'
    })) {
        const huerfanas = await client.query(`SELECT FROM ${tabla} r WHERE NOT EXISTS (
            SELECT FROM sucursal_origenes o WHERE o.entidad=$1 AND o.clave=r.${clave}::text AND o.sede_id=1
        ) LIMIT 1`, [tabla]);
        if (huerfanas.rowCount) throw new Error('Origen pendiente de conciliación.');
        await client.query(`ALTER TABLE ${tabla} SET SCHEMA operacion`);
        // Solo las dos claves únicas locales necesitan materializar la sede.
        // El control anterior acredita la principal para cada fila histórica.
        const local = ['conteos', 'mesas'].includes(tabla) ? 'r.sede_id=operacion.sede() AND' : '';
        if (local) await client.query(`
            ALTER TABLE operacion.${tabla} ADD COLUMN sede_id bigint NOT NULL DEFAULT 1;
            ALTER TABLE operacion.${tabla} ALTER COLUMN sede_id SET DEFAULT operacion.sede();
            CREATE TRIGGER proteger_sede BEFORE UPDATE OF sede_id, id ON operacion.${tabla}
                FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
        `);
        await client.query(`
            CREATE VIEW ${tabla} AS SELECT * FROM operacion.${tabla} r WHERE ${local} EXISTS (
                SELECT FROM sucursal_origenes o WHERE o.sede_id=operacion.sede()
                    AND o.entidad='${tabla}' AND o.clave=r.${clave}::text
            );
        `);
    }
    await client.query(`
        ALTER TABLE operacion.conteos ADD FOREIGN KEY (tenant_id, sede_id) REFERENCES sucursales;
        CREATE UNIQUE INDEX conteos_abierto_por_sede ON operacion.conteos (tenant_id, sede_id) WHERE estado='abierto';
        CREATE UNIQUE INDEX mesas_numero_por_sede ON operacion.mesas (sede_id, lower(zona), numero);
        DROP INDEX operacion.conteos_abierto_idx, operacion.mesas_zona_numero_uq;

        CREATE FUNCTION operacion.validar_kardex() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NOT EXISTS (SELECT FROM insumos WHERE id=NEW.insumo_id)
                OR (NEW.movimiento_id IS NOT NULL AND NOT EXISTS (SELECT FROM movimientos WHERE id=NEW.movimiento_id))
                OR (NEW.movimiento_origen_id IS NOT NULL AND NOT EXISTS (
                    SELECT FROM movimientos_insumos WHERE id=NEW.movimiento_origen_id)) THEN
                RAISE EXCEPTION 'Origen de inventario incompatible';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER validar_kardex BEFORE INSERT ON operacion.movimientos_insumos
            FOR EACH ROW EXECUTE FUNCTION operacion.validar_kardex();
        CREATE TRIGGER kardex_inmutable BEFORE UPDATE OR DELETE OR TRUNCATE ON operacion.movimientos_insumos
            FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria();
    `);
    const delTurno = 'caja_id IN (SELECT turno_id FROM sucursal_turnos WHERE sede_id=operacion.sede())';
    const delMovimiento = 'movimiento_id IN (SELECT id FROM movimientos)';
    const delDetalle = 'detalle_movimiento_id IN (SELECT id FROM detalle_movimientos)';
    const deVenta = 'venta_id IN (SELECT id FROM movimientos)';
    const deCuenta = 'cuenta_id IN (SELECT id FROM cuentas_mesa)';
    const deOrden = 'orden IN (SELECT referencia FROM ordenes_compra)';
    const deConteo = 'sesion IN (SELECT id FROM conteos)';
    const vistas = {
        movimientos_pagos: delMovimiento + ' AND (pago_origen_id IS NULL OR pago_origen_id IN (SELECT id FROM operacion.movimientos_pagos WHERE ' + delMovimiento + '))',
        detalle_movimientos: delMovimiento,
        detalle_movimientos_modificadores: delDetalle, detalle_movimientos_combos: delDetalle,
        devoluciones: delMovimiento + ' AND ' + deVenta,
        devoluciones_detalle: delMovimiento + ' AND detalle_id IN (SELECT id FROM detalle_movimientos)',
        propinas: deVenta, operaciones_propina: deVenta,
        autorizaciones_descuento: delTurno + ' AND (movimiento_id IS NULL OR ' + delMovimiento + ')',
        cuentas_mesa: delTurno + ' AND mesa_id IN (SELECT id FROM mesas) AND (venta_id IS NULL OR ' + deVenta + ')',
        divisiones_mesa: deCuenta, cobros_division_mesa: deCuenta + ' AND ' + delMovimiento,
        operaciones_retiro: 'referencia IN (SELECT referencia FROM pedidos_retiro)',
        ordenes_compra_lineas: deOrden,
        ordenes_compra_recepciones: deOrden + ' AND compra_id IN (SELECT id FROM movimientos_insumos)',
        conteos_lineas: deConteo, conteos_operaciones: deConteo,
        solicitudes_fiscales: delMovimiento
    };
    for (const [tabla, filtro] of Object.entries(vistas)) {
        await client.query(`ALTER TABLE ${tabla} SET SCHEMA operacion;
            CREATE VIEW ${tabla} AS SELECT * FROM operacion.${tabla} WHERE ${filtro} WITH LOCAL CHECK OPTION`);
    }
    // Historial reservado. Ni los procesos sin sesión ni las lecturas locales
    // pueden reservar trabajos, emitir o modificar episodios de otro alcance.
    for (const tabla of ['metas_venta',
        'avisos', 'avisos_lecturas', 'correos_cierre', 'programacion_diario',
        'reportes_diarios', 'envios_diarios', 'adjuntos_compra', 'intentos_fiscales', 'ajustes_fiscales']) {
        await client.query(`ALTER TABLE ${tabla} SET SCHEMA operacion;
            CREATE VIEW ${tabla} AS SELECT * FROM operacion.${tabla} WHERE false WITH LOCAL CHECK OPTION`);
    }
    await client.query(`CREATE TRIGGER solicitudes_bloqueadas BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
        ON operacion.solicitudes_fiscales FOR EACH STATEMENT EXECUTE FUNCTION proteger_eventos_auditoria()`);
}

async function ejecutarSecuencia(pool, secuencia, inicializar) {
    return enTransaccionPostgres(pool, async (client) => {
        // Serializa tanto la creación del historial como su lectura y actualización.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':migraciones-tenant', 0))");
        await client.query(`
            SET LOCAL TIME ZONE 'UTC';
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY CHECK (version > 0),
                applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `);
        const { rows: aplicadas } = await client.query('SELECT version FROM schema_migrations ORDER BY version');
        if (aplicadas.some(({ version }, indice) => version !== secuencia[indice]?.version)) {
            throw new Error('El historial de migraciones del tenant no coincide con esta versión de la aplicación.');
        }

        for (const migracion of secuencia.slice(aplicadas.length)) {
            const { version, sql } = migracion;
            await client.query(sql);
            if (migracion.aplicar) await migracion.aplicar(client);
            await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
        }
        if (inicializar) await inicializar(client);
        return secuencia.at(-1).version;
    });
}

async function ejecutarMigracionesTenant(databaseUrl = process.env.TENANT_DATABASE_URL) {
    return ejecutarMigracionesEnPool(obtenerPool(databaseUrl, { max: 2 }));
}

async function ejecutarMigracionesTenantRegistrado(tenant) {
    if (!tenant || !tenant.tenant_id) throw new Error('Tenant inválido para migración.');
    return ejecutarMigracionesEnPool(await obtenerPoolTenant(tenant));
}

if (require.main === module) {
    const invitaciones = process.argv.includes('--invitaciones');
    const ejecutar = async () => invitaciones
        ? instalarInvitacionesEnPool(obtenerPool(process.env.TENANT_DATABASE_URL, { max: 2 }))
        : ejecutarMigracionesTenant();
    ejecutar()
        .finally(cerrarPoolsPostgres)
        .then((version) => console.log(invitaciones
            ? 'Extensión de invitaciones instalada.'
            : `Migraciones del tenant completadas (versión ${version}).`))
        .catch(() => {
            console.error('No se pudieron completar las migraciones del tenant.');
            process.exitCode = 1;
        });
}

module.exports = {
    ejecutarMigracionesTenant,
    ejecutarMigracionesTenantRegistrado,
    ejecutarMigracionesEnPool,
    instalarSucursalesEnPool,
    instalarInvitacionesEnPool
};

// Solo los fixtures pueden iniciar un historial parcial. El CLI siempre aplica la secuencia completa.
if (require.main !== module && process.env.NODE_ENV !== 'production' && process.env.POSTGRES_TEST_URL) {
    module.exports.crearEsquemaDePrueba = async (pool, version) => {
        if (![7, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29].includes(version)) throw new Error('Versión de prueba no admitida.');
        const { rows: [destino] } = await pool.query(`
            SELECT current_database() AS base,
                   EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') AS tiene_tablas
        `);
        if (!/^pos_f3_[a-f0-9]{20}_\d+$/.test(destino.base) || destino.tiene_tablas) {
            throw new Error('Se requiere una base temporal vacía.');
        }
        return ejecutarSecuencia(pool, migraciones.slice(0, version));
    };
}
