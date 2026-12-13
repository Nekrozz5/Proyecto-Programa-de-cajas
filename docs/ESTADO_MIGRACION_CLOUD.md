# Estado de migración cloud multi-tenant

> Registro de estado fechado: las observaciones de AWS aquí corresponden a la verificación indicada abajo y no prueban el estado actual de los recursos. El flujo vigente del código y la v12 se resumen en [Esquema de funcionamiento](ESQUEMA_FUNCIONAMIENTO.md) y [Contabilidad D v12](CONTABILIDAD_D_V12.md).

Última actualización: 2026-12-10

## Estado verificado el 10 de diciembre de 2026

La Contabilidad B / v10 es una corrección general del POS para cualquier
negocio. En AWS dev se aplicó y verificó en las dos bases registradas,
`cafeteria` y `verificacion-rds`; esos nombres son casos de prueba. La imagen
`v3.6.0` se publicó en ECR, `/api/health` respondió HTTP 200, se conservaron
respaldos por negocio y un snapshot previo, y al terminar se eliminó el stack
ECS y RDS quedó `stopped`. El detalle está en
[EVIDENCIA_RDS_ECS_DEV.md](EVIDENCIA_RDS_ECS_DEV.md).
El código en GitHub tiene versión `3.7.0`; ese cambio de versión no implica
que una nueva imagen `v3.7.0` se haya desplegado. La API externa de facturación
y el corte público de producción siguen pendientes.

La revisión de infraestructura que sigue describe el estado del repositorio y
las tareas pendientes observadas el 30 de noviembre de 2026. No representa el
estado actual de los recursos de AWS dev.

## Decisión arquitectónica

AWS es el entorno final de producción de Programa Cajas. El instalador local
está retirado del producto final. El cliente final accede desde un navegador y
no debe instalar PostgreSQL, Node.js ni `cloudflared`.

La plataforma opera exclusivamente sobre PostgreSQL:

- Aplicación Next.js compartida.
- PostgreSQL como motor operativo.
- Una base PostgreSQL independiente por negocio.
- Registro central de tenants.
- Backups y restauraciones independientes por negocio.
- Cajeros restringidos a dispositivos POS registrados.
- Administradores y propietarios con acceso multidispositivo.

`cafeteria` es el tenant piloto. La decisión de migrar a PostgreSQL se conserva
en el [ADR-001](ADR-001-POSTGRES-ONLY.md).

## Estado de la infraestructura AWS en `us-east-2`

`main` contiene los stacks de desarrollo `ProgramaCajasNetworkDev`,
`ProgramaCajasDatabaseDev` y `ProgramaCajasEcsDev`. El entorno de desarrollo
se ha reportado con ECS Fargate, RDS PostgreSQL y un ALB por HTTP. Ese reporte
queda como antecedente de desarrollo. Esta revisión se hizo sobre el repositorio,
sin consultar el inventario de AWS. Quedan por verificar el estado actual de
los recursos de desarrollo y cualquier despliegue de producción.

| Componente | Implementación en `main` | Despliegue y validación pendientes de verificar |
| --- | --- | --- |
| Red | VPC con subredes públicas y subredes aisladas para RDS, sin NAT. Los grupos de seguridad permiten ALB → ECS en `3000` y ECS → RDS en `5432`. | Confirmar el stack desplegado y las reglas efectivas. |
| ECS Fargate | Clúster, definición de tarea Linux x86-64 y servicio con una tarea deseada. Las tareas usan subredes públicas e IP pública, con ingreso de aplicación solo desde el ALB. | Desarrollo reportado. Confirmar tareas en ejecución, versión de la imagen, salud y flujos E2E. |
| ECR | CDK referencia el repositorio externo `programa-cajas`. El script de publicación usa etiquetas versionadas y ECS rechaza `latest`. | Confirmar el repositorio, el tag solicitado y la descarga de la imagen desde ECS. |
| RDS | PostgreSQL 16.13 Single-AZ, privado, cifrado, con TLS obligatorio y base inicial `control_plane`. La plantilla actual declara siete días de retención de backups automáticos. | Desarrollo reportado. Confirmar el estado de la instancia, el aprovisionamiento y las migraciones de `cafeteria`, TLS con la CA de RDS y restauración por negocio. |
| ALB | ALB público con listener HTTP en `80` restringido a `allowedCidr`, y chequeo `/api/health` hacia ECS. El puerto `443` está previsto en el grupo de seguridad. | HTTP reportado en desarrollo. Confirmar DNS del ALB, acceso desde el CIDR permitido y targets saludables. El listener HTTPS queda pendiente. |
| Secrets Manager | RDS define un secreto maestro generado. ECS referencia un secreto de aplicación externo mediante `appSecretArn` y permite leer secretos de tenant bajo `TenantSecretPrefix`. | Confirmar existencia y permisos de los secretos requeridos. Validar su inyección al inicio y la resolución de la conexión de `cafeteria`. |
| CloudWatch | Grupo de logs `/ecs/programa-cajas-dev` con retención de 14 días y driver `awslogs`. | Confirmar que llegan logs de las tareas. Queda pendiente configurar y validar las alarmas operativas. |
| Dominio | El flujo de desarrollo usa `cafeteria.pos.test` mediante el archivo `hosts`. Los stacks carecen de DNS comercial, certificado ACM y listener HTTPS. | Configurar el dominio comercial, Route 53 y ACM. Validar DNS, HTTPS y resolución por subdominio del tenant. |

