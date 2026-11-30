# Pruebas en AWS dev

Ejecuta los comandos desde la raíz del repositorio en WSL.

| Qué quiero hacer | Comando |
| --- | --- |
| Encender | `bash deploy/aws-dev.sh up` |
| Apagar | `bash deploy/aws-dev.sh down` |
| Ver estado, imagen y `PG_POOL_MAX` de ECS | `bash deploy/aws-dev.sh status` |
| Ver logs de los últimos 15 minutos | `bash deploy/aws-dev.sh logs` |
| Crear un tenant nuevo | `bash deploy/aws-dev.sh bootstrap panaderia "Panadería Central"` |

`up --version X.Y.Z` despliega una versión específica. `down --yes` omite la confirmación de CDK. `logs 30` muestra los últimos 30 minutos. Pasa estas opciones después del subcomando correspondiente.

## Un día de pruebas

1. Ejecuta `bash deploy/aws-dev.sh up`.
2. Abre PowerShell como administrador y pega el comando que imprime `up` para actualizar el archivo `hosts` de Windows.
3. Abre la URL de prueba que muestra el script y prueba la aplicación.
4. Al terminar, ejecuta `bash deploy/aws-dev.sh down`.

Los tags de ECR son inmutables. Si hay código nuevo para desplegar, sube la versión en `package.json` antes de ejecutar `up`.

El servicio de desarrollo configura `PG_POOL_MAX=3` por base operativa. El
pool de `control_plane` admite hasta cinco conexiones por proceso. El comando
`up` despliega el stack ECS y su tarea puede leer secretos bajo
`programa-cajas/dev/tenants/`.

Si ECS está pausado con cero tareas, `up` arranca RDS y reanuda el servicio.
El ALB conserva su costo mientras siga provisionado.

Si el rol del secreto del tenant tiene permisos de datos, ejecuta el
bootstrap en un ejecutor con `TENANT_MIGRATION_DATABASE_URL` inyectada desde
Secrets Manager. La URL debe apuntar a la misma base que el secreto del tenant
y usar el rol que posee los objetos. El comando `npm run bootstrap:tenant -- <slug>`
aplica las migraciones con ese rol y valida también la conexión de aplicación.

Consulta el [registro de verificación de RDS y ECS](EVIDENCIA_RDS_ECS_DEV.md)
para ver las pruebas por tenant y los datos de reversión.

## Costos aproximados

- ALB y Fargate cuestan del orden de **$2 USD al día** encendidos. El total varía con el uso. [Precios de Elastic Load Balancing](https://aws.amazon.com/elasticloadbalancing/pricing/) · [Precios de Fargate](https://aws.amazon.com/fargate/pricing/)
- RDS detenida deja de cobrar por la instancia y conserva cargos de almacenamiento y copias de seguridad. Se enciende automáticamente después de **7 días**. [Instancias RDS detenidas](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html)

## Cuando haya dominio

TODO. Habilitar HTTPS con un certificado de ACM, actualizar `TENANT_HOST_SUFFIX` y `ALLOWED_ORIGINS` en `deploy/aws-dev.sh` y retirar la entrada de `hosts`.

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
