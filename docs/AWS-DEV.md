# Pruebas en AWS dev

Ejecuta los comandos desde la raíz del repositorio en WSL.
Los scripts de despliegue usan `AWS_PROFILE=jairo-admin` y comprueban que el ARN
activo sea `arn:aws:iam::195920580707:user/jairo-admin` antes de operar.
La región del proyecto es `us-east-2`.
Si hay credenciales AWS exportadas que podrían prevalecer sobre el perfil, los
scripts abortan sin usarlas mediante `deploy/lib/aws-guard.sh`.

| Qué quiero hacer | Comando |
| --- | --- |
| Encender | `bash deploy/aws-dev.sh up` |
| Apagar | `bash deploy/aws-dev.sh down` |
| Ver estado, imagen, CPU, memoria y `PG_POOL_MAX` de ECS | `bash deploy/aws-dev.sh status` |
| Ver logs de los últimos 15 minutos | `bash deploy/aws-dev.sh logs` |
| Crear un tenant nuevo | `bash deploy/aws-dev.sh bootstrap panaderia "Panadería Central"` |
| Respaldar un tenant en S3 | `bash deploy/aws-dev.sh backup cafeteria` |
| Respaldar todas las bases operativas | `bash deploy/aws-dev.sh backup --all` |
| Migrar el esquema común de todos los negocios | `bash deploy/aws-dev.sh migrate --all` |
| Comprobar el bucket S3 | `bash deploy/aws-dev.sh backup-storage status` |
| Revisar la auditoría de objetos S3 sin desplegar | `bash deploy/aws-dev.sh backup-audit synth` |

`up --version X.Y.Z` despliega una versión específica. `down --yes` omite la confirmación de CDK. `logs 30` muestra los últimos 30 minutos. Pasa estas opciones después del subcomando correspondiente.

## Un día de pruebas

La definición CDK reserva 0,25 vCPU y 512 MiB para la tarea web, compartidos entre la aplicación y el túnel cuando está habilitado. Las tareas puntuales de migración y respaldo usan 0,5 vCPU y 1024 MiB. Consulta el tamaño desplegado con `bash deploy/aws-dev.sh status`.

1. Ejecuta `bash deploy/aws-dev.sh up`.
2. Con el túnel configurado, abre `https://cafeteria.admicash.com`. Si una
   entrada en `hosts` de Windows interfiere con el dominio, retírala para usar
   el DNS público. En un entorno sin túnel, `up` muestra la URL `pos.test` y el
   comando de PowerShell para resolverla hacia el ALB.
3. Al terminar, ejecuta `bash deploy/aws-dev.sh down`.

Los tags de ECR son inmutables. Si cambia el código o el `Dockerfile`, sube la versión en `package.json` antes de ejecutar `up`. La imagen de ejecución usa Alpine y las tareas de ECS invocan los scripts con `node` directamente. Los comandos con `npm` se ejecutan desde WSL.

El servicio de desarrollo configura `PG_POOL_MAX=3` por base operativa. El
pool de `control_plane` admite hasta cinco conexiones por proceso. El comando
`up` despliega exclusivamente el stack ECS sobre los stacks de red y base de
datos ya aprovisionados. Su tarea puede leer secretos bajo
`programa-cajas/dev/tenants/`.
Antes de desplegar este cambio, el secreto de aplicación `programa-cajas/dev/app` en Secrets Manager debe incluir `SMTP_ENCRYPTION_KEY`:
una clave de 32 bytes en 64 caracteres hexadecimales o base64, obligatoria para
guardar y enviar correo SMTP configurado en la base operativa.
El secreto antiguo `programa-cajas/dev/migrations/cafeteria` puede quedar
retenido de despliegues previos; la tarea general ya no lo utiliza.

El stack de base de datos de desarrollo declara **7 días de retención** para
`programa-cajas-dev-db` aun cuando se omita `RDS_BACKUP_RETENTION_DAYS`.
Desplegar una plantilla anterior que declare 1 día puede reducir la retención
efectiva y acortar la ventana restaurable. Antes de reconciliar el stack,
revisa el drift y una vista previa `REVERT_DRIFT`, incluida la posible
recreación de RDS y los cambios en la asociación del secreto.

`backup` usa una tarea puntual de ECS y respalda `cafeteria` si omites el slug.
Requiere RDS disponible, el bucket de dev y una imagen con el cliente PostgreSQL
y los scripts de respaldo y restauración. La tarea muestra el código de salida
y los resultados por tenant. El stack de S3 se administra por separado con
`backup-storage`. Consulta el [procedimiento de respaldo, retención y restauración](RESPALDOS_S3.md).
En AWS dev, el respaldo usa una conexión de mantenimiento de RDS inyectada
solo en esa tarea, después de confirmar que la URL de aplicación apunta a la
misma base. Esto permite respaldar tablas cuyo permiso de lectura falta en un
rol operativo; el servicio web no recibe esas credenciales.

