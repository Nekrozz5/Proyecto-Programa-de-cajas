# Sistema POS y Control de Cajas (Cloud / AWS)

Aplicación web de Punto de Venta (POS), control de turnos y arqueo ciego, estaciones multicaja, datos fiscales básicos, delivery, inventario de insumos, combos, notificaciones y reportes. Está construida con **Next.js (App Router)** y PostgreSQL para ejecutarse en AWS.

**Un solo producto para todos los negocios.** Las correcciones y funciones de la base común, incluidas las migraciones contables v10, v11 y v12, se incorporan para cualquier negocio existente o nuevo. «Tenant» es el nombre técnico del aislamiento de datos: PostgreSQL mantiene un registro central y una base operativa independiente por negocio. Por eso una migración común se ejecuta una vez en cada base existente y se aplica al crear nuevos negocios. `cafeteria`, `demo` y `verificacion-rds` son ejemplos o bases de prueba; no reciben funciones exclusivas por su nombre.

AWS es la plataforma prevista para producción: ECS Fargate ejecuta la aplicación y RDS aloja PostgreSQL. El cliente final usa un navegador; no instala PostgreSQL ni Node.js. La v10 y la v11 tienen verificaciones históricas en AWS dev. El adaptador de Factura.bo y la migración v12 están en el código; solo hay una simulación local `mock`. La validación conectada al SIAT piloto, la migración general v12 y el corte público de producción siguen pendientes.

---

## Documentación

| Documento | Descripción |
| :--- | :--- |
| [GUIA_DESARROLLO.md](GUIA_DESARROLLO.md) | **Guía Rápida: Frontend vs Backend.** Mapa visual del proyecto, qué carpetas tocar según lo que quieras programar y reglas clave para colaboradores. |
| [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md) | Diseño técnico, modelo de seguridad, base de datos relacional, migraciones, motor fiscal, Kardex único de insumos, delivery, SMTP dinámico y reportes. |
| [docs/ESQUEMA_FUNCIONAMIENTO.md](docs/ESQUEMA_FUNCIONAMIENTO.md) | Diagramas de petición, aislamiento por negocio, venta, inventario y facturación fiscal. |
| [docs/COLABORACION.md](docs/COLABORACION.md) | Entorno local, sesiones y credenciales propias de cada colaborador. |
| [docs/CONTABILIDAD_D_V12.md](docs/CONTABILIDAD_D_V12.md) | Estado real de la integración Factura.bo, simulación local y pasos pendientes. |
| [docs/ESCANEOS_SEGURIDAD.md](docs/ESCANEOS_SEGURIDAD.md) | Escáneres configurados, resultados conocidos y pendientes de seguridad. |
| [docs/PRUEBAS.md](docs/PRUEBAS.md) | Batería de escenarios de verificación funcional, concurrencia, stock, presentaciones, arqueo, combos, modificadores, régimen fiscal, pagos mixtos, delivery y SMTP. |
| [docs/ARQUITECTURA_MULTI_TENANT.md](docs/ARQUITECTURA_MULTI_TENANT.md) | Resolución de tenants, aislamiento y respaldo por negocio. |
| [docs/CONTABILIDAD_B_V10.md](docs/CONTABILIDAD_B_V10.md) | Correcciones contables generales de v10, migración por base y recuperación. |
| [docs/EVIDENCIA_RDS_ECS_DEV.md](docs/EVIDENCIA_RDS_ECS_DEV.md) | Resultados de la prueba de v10 en AWS dev y estado final del entorno. |
| [docs/AWS-DEV.md](docs/AWS-DEV.md) | Encendido, respaldo, migración de prueba y apagado de AWS dev. |
| [docs/AUDITORIA_CONTABLE_BOLIVIA.md](docs/AUDITORIA_CONTABLE_BOLIVIA.md) | Auditoría que originó las fases contables B, C y D; distingue lo implementado de lo pendiente. |
| [docs/ESTADO_MIGRACION_CLOUD.md](docs/ESTADO_MIGRACION_CLOUD.md) | Estado del entorno AWS y tareas pendientes para el corte operativo del piloto. |
| [docs/RESPALDOS_S3.md](docs/RESPALDOS_S3.md) | Respaldo y restauración por negocio en S3. |
| [docs/RED_AWS_VPC_SUBREDES_SG.md](docs/RED_AWS_VPC_SUBREDES_SG.md) | Diseño de red, subredes y grupos de seguridad de AWS. |
| [docs/ADR-001-POSTGRES-ONLY.md](docs/ADR-001-POSTGRES-ONLY.md) | Decisión aceptada de usar PostgreSQL como fuente canónica. |
| [docs/MODELO_NEGOCIO_Y_PLANES.md](docs/MODELO_NEGOCIO_Y_PLANES.md) | Modelo comercial, funciones por plan, colaboración y uso obligatorio de Trello. |
| [docs/CONTRATO_INFRA_AWS.md](docs/CONTRATO_INFRA_AWS.md) | Reglas de ramas, integración y contrato entre Red AWS, RDS y la aplicación. |
| [docs/DOCKER_ECS_FARGATE.md](docs/DOCKER_ECS_FARGATE.md) | Empaquetado Docker para ECS Fargate, secretos y health check HTTP. |
| [docs/ENTORNO_WSL.md](docs/ENTORNO_WSL.md) | Entorno WSL del equipo de desarrollo. |
| [docs/FUNCIONES_OCULTAS_Y_RESERVADAS.md](docs/FUNCIONES_OCULTAS_Y_RESERVADAS.md) | Funciones existentes que no se muestran al usuario final. |
| [docs/PLAN_AWS.md](docs/PLAN_AWS.md) | Plan de AWS; consultar el estado verificado antes de ejecutarlo. |
| [docs/diseno-inventario-v2.md](docs/diseno-inventario-v2.md) | Registro histórico del diseño de inventario anterior a las migraciones 8 y 9. |
| [docs/REVISION_SEGURIDAD.md](docs/REVISION_SEGURIDAD.md) | Revisión histórica de seguridad y sus pendientes. |
| [AGENTS.md](AGENTS.md) | Instrucciones permanentes para chats que trabajan en este repositorio. |
| [.agents/PROJECT_CONTEXT.md](.agents/PROJECT_CONTEXT.md) | Reglas de negocio, directrices técnicas y variables de entorno. |

