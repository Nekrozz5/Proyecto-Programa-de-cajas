# Respaldos PostgreSQL en S3

El respaldo lógico es una capacidad general del POS: cada negocio tiene su
propia base y su propio dump. `cafeteria` y `verificacion-rds` son los nombres
usados en las pruebas de AWS dev; las restricciones de la tarea de restauración
de este entorno no limitan el esquema ni las funciones de otros negocios.

El bucket de dev es `programa-cajas-dev-tenant-backups-195920580707` en `us-east-2`.
El stack `ProgramaCajasBackupDev` declara Block Public Access, propiedad del
bucket sin ACL, versionado, cifrado SSE-S3, bloqueo de SSE-C y acceso por TLS.
Tiene protección contra terminación y conserva el bucket y la política si se
elimina el stack. El comando `down` de ECS puede detener RDS sin eliminar respaldos.

## Retención

[La configuración existente](../deploy/s3-backup-lifecycle.json) se carga desde
CDK. Conserva la versión actual durante 90 días, las versiones anteriores
durante 30 días desde que pasaron a ese estado y las cargas multiparte
incompletas durante 7 días. Al expirar una versión actual, S3 crea un marcador
de borrado. Una segunda regla quita el marcador cuando ya no quedan versiones
de datos para esa clave. Las reglas también se aplican a objetos existentes.

## Infraestructura y permisos

Ejecuta desde WSL con la sesión de AWS del proyecto y Docker disponibles.

```bash
export AWS_PROFILE=jairo-admin AWS_REGION=us-east-2
docker info --format '{{.ServerVersion}}'
aws sts get-caller-identity --region us-east-2
bash deploy/aws-dev.sh backup-storage status
```

En el bucket preexistente, comprueba la configuración actual y las fechas de
las versiones antes de adoptar. La plantilla de importación refleja versionado,
SSE-S3 con SSE-C bloqueado, propiedad, bloqueo público y la política
`RequireTLS`. Si el bucket tiene otras declaraciones de política
o lifecycle, incorpóralas a IaC antes de aprobar la actualización. El primer
`status` puede devolver `NoSuchLifecycleConfiguration`.

Con autorización para el cambio compartido, adopta el bucket y su política
una vez. En las preguntas de CDK ingresa `programa-cajas-dev-tenant-backups-195920580707`.
Revisa que el diff mantenga el identificador del bucket y agregue las reglas
esperadas antes de desplegar. Para un bucket nuevo, usa directamente `deploy`.

```bash
bash deploy/aws-dev.sh backup-storage adopt
bash deploy/aws-dev.sh backup-storage diff
bash deploy/aws-dev.sh backup-storage deploy
bash deploy/aws-dev.sh backup-storage status
```

Las tareas puntuales usan la imagen de ECR, las subredes y el security group
de la aplicación para acceder al RDS privado. El servicio web no requiere
permisos sobre S3. La tarea de respaldo tiene `s3:PutObject` solo para las
claves de dumps y exige SSE-S3. La tarea de restauración tiene
`s3:GetObjectVersion` solo sobre los dumps de `cafeteria`. Una identidad
operadora necesita `s3:ListBucketVersions` para elegir una versión manualmente
y los permisos de ECS para lanzar y supervisar las tareas.

La tarea de restauración lee el registro con `CONTROL_DATABASE_URL` y comprueba
el segundo tenant con la conexión de aplicación de `verificacion-rds`. El
permiso de Secrets Manager de esa tarea se limita al secreto de ese tenant
(`programa-cajas/dev/tenants/verificacion-rds` en dev). Si el nombre cambia,
exporta `RESTORE_PROBE_SECRET_NAME` con el nombre nuevo al desplegar ECS.

Para crear y eliminar la base temporal, el ejecutor requiere una URL de
mantenimiento dirigida a `postgres` en el RDS de dev, en el campo
`connectionString` del secreto `programa-cajas/dev/restore-admin`. Si hace falta
aprovisionarlo, usa una sesión administrativa autorizada dentro de la VPC.
Crea el rol dedicado y asigna su contraseña mediante `\password` de psql.

