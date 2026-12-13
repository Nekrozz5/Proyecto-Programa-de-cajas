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

Este recorrido es para un colaborador en WSL con su propio PostgreSQL. Requiere Node.js, npm, PostgreSQL en ejecución y `pg_dump` para respaldos. Ningún paso necesita la base, contraseña, sesión de navegador ni clave de Factura.bo del propietario. Para el significado de cada archivo y las alternativas, consulta la [guía de colaboración](docs/COLABORACION.md).

| Tu situación | Qué sección seguir | Qué evitar |
| --- | --- | --- |
| Acabas de clonar y todavía no tienes datos | [Primera vez: demo local desde cero](#primera-vez-demo-local-desde-cero) | Usar bases o contraseñas de otra persona. |
| `cafeteria` o `demo` ya tiene datos | [Después de recibir una migración nueva](#después-de-recibir-una-migración-nueva) si cambió el esquema | Repetir `seed` para «actualizar». |
| Quieres además una cafetería local nueva | [Crear `cafeteria` manualmente](docs/COLABORACION.md#crear-cafeteria-manualmente) | Sembrar una base ya usada. |

### Primera vez: demo local desde cero

**1. Clona e instala.** Ejecuta en tu terminal WSL:

```bash
git clone https://github.com/Nekrozz5/Proyecto-Programa-de-cajas.git
cd Proyecto-Programa-de-cajas
npm ci
```

Si ya clonaste el repo, entra en su carpeta y ejecuta solo `npm ci`.

**2. Prepara PostgreSQL.** Crea un usuario local con permiso para crear bases y una base vacía llamada `control_plane`. En una instalación habitual de PostgreSQL en WSL, un ejemplo es:

```bash
sudo -u postgres createuser --createdb --pwprompt pos_dev
sudo -u postgres createdb --owner=pos_dev control_plane
```

El primer comando te pide una contraseña para `pos_dev`: elige una propia y guárdala. Si ya tienes un usuario PostgreSQL con permiso `CREATEDB` y `control_plane`, omite estos comandos. `demo:seed` creará después la otra base, `negocio_demo`.

**3. Configura tus secretos locales.** Si `.env.local` todavía no existe, ejecuta `cp -n .env.example .env.local`. Después ábrelo con `nano .env.local`; al guardar en Nano usa `Ctrl+O`, `Enter` y `Ctrl+X`. **No reemplaces un `.env.local` que ya tenga tus datos.** El siguiente bloque muestra las líneas que debes completar; **reemplaza cada texto entre `<...>` por un valor tuyo**, sin copiar los corchetes:

```dotenv
NODE_ENV=development
PORT=3000
TENANCY_MODE=AWS_MULTI_TENANT
TENANT_HOST_SUFFIX=localhost
CONTROL_DATABASE_URL=postgresql://pos_dev:<CLAVE_POSTGRES>@localhost:5432/control_plane
TENANT_DATABASE_URLS_JSON={}
PG_SSL=false
SESSION_SECRET=<SALIDA_DE_OPENSSL_RAND_HEX_32>
DEMO_SEED_PASSWORD=<CLAVE_DEMO_CON_LETRAS_Y_NUMEROS>
DEMO_SEED_PIN=<PIN_DEMO_DE_4_O_MAS_DIGITOS>
```

Genera el secreto de sesión con `openssl rand -hex 32` y pega su salida solo en `.env.local`. La contraseña demo debe tener al menos 8 caracteres, una letra y un número; el PIN debe tener al menos 4 dígitos. Si elegiste otro usuario PostgreSQL, reemplaza también `pos_dev`. No subas `.env.local` a Git ni compartas sus valores.

**4. Crea el esquema y los datos demo.** Desde la raíz del repo, en este orden:

```bash
node --env-file=.env.local database/migraciones-control.js
npm run demo:seed
npm run dev
```

El primer comando debe mostrar «Migraciones del control plane completadas». El segundo crea `negocio_demo`, registra `demo`, aplica las migraciones operativas y termina con «Base demo cargada». También añade la URL de `demo` a `TENANT_DATABASE_URLS_JSON` en `.env.local`. Si falla, detente y revisa [Problemas frecuentes](docs/COLABORACION.md#problemas-frecuentes) antes de repetirlo.

**5. Entra en el navegador.** Abre [http://demo.localhost:3000](http://demo.localhost:3000). El fixture crea `carlos` y `sofia` con `DEMO_SEED_PASSWORD`, y `lucia` y `marcos` con `DEMO_SEED_PIN`. Usa esas cuentas para el demo; `demo:seed` no muestra la contraseña técnica `developer`. Si el servidor ya estaba abierto cuando ejecutaste el seed, reinícialo para que lea la URL nueva.

### ¿Ya tienes `cafeteria` con datos?

No ejecutes `npm run seed` otra vez. Ese comando solo carga una base `cafeteria` recién aprovisionada, vacía y sin configurar. Si ves «La semilla requiere un tenant piloto vacío y sin configurar», la comprobación protegió tu base y no borró sus datos. Para otra demostración usa la ruta `demo` de arriba, siempre que `demo` todavía esté vacío. Si necesitas crear `cafeteria` desde cero, sigue el [procedimiento manual](docs/COLABORACION.md#crear-cafeteria-manualmente).

### Después de recibir una migración nueva

Una migración modifica el esquema de PostgreSQL; `git pull` actualiza el código, pero **no** actualiza por sí solo tus bases locales. Por ejemplo, si llega la migración 13 y tu `demo` está en la 12, debes aplicarla a `demo`; si también tienes `cafeteria`, repetirlo allí. Un colaborador que instala desde cero recibe todas las versiones al ejecutar `demo:seed` y no necesita este procedimiento adicional.

1. Detén `npm run dev`. Guarda tus cambios locales antes de `git pull origin main`. Si cambió `package-lock.json`, ejecuta `npm ci`.
2. Lee las notas de la nueva migración. Respalda cada negocio con datos que quieras conservar, por ejemplo `npm run backup -- demo` y `npm run backup -- cafeteria`. Confirma que aparezcan archivos nuevos en `backups/`; este comando necesita `pg_dump`.
3. Aplica la migración de control **una vez** y las operativas **una vez por negocio local**:

   ```bash
   node --env-file=.env.local database/migraciones-control.js
   node --env-file=.env.local database/provisionar-tenant.js demo
   # Solo si también tienes el negocio cafeteria:
   node --env-file=.env.local database/provisionar-tenant.js cafeteria
   ```

4. Cada aprovisionamiento debe terminar con «Tenant aprovisionado (versión N)». Inicia de nuevo con `npm run dev` y comprueba `http://demo.localhost:3000` y los otros negocios que uses. El script aplica solo versiones pendientes, conserva los datos y actualiza `control_tenants.schema_version`. **No ejecutes los seeds para actualizar una base existente.** Si una migración falla, conserva el respaldo y pide ayuda con el mensaje de error antes de borrar o recrear la base. La [guía de colaboración](docs/COLABORACION.md#actualizar-tus-bases-locales-cuando-llegue-una-migración) explica cómo comparar las versiones.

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
| `npm run migrate:control` | Aplica el esquema de control si las variables ya están exportadas en la terminal. Con `.env.local`, usa `node --env-file=.env.local database/migraciones-control.js`. |
| `npm run migrate:tenant` | Aplica el esquema operativo a `TENANT_DATABASE_URL` si ya está exportada. Para un negocio registrado, prefiere `provisionar-tenant.js` porque sincroniza también la versión de control. |
| `npm run provision:tenant -- <slug>` | Aplica las versiones pendientes si las variables ya están exportadas. Con `.env.local`, usa `node --env-file=.env.local database/provisionar-tenant.js <slug>` por cada negocio existente. |
| `npm run test:all` | Ejecuta integración PostgreSQL, simulador comercial y E2E. La configuración está en [docs/PRUEBAS.md](docs/PRUEBAS.md). |
| `npm run seed` | Carga el seed integral de prueba con régimen fiscal, combos, modificadores, compras con factura, pagos mixtos y auditoría de Kardex. |
| `npm run demo:seed` | Crea o reutiliza el tenant `demo`, lo provisiona y carga datos aislados para una demostración. |
| `npm run simular` | Ejecuta la simulación integral automatizada de punta a punta (turnos, ventas, recetas, arqueos y reportes). |
| `npm run backup -- <slug>` | Genera un respaldo PostgreSQL por tenant en `backups/` con `pg_dump` y retención por negocio. |
| `npm run cdk:synth` | Sintetiza los stacks AWS con validación estricta; no despliega recursos. |
| `npm run cdk:diff` | Compara los stacks CDK con el entorno AWS; requiere Región y credenciales configuradas. |