---

## Características Principales

- **Control de Turnos y Arqueo Ciego:** Apertura de caja, cobro reactivo con cálculo de cambio, conciliación separada de efectivo vs. QR, egresos documentados e inyección de sencillo (`ingreso_efectivo`). Cierre ciego con detección de descuadres (sobrante/faltante) y trazabilidad inmutable de reaperturas auditadas.
- **Multicaja y Estaciones Físicas:** Gestión de terminales físicas de cobro (`cajas_fisicas`) operando turnos independientes en paralelo, con protección de última caja activa y baja lógica protegida.
- **Inventario en unidad base:** cada existencia física se administra como insumo; las presentaciones convierten compras y mermas a gramos, mililitros o unidades, y el vencimiento es informativo.
- **Datos fiscales para revisión contable:** Captura de autorización o CUF, código de control y tipo de compra. Las exportaciones RCV requieren revisión y conciliación; el POS no sustituye la declaración oficial.
- **Integridad contable general (v10 y corrección v11):** Bitácora de anulaciones, cierres, reaperturas, configuración y confirmación fiscal; protección de importes y registros históricos; recibos internos separados de la numeración fiscal; datos del proveedor y del comprador. Una solicitud de factura no cuenta como emitida hasta recibir ámbito, número y CUF del emisor. El mismo esquema corresponde a todos los negocios.
- **Integración fiscal v12 en desarrollo:** Solicitudes e intentos de emisión con Factura.bo, clave propia por negocio y conciliación después de registrar la venta. El sandbox `mock` solo produce documentos simulados; faltan la prueba SIAT piloto y el despliegue general.
- **Canales de delivery:** Ventas por mostrador o delivery (PedidosYa y Yango) con datos de entrega, referencias externas y medios de pago específicos.
- **Configuración SMTP y verificación por correo:** Servidor de correo en `configuracion_smtp` y destinatarios autorizados mediante código temporal.
- **Roles y permisos:** `propietario`, `admin`, `user` y `developer` con acceso según su función.
- **Régimen tributario y snapshot fiscal:** Control interno sin emisión fiscal y Régimen General con alícuotas configurables. Cada movimiento conserva sus parámetros fiscales al registrarse; la v10 protege ese historial.
- **Pagos Mixtos Flexibles (Efectivo + QR):** Fuente de verdad normalizada en `movimientos_pagos`. Desglose exacto por método de pago con cálculo y entrega de cambio exclusivamente sobre la porción en efectivo.
- **Kardex único y Costo Promedio Ponderado (NIC 2):** `movimientos_insumos` registra entradas, consumos, mermas, ajustes y anulaciones con saldo resultante y costo promedio; el verificador audita su integridad.
- **Combos y Paquetes Promocionales (v8):** Descomposición atómica del consumo de insumos de sus componentes, con costeo dinámico en cascada, vigencia por fecha/hora y modo con límite de unidades restante o sin límite.
- **Personalización y Modificadores de Receta (v7):** Grupos de complementos con selección única o múltiple, obligatoriedad, recargos de precio y reemplazo inteligente de insumos (ej. Leche entera -> Almendras / Deslactosada), con auditoría congelada en `detalle_movimientos_modificadores`.
- **Reportes Contables y Exportación Multiformato:** Generación en servidor con `exceljs` de libro Excel `.xlsx` con 9 hojas contables (`Movimientos`, `Arqueos`, `Detalle Ventas CMV`, `Rentabilidad por Producto`, `Compras y Mermas`, `Inventario Kardex`, `Kardex Insumos`, `Historial Anulaciones` y `Resumen Contable`), exportación PDF con liquidación de impuestos y gráficos interactivos (`recharts`).

