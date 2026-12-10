# Plan de despliegue AWS

**Estado:** este plan conserva decisiones y tareas de diseño. Para hechos
verificados y el apagado de AWS dev tras la v10, consulta
[ESTADO_MIGRACION_CLOUD.md](ESTADO_MIGRACION_CLOUD.md). La aplicación y sus
migraciones operativas son comunes a todos los negocios; `cafeteria` es un caso
de prueba y cada negocio conserva una base de datos propia.

El modelo comercial, los beneficios preliminares de cada plan y el proceso de
trabajo del equipo están documentados en
[MODELO_NEGOCIO_Y_PLANES.md](MODELO_NEGOCIO_Y_PLANES.md). La integración entre
ramas y stacks debe seguir [CONTRATO_INFRA_AWS.md](CONTRATO_INFRA_AWS.md).

El plan mantiene la Región `us-east-2`. El
[estado de migración](ESTADO_MIGRACION_CLOUD.md#estado-de-la-infraestructura-aws-en-us-east-2)
registra el código de desarrollo integrado en `main`, el despliegue reportado
y las comprobaciones pendientes.

## Decisión inicial

La primera edición será cloud y compartirá una aplicación Next.js entre varios
negocios. El entorno inicial usará una instancia RDS PostgreSQL privada compartida por
`control_plane` y las bases operativas independientes de cada tenant.

```text
Usuarios
   |
   v
Cloudflare DNS → Cloudflare Tunnel
   |
   v
ECS Fargate (cloudflared → Next.js)
   |                  |
   v                  v
RDS PostgreSQL     Secrets Manager
   |
   +--> control_plane
   +--> negocio_cafeteria
   +--> negocio_<tenant>

Backups por negocio ------> S3 privado y versionado (verificado en AWS dev)
CloudWatch Logs ----------> logs de ECS (definidos en CDK)
```

## Entrada web

La entrada pública aprobada es Cloudflare DNS → Cloudflare Tunnel →
`cloudflared` en ECS → Next.js. El conector se ejecutará en la tarea Fargate,
bajo operación del equipo. El CDK de esta fase conserva la ruta de desarrollo
por ALB y deja la configuración pública para la fase de dominio. El
[contrato de infraestructura](CONTRATO_INFRA_AWS.md#dependencias-del-alb-de-desarrollo)
registra las dependencias del ALB que deben revisarse para el corte.

## Fases

### Fase 0: controles de costo

- Confirmar si existe un presupuesto mensual de AWS con alerta por correo y
  configurarlo si falta.
- Revisar créditos, cargos y recursos activos antes de autorizar un despliegue.

**Terminado cuando:** existe una alerta de presupuesto visible y llega una
notificación de prueba al correo elegido.

### Fase 1: infraestructura reproducible

La aplicación CDK compone tres stacks de desarrollo en `infra/bin/app.js`: red, RDS
y ECS. La red define la VPC, las subredes y los grupos de seguridad. RDS queda
en su propio stack con protección contra eliminación. La aplicación CDK usa
`us-east-2` por defecto y el stack ECS exige esa Región.

**Terminado cuando:** ECS queda versionado e instanciado con dependencias de
red y RDS, `npm run cdk:synth` genera las plantillas y el diff contra
CloudFormation en `us-east-2` carece de reemplazos inesperados. Esta fase
termina antes del despliegue y del corte de dominio.

Para la validación desde WSL, usar `npm run cdk:synth` y `npm run cdk:diff`
con los valores de contexto del
[contrato de ECS](CONTRATO_INFRA_AWS.md#contrato-de-ecs-fargate).
El diff del 28 de noviembre de 2026, en el proyecto de `us-east-2`, mostró
altas para ECS porque el stack anterior estaba en `DELETE_COMPLETE`. El
diff contra la última plantilla de ese stack devolvió cero diferencias.
La red activa coincide con su plantilla. En RDS, el diff estricto solo
mostró cambios en los metadatos CDK y en los acentos del output `SslMode`.

### Fase 2: PostgreSQL cloud de desarrollo

- CDK define la instancia privada Single-AZ, la base inicial `control_plane`,
  TLS obligatorio y backups automáticos.
- Confirmar la disponibilidad de RDS, el aprovisionamiento y registro de
  `cafeteria` y las migraciones de control y tenant.
- Verificar TLS con la CA de RDS y ejecutar una restauración de prueba.

**Terminado cuando:** `cafeteria` funciona en RDS y una restauración de prueba
abre una base independiente sin mezclar datos.

### Fase 3: secretos y backups por tenant

- ECS configura `TENANT_SECRETS_PROVIDER=aws`, inyecta campos del secreto
  externo de aplicación y limita la lectura de secretos de tenant por prefijo.
- Confirmar el secreto de aplicación, el secreto de cada tenant y su referencia
  en `control_tenants`. Validar la lectura desde una tarea ECS.
- Implementar los respaldos lógicos por tenant en S3 privado y versionado,
  con retención y cifrado.

**Terminado cuando:** la aplicación resuelve una conexión desde Secrets Manager
y puede restaurar el respaldo de `cafeteria` en una base temporal.

### Fase 4: ejecutar la aplicación

- `main` contiene el empaquetado Docker y el script de publicación en el
  repositorio ECR externo `programa-cajas`. Confirmar el repositorio y la
  imagen versionada que usará la tarea.
- CDK define el servicio ECS Fargate, el ALB de desarrollo por HTTP
  restringido por CIDR y el grupo de logs de CloudWatch.
- Confirmar tareas en ejecución, targets saludables y recepción de logs.

**Terminado cuando:** el ALB responde, el login funciona y las pruebas E2E
ejercitan el entorno cloud de desarrollo.

### Fase 5: dominio y lanzamiento piloto

- Registrar o conectar el dominio real.
- Configurar Cloudflare DNS y el túnel, e integrar `cloudflared` en ECS con
  su token en Secrets Manager y origen local en el puerto `3000`.
- Validar la preservación de `Host`, la reconexión del conector y la salud de
  Next.js a través del túnel. Coordinar el retiro de las dependencias del ALB.
- Probar `cafeteria.dominio-real` y la resolución por tenant.
- Activar backups, alertas, logs y procedimiento de restauración.
- Migrar datos del piloto solo después de una conciliación final.

**Terminado cuando:** el tenant piloto funciona con HTTPS y existe un rollback
documentado.

## Decisiones aplazadas

- RDS Multi-AZ: se evaluará después del piloto; no es necesario para el primer
  entorno de pruebas.
- RDS dedicado por negocio: será una opción del plan premium/crítico.
- IA, personalización visual avanzada y funciones de pago: después de estabilizar
  el flujo principal.
- Dominio: no se inventará ni se configurará `miapp.com`; ese nombre es solo un
  ejemplo.

## Regla de despliegue

Todo despliegue requiere ejecutar y revisar `cdk synth --strict` y `cdk diff`,
revisar el presupuesto, confirmar `us-east-2` en AWS Settings y contar con
autorización explícita. La regla también aplica a `deploy/aws-dev.sh up`,
que invoca `cdk deploy`. Los recursos con datos deben conservar la protección
contra eliminación accidental.
