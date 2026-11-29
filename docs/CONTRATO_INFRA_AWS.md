# Contrato de colaboración para infraestructura AWS

Este documento define cómo trabajar en paralelo sin romper la integración entre
la red AWS, PostgreSQL y la aplicación.

La topología objetivo se describe en
[RED_AWS_VPC_SUBREDES_SG.md](RED_AWS_VPC_SUBREDES_SG.md). Este contrato detalla
las interfaces CDK de desarrollo en `us-east-2` y la entrada pública aprobada.
El [estado de migración](ESTADO_MIGRACION_CLOUD.md) registra el despliegue
reportado y las verificaciones pendientes.

## Reglas de Git

- `main` es la rama protegida de integración; no se trabaja directamente allí.
- Cada tarea usa una rama propia, por ejemplo:
  - `codex/infra-network`
  - `feat/infra-rds`
- Cada rama parte de un `main` actualizado.
- No subir `.env`, contraseñas, tokens, certificados privados ni secretos de AWS.
- Un commit debe representar un cambio comprensible y verificable.
- Antes de fusionar, actualizar la rama con el estado actual de `main` y resolver
  conflictos en la rama de trabajo.
- Solo se fusiona después de revisar el diff y ejecutar la validación indicada en
  la tarjeta de Trello.

## Orden de integración

1. `ProgramaCajasNetworkDev` expone la VPC y los grupos de seguridad que
   consumen los stacks de RDS y ECS.
2. `ProgramaCajasDatabaseDev` define RDS y su secreto maestro.
3. `ProgramaCajasEcsDev` consume la red y declara una dependencia de orden
   sobre `ProgramaCajasDatabaseDev`. La aplicación obtiene `CONTROL_DATABASE_URL`
   de su secreto externo y resuelve cada base operativa con el secreto del
   tenant. La dependencia CDK ordena los stacks. El aprovisionamiento y las
   migraciones de las bases se ejecutan por separado.
4. La entrada pública aprobada es Cloudflare DNS → Cloudflare Tunnel →
   `cloudflared` en la tarea ECS → Next.js. La configuración del conector,
   el túnel y el dominio corresponde al corte público.

Quedan por integrar respaldos lógicos por tenant en S3 y alarmas operativas.
Los cambios en interfaces compartidas se coordinan antes de modificar los
stacks que las consumen.

## Contrato Red AWS -> RDS

El stack de red define:

- Región seleccionada: `us-east-2`.
- VPC `programa-cajas-dev`, CIDR `10.42.0.0/16`, con dos Availability Zones.
- Subredes privadas aisladas `database`, una por Availability Zone, con máscara
  `/24`; no tienen ruta de salida a Internet y son las únicas subredes que el
  stack de RDS debe consumir.
- Security Group de la aplicación: `programa-cajas-dev-app`.
- Security Group de RDS: `programa-cajas-dev-db`.
- La única entrada al Security Group de RDS es TCP `5432` desde el Security
  Group de la aplicación; no se permite CIDR público.
- Outputs estables del stack de red:

  | Output | Uso por el stack de RDS |
  | --- | --- |
  | `VpcId` | Identificar la VPC compartida |
  | `DatabaseSubnetIds` | Seleccionar las subredes privadas aisladas |
  | `ApplicationSecurityGroupId` | Referencia del origen permitido |
  | `DatabaseSecurityGroupId` | Asociar el SG a la instancia PostgreSQL |
  | `EcsSecurityGroupId` | SG de las tareas ECS; actualmente es el SG de aplicación |
  | `LoadBalancerSecurityGroupId` | SG del ALB público de desarrollo |

El `DatabaseStack` consume referencias CDK (`vpc` y
`databaseSecurityGroup`) producidas por `NetworkStack`; no recrea la VPC, las
subredes ni las reglas de seguridad.

El stack de RDS mantiene el contrato de red y define:

- PostgreSQL 16.13 en una instancia `db.t4g.micro` Single-AZ de acceso
  privado, con almacenamiento GP3 cifrado de 20 GiB y máximo de 50 GiB.