---

## Estructura del Proyecto

```text
├── app/
│   ├── api/
│   │   ├── auth/route.js            # Autenticación, login y logout
│   │   ├── caja/route.js            # API de turnos, sincronización y lectura en tiempo real
│   │   ├── configuracion/route.js   # API de configuración general del negocio
│   │   └── reportes/route.js        # API de reportes, estadísticas y exportación (XLSX 9 hojas, CSV)
│   ├── admin/
│   │   ├── layout.js                # Layout administrativo con AdminProvider
│   │   ├── _context/AdminContext.js # Estado compartido administrativo
│   │   ├── resumen/page.js          # Subruta: Panel de métricas y gráficos
│   │   ├── catalogo/page.js         # Subruta: Productos, recetas y combos
│   │   ├── insumos/page.js          # Subruta: Insumos de producción y compras
│   │   ├── arqueos/page.js          # Subruta: Turnos y arqueos ciegos
│   │   ├── usuarios/page.js         # Subruta: Cajeros y terminales físicas
│   │   ├── inteligencia/page.js     # Subruta: Inteligencia de negocio y alertas
│   │   ├── configuracion/page.js    # Subruta: Configuración fiscal, SMTP y parámetros
│   │   ├── exportacion/page.js      # Subruta: Reportes Excel y PDF
│   │   ├── GraficosFinancieros.js   # Métricas visuales interactivas con Recharts
│   │   ├── exportarPDF.js           # Generación de reportes PDF de balance fiscal
│   │   └── _components/             # Componentes modulares administrativos
│   ├── caja/
│   │   ├── layout.js                # Layout de caja con CajaProvider
│   │   ├── _context/CajaContext.js  # Estado reactivo del terminal POS
│   │   ├── pos/page.js              # Subruta: Terminal táctil de cobro y carrito
│   │   └── movimientos/page.js      # Subruta: Historial del turno e ingresos/egresos
│   ├── layout.js                    # Layout raíz de Next.js (protección notranslate)
│   └── page.js                      # Portal principal del sistema
├── database/
│   ├── postgres.js                  # Pools de conexión con pg
│   ├── migraciones-control.js       # Registro central de tenants
│   ├── migraciones-tenant.js        # Esquema operativo versionado
│   └── provisionar-tenant.js        # Inicialización y actualización de un negocio
├── server/
│   ├── actions/                     # Server Actions protegidas ('use server')
│   │   ├── admin.actions.js         # Administración de usuarios, cajas físicas y negocio
│   │   ├── catalogo.actions.js      # ABM de productos, recetas, combos y modificadores
│   │   ├── inventario.actions.js    # Compras, mermas e inventario
│   │   ├── notificaciones.actions.js# Gestión de SMTP y verificación de emails
│   │   ├── turnos.actions.js        # Apertura, cierre y reapertura de turnos
│   │   ├── ventas.actions.js        # Cobro atómico y anulación de tickets
│   │   └── _wrapper.js              # Envoltorio de validación de sesión y permisos
│   ├── domain/                      # Lógica pura de dominio (costos CPP, motor fiscal)
│   ├── repositories/                # Módulos de persistencia SQL parametrizada
│   ├── lib/                         # Infraestructura técnica
│   │   ├── mailer.js                # Despacho de notificaciones SMTP con libro Excel adjunto
│   │   ├── secretos.js              # Validación de variables de entorno y claves
│   │   └── sesion.js                # Autenticación JWT, cookies HttpOnly y rate limiting
│   └── queries.js                   # Fachada barrel
├── components/ui/                   # Componentes de interfaz Shadcn UI
├── public/
│   ├── manifest.json                # Especificación PWA para móviles y tablets
│   └── icons/                       # Iconos de la aplicación en múltiples resoluciones
├── scripts/
│   ├── backup-postgres.js           # Respaldo lógico por tenant con pg_dump y retención
│   ├── seed_cafeteria.js            # Sembrado integral con catálogo, fiscal y Kardex de insumos
│   └── seed_demo.js                 # Crea/provisiona un tenant demo aislado
├── tests/
│   ├── postgres-*.test.js           # Integración PostgreSQL con bases temporales
│   ├── simulador_integral.js        # Flujo comercial completo sobre PostgreSQL
│   └── e2e/                        # Escenarios de navegador con Playwright
├── docs/                            # Documentación técnica y pruebas
├── infra/
│   ├── bin/app.js                   # Entrada CDK y composición de stacks
│   └── lib/                         # Stacks de red, RDS PostgreSQL y ECS Fargate con ALB
├── instrumentation.js               # Validación temprana de seguridad en arranque de Next.js
└── next.config.js                   # Configuración de empaquetado (serverExternalPackages)
```

