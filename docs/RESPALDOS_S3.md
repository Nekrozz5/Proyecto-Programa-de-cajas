# Respaldos PostgreSQL en S3

El respaldo lógico es una capacidad general del POS: cada negocio tiene su
propia base y su propio dump. El ensayo de AWS dev distingue la pareja actual
(`cafeteria` y `tresaromas`) y la histórica (`cafeteria` y `verificacion-rds`).
El restaurador limita los destinos de ensayo a esas parejas.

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

Las tareas puntuales usan imágenes de ECR, las subredes y el security group
de la aplicación para acceder al RDS privado. El servicio web no requiere
permisos sobre S3. La tarea de respaldo tiene `s3:PutObject` solo para las
claves de dumps y exige SSE-S3. La tarea de restauración necesita
`s3:GetObjectVersion` para el prefijo exacto del negocio elegido. Una identidad
operadora necesita `s3:ListBucketVersions` para elegir una versión manualmente
y los permisos de ECS para lanzar y supervisar las tareas.

La tarea de restauración lee el registro con `CONTROL_DATABASE_URL` y necesita
acceso a la conexión de aplicación del otro negocio para comprobar que responde.
Resuelve el secreto desde la referencia del registro. Su nombre puede diferir
del slug. Verifica cada dirección por separado.