```sql
CREATE ROLE programa_cajas_restore WITH LOGIN CREATEDB NOINHERIT NOSUPERUSER NOCREATEROLE NOREPLICATION;
GRANT CONNECT ON DATABASE postgres TO programa_cajas_restore;
\password programa_cajas_restore
```

Guarda en Secrets Manager únicamente la URL de ese rol, con la contraseña
codificada para URL y sin desactivar la verificación TLS. El contenedor usa
el certificado de RDS de la imagen. El rol necesita permiso para crear bases
y administrar sus propias bases temporales. No le concedas permisos sobre
tablas de los tenants ni sobre la base de control.

## Ejecutar y comprobar los respaldos

Despliega una etiqueta de imagen nueva desde el checkout autorizado. El
siguiente comando usa la versión de `package.json`.

```bash
bash deploy/aws-dev.sh up --version "$(node -p 'require("./package.json").version')"
bash deploy/aws-dev.sh backup --all
```

La opción `--all` incluye los negocios activos, suspendidos y los que tienen
`schema_version > 0`. Solo se excluye de ese conjunto un negocio archivado
cuya base ya no figura en `pg_catalog.pg_database` del clúster de control.
Esta comprobación presupone que las bases operativas comparten ese clúster.
El registro histórico se conserva. Una base archivada con versión registrada
que aún existe sigue requiriendo respaldo.

Si falta una base activa o suspendida, o falla la conexión a una base incluida,
el script registra el error por slug y continúa con las demás. Comprueba que
cada negocio incluido tenga un resultado `ok`. ECS devuelve un código distinto
de cero si hay algún fallo o si el inventario está vacío.

Cada ejecución comparte un identificador UTC con UUID. Las claves tienen la
forma `<slug>/caja-backup-<slug>-<ejecución>.dump`. Se usa `pg_dump` en
formato custom. El script exige confirmación de SHA-256 y `VersionId` de S3
antes de actualizar `ultimo_backup_exitoso` y emitir el resultado `ok`.
Una subida individual admite dumps de hasta 5 GiB.

`bash deploy/aws-dev.sh backup cafeteria` respalda un tenant.
`npm run backup -- cafeteria` mantiene el respaldo local si no se configura
`BACKUP_S3_BUCKET`. Con S3 configurado, `BACKUP_KEEP_LOCAL=true` conserva una
copia y `MAX_BACKUPS_LOCAL` limita la cantidad por tenant en `BACKUP_DIR`.
El almacenamiento de la tarea ECS es efímero.

Para cotejar los objetos, repite la consulta por cada slug con resultado
`ok` y compara las claves y versiones con el log de la ejecución.

```bash
bucket=programa-cajas-dev-tenant-backups-195920580707
read -r -p 'Slug del negocio respaldado: ' tenant
aws s3api list-object-versions --bucket "$bucket" --prefix "$tenant/" \
  --query 'Versions[].[Key,VersionId,LastModified,Size]' --output table
```

## Ensayo aislado de restauración

Selecciona `key` y `versionId` de una misma línea exitosa del respaldo de
`cafeteria` o `verificacion-rds`. Indica `v9` o `v10` según el esquema de esa
copia; un esquema diferente falla la verificación. El ensayo exige que esa
versión almacene un SHA-256 en S3. Pide
autorización para crear y eliminar una base temporal en el RDS compartido;
`--apply` indica que esa autorización ya existe.

```bash
read -r -p 'Clave del dump: ' clave
read -r -p 'VersionId de la misma línea: ' version_id
read -r -p 'Esquema del dump (v9 o v10): ' esquema
bash deploy/aws-dev.sh backup-restore "$clave" "$version_id" "$esquema" --apply
```

El ejecutor descarga esa versión exacta, compara su SHA-256 y genera el nombre
`restore_<negocio>_<uuid>`. Contrasta ese nombre con todas las bases registradas
y crea la base desde `template0` con conexiones inicialmente deshabilitadas.
Revoca acceso a `PUBLIC` antes de habilitar conexiones. Ejecuta `pg_restore`
en una sola transacción sin recrear la base de origen ni aplicar ACL o dueños
del dump. Verifica las migraciones, la presencia de cajas y hasta diez usuarios
del tenant restaurado. Los logs solo registran resultados y conteos.

