# Contrato de colaboración para infraestructura AWS

Este documento define cómo trabajar en paralelo sin romper la integración entre
la red AWS, PostgreSQL y la aplicación.

La topología objetivo se describe en
[RED_AWS_VPC_SUBREDES_SG.md](RED_AWS_VPC_SUBREDES_SG.md). Este contrato detalla
las interfaces que ya están en `main` para desarrollo en `us-east-2`.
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
3. `ProgramaCajasEcsDev` define ECS Fargate, el ALB por HTTP, el grupo de
   logs y los permisos de lectura para secretos de tenant. Consume un repositorio
   ECR y un secreto de aplicación aprovisionados fuera de estos stacks.

Quedan por integrar respaldos lógicos por tenant en S3, alarmas operativas,
dominio comercial, certificado ACM y listener HTTPS. Los cambios en interfaces
compartidas se coordinan antes de modificar los stacks que las consumen.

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

## Contrato de ECS Fargate y ALB

- `ProgramaCajasEcsDev` se despliega con `deploy/aws-dev.sh up`. La tarea
  Fargate usa 512 unidades de CPU (0,5 vCPU) y 1024 MiB de memoria.
- ECS y ALB consumen la VPC y sus grupos de seguridad del stack de red.
  El ALB y las tareas Fargate usan subredes públicas. Las tareas tienen IP
  pública y solo reciben tráfico en `3000` desde el grupo del ALB.
- El listener de desarrollo usa HTTP `80` desde `allowedCidr` y reenvía
  a ECS en `3000`. El contenedor y el grupo de destinos verifican
  `/api/health`. La regla de entrada para `443` prepara el grupo de
  seguridad para un futuro listener HTTPS.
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
- El flujo de desarrollo usa `cafeteria.pos.test` mediante el archivo
  `hosts`. La integración comercial debe configurar DNS, ACM y HTTPS,
  actualizar `tenantHostSuffix` y `allowedOrigins` y validar el acceso por
  subdominio.

## Evaluación de Cloudflare Tunnel en ECS

**Decisión aplazada.** El túnel histórico instalado en la computadora del
cliente queda retirado. La alternativa consiste en probar `cloudflared`
como contenedor auxiliar de la tarea ECS Fargate, operado por el equipo en
AWS. La definición actual de CDK incluye el ALB como entrada de desarrollo.
El ALB sigue vigente mientras falten resultados y durante cualquier prueba.

| Criterio | Evidencia requerida |
| --- | --- |
| Host y tenant | Verificar de extremo a extremo que el encabezado HTTP `Host` llega intacto a [`tenant-context.js`](../server/tenancy/tenant-context.js) y que el subdominio resuelve al tenant esperado. Comprobar también el rechazo de hosts fuera del sufijo configurado. |
| Token | Guardar el token del túnel en Secrets Manager e inyectarlo solo en `cloudflared` mediante la definición de tarea. Verificar permisos limitados a ese secreto y que el valor quede fuera del repositorio, la imagen y los logs. |
| Reconexión automática | Interrumpir el egreso temporalmente y reemplazar una tarea. Medir cuánto tarda en recuperarse el tráfico y comprobar que el conector vuelve a establecer el túnel sin intervención manual. |
| Health check | Verificar por separado la salud del conector y la respuesta de `/api/health` a través del túnel. Comprobar que se detecta una caída del conector aunque Next.js siga sano. |
| Rollback al ALB | Mantener disponible la ruta por ALB durante la prueba. Ensayar la reversión del tráfico de prueba, incluidos los cambios de DNS que apliquen, y comprobar el login y la resolución del tenant por el ALB. Registrar el tiempo de recuperación. |
| Costo real | Comparar el costo observado del ALB con el de la prueba y estimar el costo recurrente de cada ruta para una carga equivalente. Incluir Fargate, direccionamiento y egreso, transferencia, logs y cargos de Cloudflare que apliquen. |
| Dependencia de Cloudflare | Registrar quién operaría el túnel y el DNS, cómo afectaría una interrupción del proveedor al acceso web y en qué condiciones sería viable el retorno al ALB. |
| Consumo de memoria | Medir la memoria de `cloudflared` y de la tarea completa en reposo y bajo carga. Comprobar el margen respecto de los 1024 MiB definidos hoy y el impacto de un eventual aumento de tamaño. |
| IP pública y egreso | La tarea actual usa subredes públicas e IP pública en una VPC sin NAT. Verificar si esa salida sirve para la prueba y qué ruta de egreso sería necesaria para operar sin IP pública, incluido el acceso a Cloudflare y a los servicios AWS que requiere la tarea. Registrar costo y efecto sobre la red. |

La documentación de Cloudflare detalla el egreso requerido y la opción
`httpHostHeader`, que puede sobrescribir el encabezado del origen.
[Configuración de Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/configuration/)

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
documentado arriba:

```bash
cdk synth --strict
cdk diff
```

Los despliegues se realizan desde `main` en `us-east-2` después de ejecutar y
revisar `cdk synth --strict` y `cdk diff`, revisar el presupuesto AWS y obtener
autorización explícita. Esto incluye `deploy/aws-dev.sh up`.
Después de un despliegue autorizado, registrar el estado observado en AWS y
los resultados de las comprobaciones operativas.