En esta revisión quedaron sin ejecutar `cdk synth --strict`, `cdk diff` y
las validaciones operativas de la tabla. Para desplegar se requiere revisar la
síntesis, el diff y el presupuesto, y contar con autorización explícita.
El procedimiento de desarrollo está en [AWS-DEV.md](AWS-DEV.md).

## Cambios realizados

### Control multi-tenant

- `database/postgres.js`: pools PostgreSQL perezosos y separados por URL.
- `server/tenancy/tenant-registry.js`: registro central y resolución de bases por tenant.
- `server/tenancy/tenant-registry.js`: permite resolver referencias de secretos en cloud mediante un resolver inyectable y conserva `TENANT_DATABASE_URLS_JSON` para desarrollo.
- `server/tenancy/secrets-manager-resolver.js`: contrato probado para adaptar `SecretsManagerClient` y `GetSecretValueCommand` sin credenciales durante el desarrollo local.
- `server/tenancy/aws-secrets-manager.js`: activa ese adaptador al arrancar solo cuando `TENANT_SECRETS_PROVIDER=aws` y exige `AWS_REGION`.

El adaptador exige un secreto JSON con `connectionString` o `databaseUrl` y
valida que la URL use `postgres` o `postgresql`. La conexión AWS usa
`@aws-sdk/client-secrets-manager`, la Región seleccionada y las credenciales
de la cadena estándar del SDK. El arranque local conserva el proveedor `env` y
no realiza llamadas externas si no se activa explícitamente `aws`.
- `server/tenancy/tenant-context.js`: resolución por subdominio y contexto `AsyncLocalStorage`.
- `server/tenancy/request-context.js`: wrapper para ejecutar Route Handlers dentro del tenant correcto.
- `database/migraciones-control.js`: tabla `control_tenants`.

### Persistencia y sesiones

- `server/repositories/db.js`: acceso a PostgreSQL, con transacciones ligadas a la conexión del tenant.
- `server/actions/_wrapper.js`: las Server Actions resuelven automáticamente el tenant.
- `app/api/caja/route.js`, `app/api/configuracion/route.js` y `app/api/reportes/route.js`: ejecutan sus consultas dentro del contexto tenant.
- `server/lib/sesion.js`: JWT con `tenantId`, validación de tenant y exclusión de credenciales del token.

### Usuarios y credenciales

- Usuarios sin correo obligatorio.
- `nombre`: nombre visible.
- `nombre_usuario`: identificador de acceso.
- Un mismo usuario puede existir en tenants diferentes.
- PIN numérico de mínimo 4 dígitos para cajeros.
- Contraseña administrativa de mínimo 8 caracteres con letras y números.
- Bcrypt con 10 rounds.
- Eliminada la comparación contra credenciales en texto plano.

### Dispositivos POS

- `dispositivos_pos` para registrar terminales por negocio.
- Emparejamiento mediante código temporal de un solo uso o QR. El HMAC del código se guarda en PostgreSQL en la base de cada tenant, por lo que otra instancia puede canjearlo dentro de los 10 minutos de vigencia.
- Límite persistente de canjes fallidos en la base del tenant, con un máximo de 5 por IP y 20 por tenant. La ventana y el bloqueo duran 15 minutos cada uno.
- Cajeros requieren `deviceId` y prueba criptográfica.
- Administradores y propietarios no requieren dispositivo POS.
- Revocación de terminales y validación del estado en cada sesión.
- UI administrativa para listar, emparejar y revocar terminales.
- Pruebas unitarias de aislamiento en `tests/tenant-isolation.test.js`.

#### Riesgo 3. Emparejamiento POS en PostgreSQL