### Imagen y permisos del ensayo de recuperación

Con la aplicación en `v3.13.3` se mantiene el restaurador publicado
`restore-3.13.3-1bf13a491f4e` mientras no se seleccione otra imagen.
La candidata `restore-3.13.3-r2` se probó solo en local. En WSL, ejecuta
`bash deploy/push-ecr.sh --prepare-restore` con la base local v3.13.3.
Comprueba su identificador, construye únicamente los cambios de mantenimiento,
compara las seis fuentes con su SHA-256 dentro del contenedor y carga los
módulos. Conserva el digest ensayado y compara el publicado antes de usarlo.

Una intervención autorizada en destino debe publicar la candidata mediante
`bash deploy/push-ecr.sh restore-3.13.3-r2` y revisar el plan de CloudFormation
con `RECOVERY_IMAGE_TAG=restore-3.13.3-r2` (contexto CDK `recoveryImageTag`).
La selección sustituye las definiciones de respaldo, restauración y migración
y añade una tarea puntual de control con rol propio. Verifica que la web, RDS,
los secretos y las rutas de red se mantengan. Conserva esa selección en los
despliegues posteriores mientras se necesite la tarea central. Al cambiar de
versión comprueba los validadores y selecciona la nueva imagen de mantenimiento.
Quitar la selección retira la tarea central del plan. Para revertir, revisa
el plan con la plantilla anterior y comprueba que las herramientas aún puedan
leer las copias nuevas. No borres la imagen compatible durante la transición.