---

## Inicio rápido para desarrollo local

El equipo de desarrollo puede ejecutar el proyecto localmente desde WSL. La instalación local de Node.js y PostgreSQL y el archivo `.env.local` se usan exclusivamente para desarrollo y pruebas.
Cada colaborador debe usar sus propias bases, credenciales y sesión. Consulta [la guía de colaboración](docs/COLABORACION.md), incluida la configuración personal de Factura.bo.

1. **Preparar Node.js y PostgreSQL.** Crea la base de control `control_plane` y una base operativa vacía `negocio_001` en el servidor local. Instala las dependencias con el lockfile.
   ```bash
   npm ci
   ```

2. **Configurar el entorno local.** Copia `.env.example` a `.env.local`, genera `SESSION_SECRET` con `openssl rand -hex 32` y completa las URLs con tus bases locales. Por ejemplo:
   ```env
   NODE_ENV=development
   PORT=3000
   TENANCY_MODE=AWS_MULTI_TENANT
   TENANT_HOST_SUFFIX=localhost
   CONTROL_DATABASE_URL=postgresql://usuario:contraseña@localhost:5432/control_plane
   TENANT_DATABASE_URLS_JSON={"cafeteria":"postgresql://usuario:contraseña@localhost:5432/negocio_001"}
   PG_SSL=false
   SESSION_SECRET=<valor_aleatorio_propio_de_64_caracteres_hex>
   ```

