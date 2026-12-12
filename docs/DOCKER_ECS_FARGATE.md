# Empaquetado Docker para ECS Fargate

La imagen se construye en dos etapas y ejecuta `npm run start`, cuyo comando es
`next start`, en modo producción. El build ocurre dentro del contenedor Linux
desde el workspace WSL autorizado. La misma imagen de aplicación sirve a todos
los negocios; cada uno mantiene su propia base PostgreSQL.

## Build y ejecución local

```bash
docker build -t programa-cajas:local .
docker run --rm -p 3000:3000 --env-file .env.production programa-cajas:local
```

No copies `.env.local` ni secretos al contexto Docker. `.dockerignore` excluye
los archivos `.env*`; en ECS, inyecta las variables mediante Secrets Manager o
SSM Parameter Store en la definición de tarea. La imagen no contiene valores de
producción.

## Health check HTTP

El endpoint público y sin autenticación es:

```text
GET /api/health
200 {"status":"ok"}
```

La imagen también declara un `HEALTHCHECK` Docker que consulta
`http://127.0.0.1:${PORT}/api/health` cada 30 segundos. En la definición de
tarea ECS, configura el health check del servicio o del contenedor para usar
el mismo endpoint y el puerto `3000`.

## ECS/Fargate

El entorno de desarrollo se despliega con `deploy/aws-dev.sh up`. La tarea
Fargate usa 512 unidades de CPU (0,5 vCPU) y 1024 MiB de memoria. Consulta
el [contrato de infraestructura AWS](CONTRATO_INFRA_AWS.md#contrato-de-ecs-fargate)
para conocer la política de imágenes ECR y la retención de logs.

La definición de tarea debe usar `awsvpc`, exponer el puerto `3000` y asignar un
execution role con permisos para descargar la imagen desde ECR y escribir logs.
Las credenciales de base de datos, sesión, SMTP y Secrets Manager deben entrar
por `secrets`, no por el Dockerfile ni por variables `environment` con valores
confidenciales.

Ejemplo de health check de contenedor:

```json
{
  "command": [
    "CMD-SHELL",
    "node -e \"fetch('http://127.0.0.1:3000/api/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))\""
  ],
  "interval": 30,
  "timeout": 5,
  "retries": 3,
  "startPeriod": 30
}
```

## Contenedor auxiliar de Cloudflare Tunnel

Con `cloudflaredTokenSecretArn`, ECS agrega el contenedor esencial
`Cloudflared` desde la imagen oficial `cloudflare/cloudflared:2026.11.2`
para Linux amd64. Empieza cuando `App` pasa su health check y comparte con
ella el loopback de la tarea `awsvpc`. La reserva de 128 MiB es un mínimo
de planificación dentro de los 1024 MiB de la tarea. Los logs llegan al grupo
`/ecs/programa-cajas-dev` bajo `cloudflared/Cloudflared/<task-id>`.
[Imagen oficial](https://hub.docker.com/layers/cloudflare/cloudflared/2026.11.2/images/sha256-a402a90577df31aa392dbce73d056ece0fe9083642eeefff28a5a94656e9e4a2)

El contenedor ejecuta `tunnel --no-autoupdate --metrics 127.0.0.1:20241 run`
con `TUNNEL_TOKEN` inyectado por ECS desde Secrets Manager. ECS ejecuta
`cloudflared tunnel --metrics 127.0.0.1:20241 ready` directamente con `CMD`
porque la imagen carece de shell. El comando consulta `/ready` y mide la
conexión a Cloudflare. El chequeo de `App` mide el HTTP local de Next.js.
Si el conector esencial sale o queda `UNHEALTHY` de forma persistente, el
servicio ECS puede reemplazar la tarea, lo que también afecta al ALB.
[Comando ready en la versión fijada](https://github.com/cloudflare/cloudflared/blob/2026.11.2/cmd/cloudflared/tunnel/subcommands.go)

Con dominio, Cloudflare DNS publicará los subdominios mediante el túnel con
origen `http://localhost:3000` y `Host` preservado. El conector usa TCP/UDP
`7844` de salida. Consultar los [egresos de la tarea ECS](RED_AWS_VPC_SUBREDES_SG.md#egreso-de-la-tarea-ecs)
y la [validación de la ruta pública](AWS-DEV.md#cuando-haya-dominio).

## EPERM de `.next` en OneDrive

El build local reproducido en este proyecto falla con:

```text
EPERM: operation not permitted, mkdir '.next/types/app/api'
```

OneDrive puede mantener o rehidratar directorios generados mientras webpack
los reemplaza. Para un build local, pausa la sincronización y elimina solo el
árbol generado `.next`, o ejecuta el proyecto desde una carpeta fuera de
OneDrive. Para CI/ECS, `docker build` evita el problema porque el builder
trabaja en su propio filesystem Linux y `.next` queda fuera del contexto gracias
al `.dockerignore`.
