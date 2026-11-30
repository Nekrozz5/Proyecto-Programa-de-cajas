# Respaldos PostgreSQL en S3

El bucket de dev es `programa-cajas-dev-tenant-backups-919800783621` en `us-east-2`.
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
export AWS_PROFILE=pos-aws AWS_REGION=us-east-2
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
una vez. En las preguntas de CDK ingresa `programa-cajas-dev-tenant-backups-919800783621`.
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

La opción `--all` incluye los tenants activos, suspendidos y aquellos que ya
tienen una versión del esquema operativo registrada. Un tenant sin base o con
una conexión incorrecta produce un error identificado por slug. Los demás
tenants se siguen procesando. El resumen indica cuántos fallaron y ECS devuelve
un código distinto de cero si hay algún error. Para el caso conocido deben
aparecer resultados `ok` de `cafeteria` y `verificacion-rds`.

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

Para cotejar los objetos de la ejecución, usa las claves y versiones del log.

```bash
bucket=programa-cajas-dev-tenant-backups-919800783621
for tenant in cafeteria verificacion-rds; do
  aws s3api list-object-versions --bucket "$bucket" --prefix "$tenant/" \
    --query 'Versions[].[Key,VersionId,LastModified,Size]' --output table
done
```

## Ensayo aislado de restauración

Selecciona `key` y `versionId` de una misma línea exitosa del respaldo de
`cafeteria`. El ensayo exige que esa versión almacene un SHA-256 en S3. Pide
autorización para crear y eliminar una base temporal en el RDS compartido;
`--apply` indica que esa autorización ya existe.

```bash
read -r -p 'Clave del dump de cafeteria: ' clave
read -r -p 'VersionId de la misma línea: ' version_id
bash deploy/aws-dev.sh backup-restore "$clave" "$version_id" --apply
```

El ejecutor descarga esa versión exacta, compara su SHA-256 y genera el nombre
`restore_cafeteria_<uuid>`. Contrasta ese nombre con todas las bases registradas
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
y el OID, y registra una última lectura de `verificacion-rds`.

Si la tarea se interrumpe y queda una base temporal, utiliza el nombre del
evento `creacion_temporal_inicio`. Comprueba su propietario, OID y ausencia
en el registro central antes de pedir autorización para borrarla manualmente.
Conserva el respaldo en S3 como evidencia.

[Evidencia de la validación en AWS](EVIDENCIA_RDS_ECS_DEV.md#validación-de-respaldos-por-tenant-en-s3-del-30-de-noviembre-de-2026)
