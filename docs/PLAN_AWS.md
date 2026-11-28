# Plan de despliegue AWS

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
negocios. El entorno inicial usará un RDS PostgreSQL compartido, con una base
operativa independiente por tenant y una base de control separada. Esto mantiene
el aislamiento actual sin pagar una instancia RDS completa por negocio.

```text
Usuarios
   |
   v
ALB de desarrollo por HTTP / dominio comercial con HTTPS pendiente
   |
   v
ECS Fargate (Next.js + Node.js)
   |                  |
   v                  v
RDS PostgreSQL     Secrets Manager
   |
   +--> control_plane
   +--> negocio_cafeteria
   +--> negocio_<tenant>

Backups por tenant -------> S3 privado y versionado (pendiente)
CloudWatch Logs ----------> logs de ECS (definidos en CDK)
```

## Entrada web

- **Túnel local histórico retirado.** El conector instalado en la computadora
  del cliente queda fuera de la operación del producto.
- **ALB vigente.** `main` define el acceso de desarrollo por HTTP restringido
  por CIDR. El ALB sigue siendo la ruta vigente mientras la evaluación esté
  pendiente y durante cualquier prueba. El plan de dominio comercial y HTTPS
  sigue usando el ALB.
- **Cloudflare Tunnel en ECS aplazado.** Se evaluaría `cloudflared` como
  contenedor auxiliar de la tarea Fargate. El CDK actual carece de esa
  configuración y todavía falta evidencia de la prueba para decidir su
  adopción.

Antes de reconsiderar la decisión, registrar los resultados de preservación
del host y resolución del tenant, manejo del token en Secrets Manager,
reconexión, health checks y rollback al ALB. La comparación debe cuantificar
el costo real y la memoria consumida, comprobar qué egreso necesita ECS y
describir el impacto de depender de Cloudflare. Los criterios detallados
están en el [contrato de infraestructura](CONTRATO_INFRA_AWS.md#evaluación-de-cloudflare-tunnel-en-ecs).

## Fases

### Fase 0: controles de costo

- Confirmar si existe un presupuesto mensual de AWS con alerta por correo y
  configurarlo si falta.
- Revisar créditos, cargos y recursos activos antes de autorizar un despliegue.

**Terminado cuando:** existe una alerta de presupuesto visible y llega una
notificación de prueba al correo elegido.

### Fase 1: infraestructura reproducible

`main` ya compone tres stacks de desarrollo en `infra/bin/app.js`: red, RDS
y ECS. La red define la VPC, las subredes y los grupos de seguridad. RDS queda
en su propio stack con protección contra eliminación. La aplicación CDK usa
`us-east-2` por defecto y el stack ECS exige esa Región.

**Terminado cuando:** `cdk synth --strict` genera plantillas sin crear recursos
en AWS y `cdk diff` muestra solo los recursos esperados.

Para la validación desde WSL, usar `npm run cdk:synth` y `npm run cdk:diff`
con los valores de contexto del
[contrato de ECS](CONTRATO_INFRA_AWS.md#contrato-de-red-para-ecs-y-alb).
El diff debe apuntar al proyecto autenticado en `us-east-2`.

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
- Configurar DNS en Route 53, emitir el certificado en ACM y habilitar el
  listener HTTPS del ALB.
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