El contexto CDK `restorePair` se configura con `RESTORE_PAIR=actual` por
defecto. Habilita los dos sentidos entre `cafeteria` y `tresaromas`.
Para un entorno histórico, `RESTORE_PAIR=historica` selecciona la pareja de
`cafeteria` y `verificacion-rds` con sus referencias anteriores. Sustituye
`RESTORE_PROBE_SECRET_NAME` por esta selección cerrada. El cambio de pareja
requiere revisar la política y desplegarla con autorización. Pasar `--probe`
solo elige la sonda de una ejecución, sin conceder permisos. Consulta el
[ensayo aislado](RESPALDOS_S3.md#ensayo-aislado-de-restauración) antes de usar
`backup-restore`. Evita `up` para actualizar solo el restaurador, ya que
también reconcilia la aplicación.

### Auditoría de respaldos

La auditoría de operaciones sobre los respaldos se prepara en el stack separado
`ProgramaCajasBackupAuditDev`. `backup-audit synth` sintetiza solo ese stack;
`backup-audit diff` compara contra AWS sin crear un change set. Consulta el
[alcance, costo y procedimiento de verificación](RESPALDOS_S3.md#auditoría-de-objetos).

### Servicio web y migraciones

Si ECS está pausado con cero tareas, `up` arranca RDS y reanuda el servicio.
El ALB conserva su costo mientras siga provisionado. Con el túnel validado,
usa `AWS_DEV_ALB_MODE=disabled bash deploy/aws-dev.sh up --version 3.9.2`
para retirar el ALB y su target group del stack ECS, previa autorización.
El modo predeterminado (`auto`) conserva la configuración de un stack
existente y usa solo el túnel al crear un stack nuevo con el secreto de
Cloudflare disponible. Usa `AWS_DEV_ALB_MODE=enabled` para volver a
aprovisionar el ALB si se necesita acceso directo de desarrollo.

Si el rol del secreto del tenant tiene permisos de datos, ejecuta el
bootstrap en un ejecutor con `TENANT_MIGRATION_DATABASE_URL` inyectada desde
Secrets Manager. La URL debe apuntar a la misma base que el secreto del tenant
y usar el rol que posee los objetos. El comando `npm run bootstrap:tenant -- <slug>`
aplica las migraciones con ese rol y valida también la conexión de aplicación.

`migrate --all` primero respalda en S3 las bases de negocios activos,
suspendidos o con versión previa. El respaldo y la migración usan el mismo
[criterio de selección](RESPALDOS_S3.md#ejecutar-y-comprobar-los-respaldos).
Se omiten los negocios archivados cuya base ya no existe en el clúster.
Si falla un respaldo o el inventario está vacío, no migra ninguna base.
Después, una tarea ECS recorre el mismo registro, exige un respaldo confirmado
en esta ejecución y aplica las migraciones pendientes a cada base. Comprueba
el historial de esquema y los permisos de la aplicación antes de actualizar
`control_tenants.schema_version`. Conserva el estado activo, suspendido o
archivado de cada negocio. Si falla una base, detiene el recorrido y permite
reintentar sin repetir migraciones ya registradas. `migrate <slug>` también
respalda todas las bases antes de modificar solo el negocio indicado.
Las credenciales maestras de RDS se inyectan solo en esta tarea puntual; el
servicio web no las recibe. `up` despliega el código, pero la migración se
inicia explícitamente con `migrate --all`. Las correcciones contables v10
pertenecen a la base común y se aplican a cualquier negocio, sin excepción
para `cafeteria`. Consulta la [guía de v10](CONTABILIDAD_B_V10.md) para
comprobaciones y recuperación.

Consulta el [registro de verificación de RDS y ECS](EVIDENCIA_RDS_ECS_DEV.md)
para ver las pruebas por tenant y los datos de reversión.

El respaldo automático de `migrate` corresponde al esquema **previo**.
Para ensayar la nueva versión tras una migración, confirma el historial y
genera otro respaldo autorizado. Registra los [datos del corte](RESPALDOS_S3.md#ensayo-aislado-de-restauración)
de ambos archivos por separado.

## Costos aproximados

- ALB y Fargate cuestan del orden de **$2 USD al día** encendidos. El total varía con el uso. [Precios de Elastic Load Balancing](https://aws.amazon.com/elasticloadbalancing/pricing/) · [Precios de Fargate](https://aws.amazon.com/fargate/pricing/)
- RDS detenida deja de cobrar por la instancia y conserva cargos de almacenamiento y copias de seguridad. Se enciende automáticamente después de **7 días**. [Instancias RDS detenidas](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html)

## Cuando haya dominio

Cloudflare servirá HTTPS para los subdominios de `admicash.com`. `cloudflared` se conectará a
Cloudflare desde ECS y enviará las peticiones a Next.js por loopback. Los
[egresos de la tarea](RED_AWS_VPC_SUBREDES_SG.md#egreso-de-la-tarea-ecs)
incluyen TCP/UDP `7844` para el túnel.

### Crear el túnel y el secreto

1. En Cloudflare, abre **Networking → Tunnels → Create Tunnel**, crea un
   túnel administrado remotamente y elige Docker para localizar el token de
   instalación. El comando que muestra la consola contiene la credencial.
   [Crear un túnel](https://developers.cloudflare.com/tunnel/get-started/)
2. En Secrets Manager, en `us-east-2`, crea un secreto de tipo **Other type
   of secret** con la vista **Plaintext** y la clave administrada
   `aws/secretsmanager`. Guárdalo como `programa-cajas/dev/cloudflared-token`.
   El valor debe ser únicamente el token como texto plano, sin JSON,
   comillas ni saltos de línea. Transfiere el valor entre las consolas y
   mantenlo fuera de la terminal, el repositorio y los logs.
3. En un despliegue futuro autorizado, `up` consulta `DescribeSecret` y
   pasa a CDK el ARN completo del secreto si existe. Si Secrets Manager
   devuelve `ResourceNotFoundException`, usa la definición con solo
   `App`. Los demás errores de consulta interrumpen `up`.

### Publicar los subdominios

1. Activa la zona en Cloudflare y comprueba que el certificado del borde
   cubre `*.admicash.com`.
2. En el túnel, agrega una ruta **Published application** con hostname
   `*.admicash.com` y servicio `http://localhost:3000`. Deja vacío **HTTP Host
   Header** para que Next.js reciba el `Host` original y resuelva el tenant.
   [Rutas publicadas](https://developers.cloudflare.com/tunnel/concepts/routing/) · [Parámetros de origen](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)
3. En DNS, comprueba o crea el CNAME comodín `*.admicash.com` hacia
   `<UUID-del-túnel>.cfargotunnel.com` en modo **Proxied**.
   [Registros DNS comodín](https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/)
4. Al encontrar el secreto del túnel, `up` configura `TENANT_HOST_SUFFIX` con
   `admicash.com` y `ALLOWED_ORIGINS` con `admicash.com,*.admicash.com`. Si se
   configura `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, conserva el mismo valor en
   todas las instancias.

### Rotar o revocar el token

- Para una rotación programada, selecciona **Rotate token** en el túnel,
  actualiza el secreto existente con el nuevo valor y fuerza una nueva
  implementación del servicio ECS desde su consola. Las tareas nuevas
  reciben `AWSCURRENT` al iniciar. Comprueba que el conector nuevo se
  registre y que las tareas anteriores terminen.
  [Rotación en Cloudflare](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/) · [Inyección de secretos en ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)
- Si el token se compromete, rota de inmediato y fuerza la desconexión de
  los conectores existentes mediante la operación **Clean up Cloudflare
  Tunnel connections**. La rotación invalida el token anterior para
  conexiones nuevas. La desconexión revoca las sesiones activas, con
  posible interrupción hasta que las tareas ECS arranquen con el secreto
  actualizado. [Desconexión de conectores](https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/subresources/connections/methods/delete/)

### Validar antes de retirar el ALB

- [ ] En ECS, comprueba `App` en estado `HEALTHY`. Su chequeo ejecuta
  `GET http://127.0.0.1:3000/api/health` desde el contenedor. Desde fuera de AWS,
  ejecuta `curl -fsS -w '\nHTTP %{http_code}\n' https://cafeteria.admicash.com/api/health`
  y verifica HTTP 200 y `{"status":"ok"}`.
- [ ] Inicia sesión por HTTPS en `cafeteria.admicash.com` y en un segundo
  tenant activo, por ejemplo `panaderia.admicash.com`. Comprueba que cada
  sesión acceda a los datos de su tenant y que la cookie lleve `Secure`.
  Cloudflare comunica el HTTPS del navegador mediante `X-Forwarded-Proto`,
  que lee `server/lib/sesion.js`.
  [Cabeceras HTTP de Cloudflare](https://developers.cloudflare.com/fundamentals/reference/http-headers/)
- [ ] En una ventana de pruebas, reemplaza la tarea desde el servicio ECS
  y mide el tiempo hasta que el conector de la tarea nueva aparezca activo
  en Cloudflare y se recupere `/api/health` por HTTPS.
- [ ] Correlaciona los estados de `App` y `Cloudflared` en ECS, el estado del
  conector en Cloudflare y los streams `app/App/<task-id>` y
  `cloudflared/Cloudflared/<task-id>` en CloudWatch. Si `App` está saludable
  pero el conector está desconectado o Cloudflare devuelve 1033, revisa
  arranque, token, egreso y DNS. Si el conector está activo y Cloudflare
  devuelve 502 por fallo de origen, revisa el HTTP local y la URL de la ruta.
  [Diagnóstico de Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/troubleshooting/)
- [ ] Registra costos de Fargate, ALB, IPv4 pública, logs, transferencia y
  Cloudflare según el plan. Compara latencia p50/p95 con la ruta ALB desde
  los mismos clientes. Mide memoria y CPU de la tarea y de los contenedores
  bajo carga, usando Container Insights si está habilitado. Revisa margen
  frente a 1024 MiB y eventos de reinicio o falta de memoria.
- [ ] Comprueba `bootstrap` con la revisión de tarea que incluye el conector.
  Comprueba también el código de salida de `backup --all`, que usa su propia
  definición de tarea.
- [ ] Retira el ALB en un cambio posterior únicamente tras validar el túnel
  y confirmar que el ALB carece de tráfico de clientes durante el periodo
  de observación. Revisa `RequestCount` del ALB y sus consumidores antes
  de preparar el cambio.
- [ ] Antes de configurar `CLIENT_IP_HEADER=cf-connecting-ip`, confirma que
  el ALB ya fue retirado o que su Security Group bloquea todo tráfico de
  clientes. Valida por el túnel que el login y las consultas públicas de
  caja reciben la IP esperada de Cloudflare.

### IP del cliente en el login y las consultas públicas de caja

Con `TRUST_PROXY=true`, `CLIENT_IP_HEADER` define la única cabecera que se
lee para obtener la IP del cliente.

| Valor | IP utilizada |
| --- | --- |
| `x-forwarded-for` (predeterminado si la variable está ausente) | Última entrada de `X-Forwarded-For`, que añade el ALB. |
| `cf-connecting-ip` | Dirección de `CF-Connecting-IP` enviada por Cloudflare. |
| `x-real-ip` | Dirección de `X-Real-IP` escrita por el proxy de confianza. |

Si falta la cabecera seleccionada o su valor no contiene una IP válida en
la posición esperada, se usa `default`. Un valor de `CLIENT_IP_HEADER`
desconocido también usa `default` y genera un aviso una sola vez. El límite
de login por cuenta sigue activo.

Mantén `x-forwarded-for` como valor predeterminado mientras el ALB acepte
tráfico de clientes, incluso durante las pruebas del túnel. Si ambas rutas
están activas, una petición directa al ALB puede falsear `CF-Connecting-IP`.
Configura `CLIENT_IP_HEADER=cf-connecting-ip` solo tras retirar el ALB o
bloquear todo tráfico de clientes en su Security Group.
[Cabeceras HTTP de Cloudflare](https://developers.cloudflare.com/fundamentals/reference/http-headers/)