3. **Inicializar el registro y un negocio de ejemplo.** Aplica el esquema de control.
   ```bash
   node --env-file=.env.local database/migraciones-control.js
   ```
   Ejecuta esta consulta en `control_plane` para registrar `cafeteria` como negocio local de prueba.
   ```sql
   INSERT INTO control_tenants (tenant_id, nombre, slug, database_name)
   VALUES (gen_random_uuid(), 'Cafetería', 'cafeteria', 'negocio_001')
   ON CONFLICT (slug) DO NOTHING;
   ```
   Aplica el esquema operativo común y crea la cuenta técnica. Guarda la contraseña generada que se muestra una sola vez en un gestor de contraseñas. En este ejemplo se aplica a la base de `cafeteria`; cada negocio nuevo recibe el mismo esquema.
   ```bash
   node --env-file=.env.local database/provisionar-tenant.js cafeteria
   ```

4. **Cargar datos de prueba (opcional).** En un tenant local de pruebas ya aprovisionado, define `CAFETERIA_SEED_PASSWORD` y `CAFETERIA_SEED_PIN` y ejecuta `npm run seed`.

   Para una demostración aislada, define `DEMO_SEED_PASSWORD` y `DEMO_SEED_PIN` y ejecuta `npm run demo:seed`. El comando crea la base `negocio_demo`, registra el tenant `demo` y carga el fixture sin modificar `cafeteria`. Abre `http://demo.localhost:3000`.

5. **Iniciar el servidor de desarrollo.**
   ```bash
   npm run dev
   ```
   Abre el subdominio del tenant en el navegador. [http://cafeteria.localhost:3000](http://cafeteria.localhost:3000)

## Configuración de producción en AWS

En AWS, `TENANT_HOST_SUFFIX` debe ser el dominio base y `ALLOWED_ORIGINS` debe
contener los hosts permitidos para Server Actions, sin incluir `https://`.
En AWS dev, `bash deploy/aws-dev.sh migrate --all` respalda todas las bases
registradas y aplica el esquema común a cada negocio, conservando su estado.
La tarea verifica la versión y los permisos de la aplicación antes de marcar
cada base como actualizada. `cafeteria` no recibe una función exclusiva.
Ejemplo:

```env
TENANT_HOST_SUFFIX=miapp.com
ALLOWED_ORIGINS=miapp.com,*.miapp.com
```

La clave `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` solo es necesaria cuando se
ejecutan varias instancias; debe mantenerse igual en todas ellas.

---

## Comandos para desarrollo y operación técnica

| Comando | Descripción |
| :--- | :--- |
| `npm run dev` | Inicia el servidor de desarrollo de Next.js. |
| `npm run build` | Compila la aplicación para producción (`next build --webpack`). |
| `npm run start` | Inicia la aplicación compilada en modo producción. |
| `npm run migrate:control` | Aplica o actualiza el esquema del registro central de tenants. |
| `npm run migrate:tenant` | Aplica el esquema operativo común a la base indicada por `TENANT_DATABASE_URL`. |
| `npm run provision:tenant -- <slug>` | Aplica las versiones pendientes a un negocio registrado y sincroniza su versión en el registro central. Repetir para cada negocio existente. |
| `npm run test:all` | Ejecuta integración PostgreSQL, simulador comercial y E2E. La configuración está en [docs/PRUEBAS.md](docs/PRUEBAS.md). |
| `npm run seed` | Carga el seed integral de prueba con régimen fiscal, combos, modificadores, compras con factura, pagos mixtos y auditoría de Kardex. |
| `npm run demo:seed` | Crea o reutiliza el tenant `demo`, lo provisiona y carga datos aislados para una demostración. |
| `npm run simular` | Ejecuta la simulación integral automatizada de punta a punta (turnos, ventas, recetas, arqueos y reportes). |
| `npm run backup -- <slug>` | Genera un respaldo PostgreSQL por tenant en `backups/` con `pg_dump` y retención por negocio. |
| `npm run cdk:synth` | Sintetiza los stacks AWS con validación estricta; no despliega recursos. |
| `npm run cdk:diff` | Compara los stacks CDK con el entorno AWS; requiere Región y credenciales configuradas. |
