# Pruebas en AWS dev

Ejecuta los comandos desde la raíz del repositorio en WSL.

| Qué quiero hacer | Comando |
| --- | --- |
| Encender | `bash deploy/aws-dev.sh up` |
| Apagar | `bash deploy/aws-dev.sh down` |
| Ver estado | `bash deploy/aws-dev.sh status` |
| Ver logs de los últimos 15 minutos | `bash deploy/aws-dev.sh logs` |
| Crear un tenant nuevo | `bash deploy/aws-dev.sh bootstrap panaderia "Panadería Central"` |

`up --version X.Y.Z` despliega una versión específica. `down --yes` omite la confirmación de CDK. `logs 30` muestra los últimos 30 minutos. Pasa estas opciones después del subcomando correspondiente.

## Un día de pruebas

1. Ejecuta `bash deploy/aws-dev.sh up`.
2. Abre PowerShell como administrador y pega el comando que imprime `up` para actualizar el archivo `hosts` de Windows.
3. Abre la URL de prueba que muestra el script y prueba la aplicación.
4. Al terminar, ejecuta `bash deploy/aws-dev.sh down`.

Los tags de ECR son inmutables. Si hay código nuevo para desplegar, sube la versión en `package.json` antes de ejecutar `up`.

## Costos aproximados

- ALB y Fargate cuestan del orden de **$2 USD al día** encendidos. El total varía con el uso. [Precios de Elastic Load Balancing](https://aws.amazon.com/elasticloadbalancing/pricing/) · [Precios de Fargate](https://aws.amazon.com/fargate/pricing/)
- RDS detenida deja de cobrar por la instancia y conserva cargos de almacenamiento y copias de seguridad. Se enciende automáticamente después de **7 días**. [Instancias RDS detenidas](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html)

## Cuando haya dominio

TODO. Habilitar HTTPS con un certificado de ACM, actualizar `TENANT_HOST_SUFFIX` y `ALLOWED_ORIGINS` en `deploy/aws-dev.sh` y retirar la entrada de `hosts`.