**AWS dev, 23 de diciembre de 2026.** La revisión 18 de recuperación usa
[una imagen dedicada](AWS-DEV.md#imagen-y-permisos-del-ensayo-de-recuperación)
que admite v9, v10, v29 y v30. Con la pareja actual, las únicas referencias
de sonda permitidas bajo el prefijo de negocios son `cafeteria-local-20261216`
y `tresaromas`, con la versión vigente. Los prefijos de objetos siguen los
slugs `cafeteria` y `tresaromas`. La política excluye el secreto del propietario.
Verifica que las referencias sigan coincidiendo con el registro antes de
repetir la prueba. Si cambian, actualiza el mapeo en CDK y valida su política
con `aws:RequestedRegion=us-east-2` antes del despliegue autorizado.

Se canceló la eliminación de `restore-admin` después de verificar el rol
dedicado de PostgreSQL. Mantén disponible el secreto mientras esta tarea lo
necesite. El servicio web sigue con su propia imagen y sus permisos.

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

Cada ejecución comparte un identificador UTC con UUID. La candidata de
mantenimiento usa `<slug>/caja-backup-<slug>-s1-<ejecución>.dump` en S3.
El restaurador también admite el nombre anterior sin `s1-`. Se usa `pg_dump` en
formato custom. El script exige confirmación de SHA-256 y `VersionId` de S3
antes de actualizar `ultimo_backup_exitoso` y emitir el resultado `ok`.
Una subida individual admite dumps de hasta 5 GiB.

El formato `s1` registra en los metadatos del objeto la versión efectiva del
historial, la hora UTC del corte, el número de tablas y una huella SHA-256
del contenido. La tarea exporta una instantánea de PostgreSQL y mantiene
abierta la transacción de lectura mientras `pg_dump --snapshot` toma la copia.
Así, una escritura confirmada tras el corte queda fuera de ambas lecturas.
Por cada tabla ordinaria se ordenan las huellas de las filas y se consumen
en lotes de 512. Esto limita la memoria del cliente. Hay que medir CPU,
lecturas, espacio temporal para ordenar y duración de la transacción en
bases grandes. Evita migraciones de esquema simultáneas al corte.

Exige `coincide=true` en el evento final para dar por conciliada una copia
con inventario. La verificación abarca filas de tablas ordinarias, incluidos
pagos, ventas, existencias, saldos y registros históricos. Las secuencias,
funciones, permisos y objetos grandes requieren comprobaciones específicas.
Los archivos históricos sin metadatos mantienen los controles de integridad y
esquema anteriores. Conserva evidencia separada del contenido del origen para
aceptar esos archivos. Los dumps locales sin S3 mantienen su nombre y rotación.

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

Selecciona `key` y `versionId` de la misma línea exitosa. Confirma el
esquema **del archivo al momento del corte** con el inventario de origen.
El restaurador local admite exclusivamente `v9`, `v10`, `v29` y `v30`. La versión actual
del negocio puede haber cambiado desde el respaldo. La versión del objeto
identifica los bytes guardados y debe tener SHA-256 en S3.

**Corte de una migración.** `bash deploy/aws-dev.sh migrate --all` ejecuta
`backup --all` **antes** de migrar. Esas copias sirven para volver al estado
anterior. El campo `schema_version` del registro central cambia después y
no clasifica los objetos históricos. Guarda por negocio el historial del
corte, la hora UTC, la clave, el VersionId y el SHA-256. Tras comprobar el
nuevo esquema, genera con autorización una segunda copia para ensayar la
recuperación de esa versión. Conserva las dos. Si falta evidencia del
historial del archivo, evita adivinar la versión o saltar validaciones.

Los dos negocios deben estar activos, en bases distintas, con usuarios
propios y al menos una estación activa para la sonda. `--probe` identifica
el negocio que debe seguir disponible. Para recuperar `cafeteria` en el par
actual usa `--probe tresaromas`. Para recuperar `tresaromas` usa
`--probe cafeteria`. Sin ese argumento solo se admite la pareja histórica.
El envoltorio usa Node y las dependencias del proyecto para validar los
argumentos antes de llamar a AWS. Si faltan [permisos](#infraestructura-y-permisos),
detente sin ampliarlos desde el ensayo.

**Solo en destino autorizado.** Acuerda los [criterios de recuperación](#aceptación-por-negocio)
y pide autorización específica para crear y eliminar la base temporal en
el RDS compartido. La confirmación `--apply` es obligatoria.

```bash
read -r -p 'Clave del dump: ' clave
read -r -p 'VersionId de la misma línea: ' version_id
read -r -p 'Esquema del dump (v9, v10, v29 o v30): ' esquema
read -r -p 'Slug del otro negocio que debe seguir disponible: ' sonda
bash deploy/aws-dev.sh backup-restore "$clave" "$version_id" "$esquema" --probe "$sonda" --apply
```

El ejecutor descarga esa versión exacta, compara su SHA-256 y genera el nombre
`restore_<negocio>_<uuid>`. Contrasta ese nombre con todas las bases registradas
y crea la base desde `template0` con conexiones inicialmente deshabilitadas.
Revoca acceso a `PUBLIC` antes de habilitar conexiones. Ejecuta `pg_restore`
en una sola transacción sin recrear la base de origen ni aplicar ACL o dueños
del dump. La comprobación posterior se ejecuta en una transacción de solo
lectura. Verifica nombre, OID e historial exacto, descarta usuarios ajenos y
cuenta una muestra de hasta diez usuarios propios. Requiere una estación
física. Una base en incorporación sin estación queda fuera del ensayo.

- **v9** comprueba el retiro del stock directo y los lotes y la restricción de tipos.
- **v10** comprueba auditoría, proveedores, ámbito fiscal y los índices propios de esa versión.
- **v29** exige las migraciones de 1 a 29 y rechaza la columna, la restricción
  o el índice de códigos de barras de v30.
- **v30** exige las migraciones de 1 a 30, la columna de barras, la
  restricción de formato y el índice único parcial que incluye las bajas.
- **v29 y v30** verifican la estructura de costos de servicios, PL/pgSQL,
  la función de UUID, la separación del registro central y una estación activa.
  Se contrasta el negocio en las tablas con `tenant_id`, los vínculos de turnos
  y movimientos y el último saldo físico del Kardex por insumo y sede cuando
  hay historial. Si hay pagos, su suma debe coincidir con el importe de cada
  movimiento. Compara `movimientos_sin_desglose` con el inventario del corte.
  Conserva los históricos sin desglose y detén la aceptación si aparece
  una omisión nueva. Se identifican las ampliaciones de invitaciones, sedes y operación.
  Coteja las ampliaciones detectadas con el inventario del corte. Un historial
  1–30 por sí solo no dice cuáles estaban instaladas.

No se migra la copia ni se cambia el registro de conexiones. Los conteos y
controles internos deben complementarse con la comparación independiente
del corte. Conserva el inventario en un canal privado, sin volcar datos al log.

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

[Antecedentes de la validación en AWS](EVIDENCIA_RDS_ECS_DEV.md#validación-de-respaldos-por-tenant-en-s3-del-30-de-noviembre-de-2026)

### Evidencia de laboratorio

El 22 de diciembre de 2026, con PostgreSQL 18.7 por socket privado, la
[integración](../tests/integration/postgres-restore.test.js) preparó dos
negocios sintéticos desde v11, los actualizó hasta v30 y comprobó en ambos
sentidos `pg_dump` custom y `pg_restore` reales. Coincidieron el historial,
las extensiones, los usuarios, los dispositivos, las estaciones, los turnos, los productos,
los documentos fiscales, las ventas, los pagos y las existencias. Se midió
la lectura simultánea del otro negocio y se verificó la retirada de las
temporales. Se rechazó un descuadre de un centavo y se simuló el fallo de
la sonda en cada fase, incluida la última lectura después de la retirada.

En ensayos adicionales de 21.03 se recuperaron archivos sintéticos completos
v9 y v10 y copias v30 con las variantes de sedes y operación. Otro ensayo
v30 cotejó 100.001 ventas mientras el segundo negocio seguía disponible.
El informe local de 21.03 conserva los comandos y las mediciones. Las
[pruebas unitarias](../tests/unit/restore-postgres.test.js) de v9 y v10
usan respuestas simuladas y se ejecutan sin PostgreSQL.

Se repitieron los ensayos con PostgreSQL 16.13 local y los clientes 16.16
de la imagen de ECS, montando en lectura las fuentes actualizadas. Se
recuperaron copias sintéticas de la pareja actual en v29 y v30 y del par
histórico en v30. La subida y la descarga de laboratorio usaron un doble.
Al añadir una versión de esquema, mantener los validadores históricos y
añadir la nueva versión al selector, al envoltorio y a las regresiones.
La prueba unitaria exige que se reconozca la versión operativa vigente.

### Evidencia de AWS dev

El 23 de diciembre de 2026, la revisión 18 leyó la versión seleccionada del
respaldo de `cafeteria` del día 22 y comprobó su SHA-256. La carga con
`pg_restore` duró 0,911 segundos. El otro negocio, `tresaromas`, respondió en
las cuatro fases, con cuatro lecturas solapadas. **El primer ensayo salió con
código 1** en el control de identidad, historial o estructura de v29. El
ejecutor confirmó la eliminación de su temporal y se detuvo la secuencia.
Una carga completada no acredita por sí sola la recuperación del negocio.

El respaldo empezó a las 00:11:19 UTC del día 22. Los registros de migración
confirmaron v29 a las 00:12:45 y 00:12:46 UTC. En ambas bases se encontraron
migraciones posteriores al inicio de ese respaldo. Se conservaron los archivos
anteriores y se generaron dos copias nuevas el día 23 con el historial 1–29
ya comprobado. El mismo validador aceptó ambas sin cambiar sus condiciones.

| Base recuperada | Inicio del respaldo UTC del 23/12 | Bytes | Otra base disponible | Lecturas solapadas | Duración de pg_restore | Desde creación de tarea hasta validación final |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| cafeteria | 13:43:45.662 | 268085 | tresaromas | 4 | 1,015 s | 28,559 s |
| tresaromas | 13:44:58.184 | 256017 | cafeteria | 4 | 1,025 s | 27,871 s |

Las dos tareas finalizaron con código 0 y `restauracion_verificada`. Se
verificaron VersionId, SHA-256, 29 migraciones, aislamiento, controles de
negocio, las cuatro fases de lectura del otro negocio y retirada de cada
temporal por nombre y OID. Los tiempos incluyen el arranque de ECS en la
última columna. No se cambió la conexión del POS ni se probó una reapertura.
Se requiere una conciliación independiente al corte para aceptar la pérdida
de datos y el tiempo de recuperación del servicio. El control central se
evalúa por separado.

### Aceptación por negocio

Los objetivos acordados para desarrollo son **15 minutos** hasta poder
operar (RTO) y **5 minutos** de pérdida máxima admisible (RPO). El ensayo
sintético en Chromium mide desde el incidente simulado hasta comprobar
el cobro y el inventario con el servidor de aplicación ya arrancado. El
intervalo entre el corte y el incidente se calcula con el reloj de la base.
El recorrido local con conciliación obtuvo 2,645 s y 0,149 s respectivamente.
La copia quedó bloqueada hasta incorporar el cambio de precio posterior al
corte. Estos tiempos corresponden al escenario sintético.

Para el destino, mide también el aprovisionamiento, la conmutación y la
reapertura. Contrasta la última transacción incluida con la última confirmada
y concilia cualquier diferencia. Los dumps manuales no garantizan un RPO de
cinco minutos durante todo el día. Revisa periódicamente la antigüedad del
último punto recuperable y prueba la recuperación a un instante concreto,
incluida la separación de negocios. Detén la aceptación si falta evidencia o
si se supera cualquiera de los dos límites.

1. Administración de bases y el titular confirman negocio, responsable,
   revisión, ventana, permisos, costo, reversión y retención. Fijan el tiempo
   máximo para recuperar el servicio (RTO) y la pérdida máxima admisible (RPO).
2. Conserva una copia cifrada por base. Registra corte UTC, versión de esquema,
   ampliaciones, versiones de servidor y clientes, clave, VersionId, tamaño y
   SHA-256. Contrasta acceso, TLS, cifrado y retención efectiva con lo acordado.
3. Ensaya cada dirección por separado en una base nueva sin tráfico. Exige
   salida cero, evento final `restauracion_verificada`, las cuatro fases de
   lectura del otro negocio y al menos una lectura solapada. Coteja la
   evidencia con los totales, pagos, saldos y marcadores de cada origen.
   Si necesitas consultar datos adicionales, prepara una recuperación
   aislada supervisada con autorización propia. La CLI retira su temporal.
4. Mide hasta la validación funcional, identifica la última operación
   recuperable y concilia el intervalo perdido y las operaciones posteriores.
   Registra tiempos y pérdida frente a RTO y RPO. Ante una diferencia o un
   fallo, detén el cambio de conexión, conserva origen y respaldo y aísla
   cualquier copia residual. Para revertir usa una aplicación compatible con
   el historial y concilia los cobros antes de reabrir. No sustituyas bases.

### Autorización de una base recuperada

**Instalación inicial.** Con el tráfico detenido, verifica que el registro
central vigente y cada base original coinciden con el inventario aprobado.
Guarda sus respaldos y verifica que las bases están en el mismo clúster.
Solo después, con autorización para ese entorno y la conexión de control
inyectada, ejecuta `npm run migrate:control` antes de renovar todos los
procesos de la aplicación. El primer paso fija las bases presentes por nombre
y OID, identifica la tabla central y asigna una generación por negocio. Una
base ausente queda sin autorización. Repetir la migración conserva los vínculos.
El alta ordinaria requiere crear primero la base y luego registrar el negocio.
Las sesiones emitidas por versiones anteriores requieren volver a ingresar.
La versión de las bases operativas se conserva.

**Cambio planificado en el mismo clúster.** Usa una base nueva y aislada,
creada desde un respaldo confiable. El ensayo de restauración elimina su
temporal. Para abrir otra base conserva la original y procede así.

1. Verifica integridad, versión, estructura, extensiones, restricciones y
   permisos. Suspende solo el negocio afectado en control. Detén sus procesos,
   drena las conexiones, comprueba colas de terminales y concilia pagos
   externos. Impide escrituras, cambios de esquema y uso de secuencias en
   ambas bases hasta terminar la conmutación.
2. Desde el repositorio usa `CONTROL_DATABASE_URL` con un rol de mantenimiento
   autorizado en las tres bases. El origen se toma del registro central. El
   primer comando compara y el segundo repite la comparación antes de cambiar
   el registro. Define `NEGOCIO` y `BASE_RECUPERADA` según el inventario aprobado.

   ```bash
   node scripts/autorizar-recuperacion.js "$NEGOCIO" "$BASE_RECUPERADA"
   node scripts/autorizar-recuperacion.js "$NEGOCIO" "$BASE_RECUPERADA" --apply
   ```

3. La herramienta bloquea escrituras en tablas ordinarias mientras compara
   todas las filas, el historial, secuencias, columnas, restricciones, índices,
   vistas y disparadores de usuario. Incluye tablas nuevas sin
   mantener una lista manual. Si falta el origen autorizado o hay diferencias,
   detén el cambio. Recupera una copia actual o concilia con evidencia independiente
   y repite la verificación. La herramienta no inventa ni reproduce operaciones.
4. Con `aplicado=true`, el registro apunta al destino, cambia la generación de
   acceso e invalida la fecha de respaldo anterior. El negocio sigue suspendido.
   Actualiza la conexión de ese negocio, verifica el destino y los permisos,
   genera un respaldo nuevo y valida revocaciones, dispositivos, turnos,
   saldos y stock. Con aprobación operativa, reactiva el negocio y exige
   nuevo ingreso. Comprueba continuidad del vecino. Para volver al origen
   anterior se exige el mismo procedimiento con los datos vigentes.

**Límites.** Los OID son locales al clúster. Evita restaurar sobre la base en
uso. Un reemplazo de filas en las mismas tablas, la restauración física del
clúster entero o un destino en otro clúster pueden conservar identificadores.
Esos casos y la pérdida del origen requieren una fuente externa vigente de
recuperación y un procedimiento independiente con el tráfico cerrado.
Una copia lógica de control con otro OID de tabla no habilita automáticamente
los negocios. Nunca uses una copia anterior del control como prueba de vigencia.

### Recuperación independiente de control_plane

El ensayo local de 21.03 recuperó por separado ocho tablas de control
sintético con ampliaciones. En AWS dev se observó una tabla pública con
tres registros, dos activos, y ausencia de `plataforma_migraciones`.
Usa como referencia el inventario del destino al momento del corte.
La retención de RDS se verificó en siete días. Queda pendiente el ensayo
independiente del control.

La tarea central de la [imagen candidata](AWS-DEV.md#imagen-y-permisos-del-ensayo-de-recuperación)
usa un rol distinto con permisos limitados a `control_plane/control-*.dump`.
El permiso de escritura exige AES256. El de lectura requiere una versión
concreta. Se inyectan la conexión de control y la de mantenimiento.
Los dos comandos siguientes quedan reservados para una intervención
autorizada tras el despliegue. Antes del segundo, toma la clave y el
VersionId del mismo evento `control_respaldado` y coteja los metadatos en S3.

```bash
bash deploy/aws-dev.sh backup-control --apply
bash deploy/aws-dev.sh restore-control "$clave" "$version" --apply
```

La restauración exige el inventario de control y una base nueva
`restore_control_plane_<uuid>`, excluye tablas operativas y contrasta el
contenido completo del corte. Verifica `temporal_eliminada` por nombre y OID
y `restauracion_verificada` con `coincide=true`. El ensayo se limita a lectura
de la copia y limpieza. Ningún panel se conecta a la temporal y ninguna sesión
recuperada puede usarse en este flujo. Un corte central y los cortes de los
negocios se realizan en transacciones independientes. Comprueba cada asociación
contra el inventario de la misma ventana antes de cambiar conexiones.

El responsable de continuidad debe preparar otra copia cifrada y versionada
del registro central, con sus propios permisos, integridad, custodia, retención,
RTO y RPO. El script de negocios excluye el control. Restaura el control sin
tráfico en un destino distinto, con el panel y las altas cerrados. Verifica
titulares, migraciones de plataforma, ampliaciones, inventario, planes,
asignaciones, suscripciones, altas, casos y auditoría. Concilia el corte con
cada operativa por identificador, nombre y versión, incluidas las suspendidas
y las altas incompletas. Verifica revocaciones sin reactivar sesiones antiguas.
Mide tiempos y pérdida, conserva origen y versiones y documenta la reversión.
Mientras falte esta aceptación, mantén cerrado el panel.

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