- Base inicial `control_plane`, protección contra eliminación y snapshot
  al retirar el recurso.
- Backups automáticos con retención predeterminada de un día, configurable
  con `RDS_BACKUP_RETENTION_DAYS`.
- El parámetro `rds.force_ssl=1` rechaza conexiones PostgreSQL sin TLS. La
  validación operativa usa `scripts/verify-rds-ssl.js` con el bundle CA de RDS
  y comprueba `pg_stat_ssl` en `control_plane` y `negocio_cafeteria`.
- RDS crea `control_plane` como base inicial. Después de que la instancia esté
  disponible, `scripts/provision-rds-databases.js` crea de forma idempotente
  `negocio_cafeteria` usando el secreto generado por RDS; luego se ejecutan las
  migraciones del control plane y del tenant.
- Secreto maestro generado `programa-cajas/dev/rds-master` y outputs
  `DatabaseEndpoint`, `DatabasePort` y `MasterSecretArn`.

## Contrato de ECS Fargate

- `ProgramaCajasEcsDev` está instanciado en `infra/bin/app.js`. La tarea
  Fargate usa 512 unidades de CPU (0,5 vCPU) y 1024 MiB de memoria.
- Para sintetizar la aplicación CDK, proporcionar `allowedCidr` en formato
  CIDR IPv4 y los valores de contexto `imageTag`, `appSecretArn`,
  `tenantHostSuffix` y `allowedOrigins`. `imageTag` debe identificar una
  imagen del repositorio externo `programa-cajas` y ser distinto de
  `latest`.
- El stack importa por nombre el repositorio ECR `programa-cajas`. La
  [política de ciclo de vida vigente](../deploy/ecr-lifecycle-policy.json)
  elimina imágenes sin etiqueta después de siete días y conserva, en
  conjunto, las diez imágenes más recientes con etiquetas que empiezan
  por `v`, `commit-` o `build-`.
- `appSecretArn` identifica el secreto externo del que ECS inyecta la
  configuración sensible. El parámetro de CloudFormation
  `TenantSecretPrefix` delimita el permiso `secretsmanager:GetSecretValue`
  del rol de tarea para leer secretos de tenant.
- El stack expone `ClusterName`, `ServiceName`, `AlbDnsName` y
  `LogGroupName`. El contenedor configura `awslogs` para enviar su salida
  a `/ecs/programa-cajas-dev`, con retención de dos semanas (14 días) y
  `removalPolicy: DESTROY`. Al destruir el stack, se elimina el grupo y
  se pierden sus logs.
## Dependencias del ALB de desarrollo

La definición existente conserva los identificadores CDK `Alb`, `Http` y
`AppTargets`. El listener HTTP en `80` acepta tráfico desde `allowedCidr` y
reenvía a Next.js en `3000`. El target group consulta `/api/health`. El grupo
de seguridad del ALB incluye reglas para `443`.

El 28 de noviembre de 2026, CloudFormation registró
`ProgramaCajasEcsDev` en `DELETE_COMPLETE` en `us-east-2`. La última
plantilla confirma los identificadores lógicos `Alb16C2F182`,
`AlbHttp7966E42E` y `AlbHttpAppTargetsGroup3E862183`. El inventario de la
Región no mostró un ALB activo y la exportación automática del grupo de
seguridad del ALB carecía de consumidores.

- ECS importa de la red el ID de la VPC, las subredes públicas y los grupos de
  seguridad de aplicación y del ALB. La red permite ALB → ECS en `3000` y
  ECS → RDS en `5432`. Las tareas usan IP pública para salida en la VPC sin NAT.
- `deploy/aws-dev.sh` consume `AlbDnsName`, `ClusterName` y `ServiceName`,
  y resuelve el ALB para el acceso de desarrollo por `cafeteria.pos.test`
  mediante un archivo `hosts`.