La prueba del segundo tenant verifica su base, el acceso a una caja activa y
la presencia de usuarios de ese tenant antes, durante y después de
`pg_restore`. Al menos una lectura debe completarse mientras PostgreSQL
reporta la misma transacción de restauración abierta. Guarda el ID de la
tarea, las líneas JSON con horario UTC, el resumen y el código de salida.
El ensayo borra únicamente la base temporal que creó, tras verificar el nombre
y el OID, y registra una última lectura del otro negocio.

Si la tarea se interrumpe y queda una base temporal, utiliza el nombre del
evento `creacion_temporal_inicio`. Comprueba su propietario, OID y ausencia
en el registro central antes de pedir autorización para borrarla manualmente.
Conserva el respaldo en S3 como evidencia.

[Evidencia de la validación en AWS](EVIDENCIA_RDS_ECS_DEV.md#validación-de-respaldos-por-tenant-en-s3-del-30-de-noviembre-de-2026)

## Auditoría de objetos

`infra/bin/backup-audit.js` define el stack separado
`ProgramaCajasBackupAuditDev` en `us-east-2`. Antes de desplegar, compara su
síntesis con los stacks de red, RDS, ECS y respaldos. El trail
`programa-cajas-dev-backup-audit` es de **una sola región**, registra solo
data events de objetos del bucket de backups y entrega archivos y digests de
validación a `programa-cajas-dev-backup-audit-195920580707`, bajo
`cloudtrail/AWSLogs/195920580707/`. El destino tiene bloqueo público, propiedad
del bucket sin ACL, SSE-S3, bloqueo de SSE-C, TLS obligatorio y expiración de
objetos a los **90 días**. El stack tiene protección contra terminación y
conserva el bucket si se elimina el stack. No configura CloudWatch Logs ni
alertas. La validación de integridad produce digests, pero debe ejecutarse la
validación para comprobar que los archivos no cambiaron.

Selector avanzado final de `AWS::CloudTrail::Trail`:

```json
[{"Name":"TenantBackupObjects","FieldSelectors":[
  {"Field":"eventCategory","Equals":["Data"]},
  {"Field":"resources.type","Equals":["AWS::S3::Object"]},
  {"Field":"resources.ARN","StartsWith":["arn:aws:s3:::programa-cajas-dev-tenant-backups-195920580707/"]}
]}]
```

No filtra `eventName`, `eventSource`, `eventType` ni `readOnly`. Por tanto,
incluye `PutObject`, `GetObject`, `DeleteObject`, operaciones multiparte,
borrados por lotes y otros data events **si el ARN del objeto coincide**.
La [guía de CloudTrail para S3](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/logging-s3-data-events-governance.html)
describe eliminaciones de ciclo de vida con `eventType=AwsServiceEvent` y
`eventSource=s3lifecycle.amazonaws.com`, así como fallos de autenticación con
`eventSource=s3-authn-errors.amazonaws.com`. Este selector no excluye ninguno:
debe capturarlos cuando CloudTrail asocie el ARN del objeto a la solicitud.
Una solicitud malformada sin objeto identificable puede quedar fuera del
filtro por ARN; no se promete cobertura de todos los intentos de autenticación.
Un `AccessDenied` de una operación identificable conserva el nombre de API y
su `errorCode`. No uses el historial de eventos de la consola como prueba de
data events: consulta los archivos entregados al destino.

La política del destino concede a `cloudtrail.amazonaws.com` únicamente
`s3:GetBucketAcl` sobre el bucket y `s3:PutObject` sobre
`cloudtrail/AWSLogs/195920580707/*`, condicionados al ARN exacto del trail;
la escritura exige `s3:x-amz-acl=bucket-owner-full-control`. Mantiene una
denegación general de transporte no TLS. Los roles ECS y la política del
bucket de backups no cambian. La identidad que haga la prueba necesita
permisos propios sobre `audit-probe/*`; no se los concedas al servicio web.

### Costo y revisión antes del despliegue

La [tarifa publicada de CloudTrail](https://aws.amazon.com/cloudtrail/pricing/)
para data events entregados a S3 es USD 0,10 por 100.000 eventos, incluida la
primera copia. Supuesto mensual: 1.000 PUT, 10.000 GET, 100 DELETE, 500
eventos de ciclo de vida, 500 fallos de autenticación y 100 operaciones de
otros tipos = **12.200 eventos; USD 0,0122** de CloudTrail. Al mantener el
selector abierto, estos grupos adicionales importan para el costo. Cada
millón de eventos extra añade aproximadamente USD 1; un aumento de intentos
fallidos puede dominar la estimación.

Como supuesto adicional, 10 MB de logs nuevos por mes conservados 90 días
(30 MB en régimen estable) y hasta 1.000 PUT de archivos de log al mes cuestan
alrededor de USD 0,006 al mes si se usan USD 0,023/GB-mes y
USD 0,005/1.000 PUT. Total ilustrativo: **aproximadamente USD 0,02/mes**,
sin consultas, impuestos ni variaciones de volumen. Confirma precios y
consumo en [S3](https://aws.amazon.com/s3/pricing/) y AWS Settings > Billing
antes de desplegar. La auditoría conserva evidencia; las alertas por
eliminaciones u otros patrones requerirían recursos y costos adicionales.

### Comprobar la entrega tras un despliegue autorizado

Usa `aws` desde WSL y una identidad con permisos sobre el prefijo de prueba.
Estos comandos **escriben y eliminan objetos**; ejecútalos solo tras autorizar
el despliegue y la prueba. El bucket de backups tiene versionado: `DeleteObject`
sin `VersionId` crea un marcador, por eso la limpieza borra también ambas
versiones por ID y genera eventos de borrado adicionales.

```bash
export AWS_PROFILE=jairo-admin AWS_REGION=us-east-2
bucket=programa-cajas-dev-tenant-backups-195920580707
probe="audit-probe/$(date -u +%Y%m%dT%H%M%SZ)-$$/probe.txt"
printf 'auditoria de prueba\n' > scratch/audit-probe.txt
put_version=$(aws s3api put-object --bucket "$bucket" --key "$probe" \
  --body scratch/audit-probe.txt --server-side-encryption AES256 \
  --query VersionId --output text)
aws s3api get-object --bucket "$bucket" --key "$probe" scratch/audit-probe-read.txt
marker_version=$(aws s3api delete-object --bucket "$bucket" --key "$probe" \
  --query VersionId --output text)
aws cloudtrail get-trail-status --name programa-cajas-dev-backup-audit \
  --region us-east-2 --query '[IsLogging,LatestDeliveryError,LatestDeliveryTime]'
aws s3api list-objects-v2 --bucket programa-cajas-dev-backup-audit-195920580707 \
  --prefix cloudtrail/AWSLogs/195920580707/CloudTrail/us-east-2/ \
  --query 'Contents[].Key' --output text
read -r -p 'Clave de un archivo CloudTrail reciente de la lista: ' log_key
aws s3api get-object --bucket programa-cajas-dev-backup-audit-195920580707 \
  --key "$log_key" scratch/audit-cloudtrail.json.gz
gzip -dc scratch/audit-cloudtrail.json.gz | jq -r --arg key "$probe" \
  '.Records[] | select(.requestParameters.key == $key) |
   [.eventTime, .eventName, .userIdentity.type, (.errorCode // "ok")] | @tsv'
# Repite la lectura para los demás archivos entregados de la fecha si faltan eventos.
aws s3api delete-object --bucket "$bucket" --key "$probe" --version-id "$marker_version"
aws s3api delete-object --bucket "$bucket" --key "$probe" --version-id "$put_version"
rm -- scratch/audit-probe.txt scratch/audit-probe-read.txt scratch/audit-cloudtrail.json.gz
```

La entrega no es instantánea. Si falta un evento, verifica el selector con
`aws cloudtrail get-event-selectors --trail-name programa-cajas-dev-backup-audit
--region us-east-2`, el estado y el prefijo del destino antes de repetir.
[CloudTrail: selectores por bucket](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/logging-data-events-with-cloudtrail.html)
· [Identificación de solicitudes S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cloudtrail-request-identification.html)
· [Validación de integridad](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-log-file-validation-intro.html).