- **Resuelto.** La migración aditiva 6 crea `dispositivos_pos_desafios` en la base PostgreSQL del tenant. La tabla almacena el HMAC-SHA256 del código en `hash_codigo`.
- La confirmación consume el desafío vigente y vincula la terminal en una sola transacción del tenant. Si falla la vinculación, la transacción se revierte y el código puede volver a usarse mientras siga vigente.
- La limpieza elimina hasta 100 desafíos vencidos por operación de emisión o canje.
- Validación reportada por el usuario. La salida de `npm run test:all` registró 37 de 37 pasos del simulador y 9 de 9 pruebas E2E. En la ejecución específica de dispositivos POS pasaron 5 de 5 pruebas.
- Tarjeta completada en Trello. [Emparejamiento POS en PostgreSQL](https://trello.com/c/CPaK41sK)

### PostgreSQL operativo

- `database/migraciones-tenant.js`: migraciones SQL versionadas de las tablas operativas del POS.
- `database/provisionar-tenant.js`: inicialización de cada base operativa y sincronización de la versión con el registro central.
- El aprovisionamiento marca el tenant como `migrando`, `activo` o `error`; `ultimo_error_provisionamiento` permite diagnosticar y reintentar fallos.
- Las migraciones operativas incluyen configuración, usuarios, cajas, productos, insumos, recetas, ventas, pagos, Kardex, presentaciones, vencimiento informativo, SMTP, notificaciones y dispositivos. La v10 agrega integridad histórica, auditoría y datos fiscales básicos al esquema común de todos los negocios.

### Reportes y analíticas

- Consultas PostgreSQL para tendencias, filtros por fecha, modificadores, CSV, Excel, RCV de compras y analíticas comerciales.
- Los instantes se conservan como `TIMESTAMPTZ` y los períodos de reporte usan `America/La_Paz`.
- `tests/postgres-reportes.test.js` verifica resultados financieros, Kardex y aislamiento en dos bases temporales con IDs de turno coincidentes y ventas distintas.

### Notificaciones por correo SMTP

- SMTP sigue siendo una capacidad válida en AWS. El contenedor envía los reportes de cierre con su Excel adjunto y los códigos de verificación de destinatarios. El usuario opera desde el navegador y el envío es independiente de cualquier instalación en su computadora.
- Se conserva la configuración dinámica por negocio en PostgreSQL, con la contraseña cifrada y los destinatarios verificados en la base operativa de cada negocio. En AWS, la clave `SMTP_ENCRYPTION_KEY` y, si se usan como respaldo, las credenciales `SMTP_USER` y `SMTP_PASS` deben provenir de Secrets Manager o del mecanismo cloud aprobado. El código de infraestructura de desarrollo ya referencia la clave de cifrado en Secrets Manager. `.env.local` solo se usa en desarrollo y pruebas locales.
- Amazon SES queda como alternativa futura. La implementación actual usa Nodemailer con el proveedor SMTP configurado.

### Semilla y respaldos

- `npm run seed` carga los datos de prueba en el tenant PostgreSQL ya aprovisionado.
- `npm run demo:seed` crea/provisiona el tenant `demo` y carga un fixture aislado en `negocio_demo`.
- `npm run backup -- <slug>` genera un respaldo por tenant con `pg_dump`.

## Dependencias añadidas

- `pg`
- `qrcode`

## Desarrollo local

La instalación local de Node.js y PostgreSQL y el archivo `.env.local` se usan
exclusivamente para desarrollo y pruebas. El
[inicio rápido del README](../README.md#inicio-rápido-para-desarrollo-local)
explica cómo preparar las bases y arrancar el proyecto desde WSL.

Configuración de referencia para `.env.local`, que debe quedar fuera de Git:

```env
NODE_ENV=development
TENANCY_MODE=AWS_MULTI_TENANT
TENANT_HOST_SUFFIX=localhost
CONTROL_DATABASE_URL=postgresql://postgres:CONTRASEÑA@localhost:5432/control_plane
TENANT_DATABASE_URLS_JSON={"cafeteria":"postgresql://postgres:CONTRASEÑA@localhost:5432/negocio_001"}
PG_SSL=false
PG_POOL_MAX=10
SESSION_SECRET=una-clave-local-de-al-menos-32-caracteres
```

Para pruebas locales por subdominio puede ser necesario configurar entradas en el archivo `hosts`, por ejemplo:

```text
127.0.0.1 cafeteria.localhost
```

No guardar contraseñas reales en este documento.

## Pendiente de realizar

### Preparación de producción y migración de datos

- Completar las validaciones cloud y la configuración de dominio, HTTPS y alarmas de la tabla.
- Migrar una copia de los datos del piloto, conciliar sus saldos y reportes históricos y definir el corte operativo.
- Validar respaldo y restauración por negocio en la infraestructura de destino antes del corte.
- Confirmar en una tarea ECS de prueba la salida al proveedor SMTP y la carga de secretos. Validar la recepción del PIN, el reporte de cierre con Excel y el comportamiento ante credenciales inválidas, timeout y reinicio del contenedor. [Casos de prueba de correo](PRUEBAS.md#10-notificaciones-automáticas-por-correo-electrónico)

### Dispositivos

- Verificar el inicio de sesión desde la pantalla de caja. Los casos E2E de autenticación POS ejercitan el flujo por API.
- Validar claves públicas durante el emparejamiento, no solo durante el login.

## Comandos de desarrollo y pruebas

```bash
npm run test:all
node --env-file=.env.local database/migraciones-control.js
node --env-file=.env.local database/provisionar-tenant.js cafeteria
npm run build
```

Para ejecutar las pruebas, configurar `POSTGRES_TEST_URL` con una base de
mantenimiento separada y un rol con permiso `CREATEDB`. La suite crea y elimina
sus bases temporales.

## Estado actual

- El runtime y las pruebas del repositorio usan PostgreSQL; no se mantiene una ruta operativa para el motor anterior.
- El tenant `demo` dispone de un flujo reproducible para demostraciones sin modificar `cafeteria`.
- La validación ejecutable se mantiene en [docs/PRUEBAS.md](PRUEBAS.md). Las salidas completas de las ejecuciones no se versionan como documentación permanente.