- Al preparar el corte, retirar la asociación del servicio al target group,
  el listener y el ALB, y coordinar el retiro de `AlbDnsName`, las reglas y
  exportaciones de red asociadas y la dependencia del script de desarrollo.
  Revisar los consumidores de cada exportación de CloudFormation antes de
  eliminarla.

## Entrada pública con Cloudflare Tunnel

Cloudflare DNS publica los subdominios de tenant a través de Cloudflare Tunnel.
`cloudflared` se ejecutará junto a Next.js en la misma tarea Fargate y
reenviará a `http://127.0.0.1:3000`. Configurar el origen para preservar el
encabezado `Host` del subdominio. La conexión saliente del conector permite
cerrar el ingreso al puerto de aplicación al retirar el ALB.

Para el corte público, guardar el token en Secrets Manager e inyectarlo solo
en `cloudflared`. Validar su egreso por `7844` (TCP/UDP), su reconexión y
disponibilidad, `/api/health` desde Cloudflare, el inicio de sesión, el rechazo
de hosts ajenos y la resolución del tenant. Actualizar `tenantHostSuffix` y
`allowedOrigins` con el dominio aprobado. Medir el uso de recursos de la
tarea con ambos contenedores. [Configuración de Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/configuration/)

## Límites de archivos

Como regla inicial, cada responsable modifica solo su zona:

- Red AWS: `infra/lib/network-stack.*`, configuración de VPC y documentación de
  outputs.
- RDS PostgreSQL: `infra/lib/database-stack.*`, configuración de RDS y
  documentación de conexión.
- Aplicación: archivos de Docker/ECS y runtime.
- Contratos compartidos: se modifican mediante una tarjeta de Trello y revisión
  de ambos responsables.

Si una tarea necesita tocar la zona del otro responsable, primero se documenta
la razón en Trello y se acuerda el cambio antes de editar.

## Entrega obligatoria de cada rama

Antes de abrir una solicitud de integración, dejar en la tarjeta de Trello:

1. Objetivo cumplido.
2. Archivos creados o modificados.
3. Comandos ejecutados y resultado.
4. Outputs, nombres o interfaces que otro stack debe consumir.
5. Variables de entorno nuevas, sin valores sensibles.
6. Riesgos, decisiones pendientes y pasos para probarlo.

## Actualización obligatoria antes del PR

Cada responsable debe actualizar su rama de trabajo antes de abrir el PR:

```bash
git fetch origin
git merge origin/main
git status
git diff --check
```

Si `git merge` informa conflictos, deben resolverse y validarse en la rama de
trabajo. Antes de solicitar la fusión, revisar `git diff origin/main...HEAD` y
ejecutar `npm run cdk:synth`; no se debe resolver un conflicto directamente en
`main`.

## Uso de asistentes de IA distintos

Cada asistente debe recibir:

- Este documento.
- La tarjeta específica de Trello.
- La lista cerrada de archivos que puede modificar.
- El criterio de terminado.

El asistente no debe cambiar arquitectura, nombres de outputs, Región o permisos
sin registrar la decisión en la tarjeta y actualizar este contrato.

## Validación mínima

Antes de fusionar infraestructura, ejecutar desde WSL con el contexto CDK
documentado arriba y con el perfil del proyecto autenticado en `us-east-2`.

```bash
npm run cdk:synth -- -c allowedCidr="$ALLOWED_CIDR" -c imageTag="$IMAGE_TAG" -c appSecretArn="$APP_SECRET_ARN" -c tenantHostSuffix=pos.test -c 'allowedOrigins=pos.test,*.pos.test'
npm run cdk:diff -- ProgramaCajasEcsDev --app cdk.out --method=template --fail-on=never
```

Los despliegues se realizan desde `main` en `us-east-2` después de ejecutar y
revisar `cdk synth --strict` y `cdk diff`, revisar el presupuesto AWS y obtener
autorización explícita. Esto incluye `deploy/aws-dev.sh up`.
Después de un despliegue autorizado, registrar el estado observado en AWS y
los resultados de las comprobaciones operativas.
