# Contrato de red AWS: VPC, subredes y Security Groups

Este documento fija la topología de red que debe existir antes de crear o
modificar RDS PostgreSQL. La VPC aloja el ALB de desarrollo, ECS/Fargate y
RDS. La entrada pública aprobada para el dominio usa Cloudflare Tunnel.

## Parámetros aprobados

| Elemento | Decisión |
| --- | --- |
| Región | `us-east-2` |
| VPC | `programa-cajas-dev` |
| CIDR VPC | `10.42.0.0/16` |
| Availability Zones | 2 |
| Subredes públicas | Una por AZ, `/24`; reservadas para ALB y componentes públicos |
| Subredes de base de datos | Una por AZ, `/24`, `PRIVATE_ISOLATED`; solo para RDS |
| NAT gateways | 0 en el entorno inicial |

Las subredes `database` no tienen ruta hacia Internet Gateway ni NAT. Son las
únicas subredes que puede seleccionar el stack de RDS. La existencia de
subredes públicas no convierte a RDS en público: RDS usa exclusivamente el
grupo de subredes aisladas y `publiclyAccessible` debe permanecer en `false`.

## Rutas de ingreso

```text
Desarrollo: cliente en CIDR autorizado → HTTP:80 ALB → HTTP:3000 App
Pendiente de dominio: navegador → HTTPS Cloudflare DNS/proxy → Cloudflare Tunnel
                                          → cloudflared → HTTP:3000 App
Datos: App → TLS:5432 RDS en subredes database aisladas
```

La tarea Fargate usa subredes públicas con IP pública para el egreso por
Internet Gateway. `cloudflared` inicia las conexiones a Cloudflare desde
la tarea y reenvía las peticiones a Next.js por loopback. La publicación
del túnel requiere el [dominio, DNS y ruta comodín](AWS-DEV.md#cuando-haya-dominio).

## Security Groups

### ALB

- Nombre previsto: `programa-cajas-dev-alb`.
- Entrada TCP `443` desde Internet (`0.0.0.0/0` y `::/0`) en el SG.
  El ALB de desarrollo tiene un listener HTTP en `80`.
- Entrada TCP `80` limitada al `allowedCidr` configurado en CDK.
- Salida: TCP `3000` hacia `programa-cajas-dev-app` (SG de ECS actual).
- No debe tener entrada a PostgreSQL.

### ECS/Fargate

- Nombre lógico: `programa-cajas-dev-app` (se conserva el nombre del contrato
  existente y representa las tareas ECS).
- Entrada: TCP `3000` únicamente desde `programa-cajas-dev-alb`.
- No se permite entrada directa desde Internet, desde `0.0.0.0/0` ni desde
  clientes administrativos.
- Salida con `allowAllOutbound: true`. El túnel usa conexiones iniciadas
  desde ECS y el enlace local al puerto `3000` en la misma tarea.

### RDS PostgreSQL

- Nombre implementado: `programa-cajas-dev-db`.
- Entrada única: TCP `5432` desde `programa-cajas-dev-app`, que es el SG
  entregado actualmente al stack de RDS y que representa a la aplicación.
- No se permite ninguna regla de entrada desde `0.0.0.0/0`, `::/0`, el SG del
  ALB ni una IP pública.
- RDS debe permanecer con `publiclyAccessible: false`.

Durante la futura integración ECS, `programa-cajas-dev-app` podrá mantenerse
como el SG de tareas o sustituirse por `programa-cajas-dev-ecs`, pero el cambio
debe registrarse en el contrato Red AWS -> RDS y conservar la regla de origen
por Security Group, nunca por CIDR público.

## Egreso de la tarea ECS

| Destino | Protocolo y puerto | Uso |
| --- | --- | --- |
| Amazon ECR, Secrets Manager y CloudWatch Logs | TCP `443` | Imagen de App, secretos y logs |
| Amazon S3 | TCP `443` | Capas de ECR y respaldos |
| Docker Hub y sus endpoints de descarga | TCP `443` | Imagen oficial de `cloudflared` |
| RDS PostgreSQL | TCP `5432` | Base de control y bases de tenant con TLS |
| Servidor SMTP configurado por el tenant | TCP `465` / `587` | Correo con TLS o STARTTLS según el proveedor |
| Cloudflare Tunnel | UDP `7844` (QUIC), TCP `7844` (HTTP/2) | Conexiones del túnel, con selección automática de protocolo |

Antes de restringir el egreso, validar cada dependencia desde una tarea con
la red propuesta. Incluir DNS del VPC, descarga en frío de ambas imágenes,
inyección de secretos, envío de logs, acceso a RDS, backups, SMTP y conexión
del túnel por ambos protocolos. Revisar los destinos HTTPS opcionales del
conector según su configuración.
[Requisitos de firewall de Cloudflare](https://developers.cloudflare.com/tunnel/configuration/)

## Outputs que consume RDS

`NetworkStack` expone estos outputs estables:

- `VpcId`
- `DatabaseSubnetIds`
- `ApplicationSecurityGroupId`
- `DatabaseSecurityGroupId`
- `EcsSecurityGroupId`
- `LoadBalancerSecurityGroupId`

`DatabaseStack` recibe referencias CDK a la VPC, las subredes aisladas y el
Security Group de base de datos. No recrea la VPC, no selecciona subredes
públicas y no modifica reglas de seguridad.

## Estado de la implementación

- Implementado en CDK: VPC `10.42.0.0/16`, dos AZ, subredes públicas y
  `database` aisladas `/24`, sin NAT.
- Implementado en CDK: RDS en `PRIVATE_ISOLATED`, cifrado en reposo, backups de
  7 días, protección contra eliminación y sin acceso público.
- Implementado en CDK: ingreso de RDS `5432` únicamente desde el SG de
  aplicación.
- Implementado en el stack de red: SG `programa-cajas-dev-alb`, SG de tareas
  ECS `programa-cajas-dev-app` y regla ALB → ECS en `3000`. El listener HTTP
  de desarrollo y el servicio pertenecen al stack ECS.

## Validación previa a RDS

Antes de abrir un PR de infraestructura:

```powershell
npm run cdk:synth
cdk synth --strict
cdk diff
```

La revisión debe confirmar que `DatabaseSubnetIds` solo contiene subredes
aisladas, que RDS no es públicamente accesible y que ninguna regla de entrada
de PostgreSQL usa `0.0.0.0/0` o `::/0`.
