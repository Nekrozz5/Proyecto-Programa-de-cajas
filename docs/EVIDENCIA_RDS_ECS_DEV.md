# Verificación de RDS y ECS en desarrollo

## Contabilidad B / v11 — 11 de diciembre de 2026

La versión `3.7.3` y la migración v11 son cambios de la base común para todos
los negocios. La rama `codex/contabilidad-b-v10` se publicó en GitHub con el
commit `2e10a26`. La imagen `v3.7.3` se publicó en ECR con digest
`sha256:d33466d8c78cad0b2a57d14d808288ab96096299b5921a0220f2c4309395dfd3`.
La red y RDS no requirieron cambios de infraestructura.

- La prueba local `npm run test:postgres` terminó con 26 archivos correctos,
  incluida la confirmación fiscal en dos bases temporales. La compilación de
  producción local y dentro de la imagen terminó correctamente.
- Se restauró de forma aislada el respaldo anterior a v10 de `cafeteria`, clave
  `cafeteria/caja-backup-cafeteria-20261210T211653659Z-a4957270-aaaa-4533-9794-b8fd34577a2a.dump`,
  versión S3 `a3hsE67motjsG6mC0wciOKtxx8l9A.d.`. La tarea ECS
  `a3b9fe82d0e2435b986de11a827da1fc` terminó con código 0: verificó SHA-256,
  nueve migraciones y datos del negocio. Hubo tres lecturas simultáneas
  correctas de `verificacion-rds`. La base temporal
  `restore_cafeteria_103b9e100dfe463fbbd8cfdea3ab9033` fue eliminada.
- Antes de v11, la tarea de respaldo `597e95ffef424031b8407b9c90b8dc1e`
  terminó `2/2`, sin fallos. Ejecución
  `20261211T223340752Z-f3e4088b-15ae-4bb9-895a-16677982f476`:
  `cafeteria` tiene la versión S3 `NABqNeOhFSvblef_nKEnbJvbepJEgb0S` y
  `verificacion-rds` la versión `A3YAq4YI4brEHEmuVD3xZ1Gm9wBvARL7`.
  Una consulta independiente `HeadObject` confirmó ambas versiones, el
  SHA-256 almacenado y cifrado SSE-S3.
- La tarea de migración `c4278b8d25744a51a2bf27ea012f0f65` terminó con
  código 0 y reportó `2/2`: ambos negocios quedaron activos en versión 11.
- `GET /api/health`, `GET /api/configuracion` y `GET /api/caja` devolvieron
  HTTP 200 en los dos hosts. ECS alcanzó un despliegue `COMPLETED` con una
  tarea deseada y una en ejecución antes del apagado.
- `down --yes` eliminó `ProgramaCajasEcsDev`; una consulta posterior confirmó
  que RDS llegó a `stopped`.

La restauración inicial probó el respaldo anterior a v10. El 12 de diciembre
se ensayaron además las dos copias v10 creadas antes de v11. La tarea ECS
`0c271d628061439790f2581b5230581a` restauró `cafeteria` (versión S3
`NABqNeOhFSvblef_nKEnbJvbepJEgb0S`) y la tarea
`702c4b5864d343df8ae61f3ece2d0ccd` restauró `verificacion-rds` (versión
`A3YAq4YI4brEHEmuVD3xZ1Gm9wBvARL7`). Ambas terminaron con código 0:
SHA-256 verificado, historial exacto de diez migraciones, objetos de auditoría
y proveedores presentes, índice v10 presente e índice v11 ausente. Durante
`pg_restore` hubo respectivamente dos y tres lecturas correctas del otro
negocio. Se confirmó la eliminación de las dos bases temporales.

La imagen de ensayo `v3.7.4` (digest
`sha256:41e3e84c06f5aec3e69c7417dd5a45c108660d41df24e691d7410ae1ccfa7d7c`)
se construyó sobre `v3.7.3` sustituyendo únicamente el script de restauración;
los cambios locales de interfaz no entraron en la imagen. El script ahora
acepta explícitamente `v9` o `v10` y el nombre de cualquiera de los dos
negocios verificados. El permiso de la tarea ECS se amplió solo a esos dos
secretos y a esas dos rutas de copias en S3.
Al terminar, `down --yes` eliminó `ProgramaCajasEcsDev` y una consulta
independiente a RDS confirmó `programa-cajas-dev-db` en estado `stopped`.
La API externa de facturación sigue fuera de la fase B.

## Migración general por registro — 10 de diciembre de 2026

La versión `3.7.2` elimina el límite operativo de `migrate cafeteria`.
`migrate --all` respalda y recorre todas las bases registradas, confirma la
versión aplicada y los permisos de la aplicación, y mantiene el estado de cada
negocio. La imagen publicada en ECR tiene digest
`sha256:7ab097b8ab33295e14d8348126f9a3a4a9d43bd9189dca7dcba45a5480230322`.

- `npm run test:all` pasó localmente: pruebas PostgreSQL, 36 pasos de simulación
  y 10 pruebas de navegador. La compilación de producción de `3.7.2` terminó
  correctamente.
- El primer `backup --all` reveló que el rol operativo de `verificacion-rds`
  carecía de lectura sobre `proveedores`; la migración se canceló antes de
  modificar esquemas. Se corrigió la tarea puntual de respaldo para usar la
  conexión de mantenimiento de RDS, validando antes que la URL operativa
  corresponda a la misma base. El servicio web no recibe esas credenciales.
- El segundo respaldo terminó `2/2` en S3, sin fallos, ejecución
  `20261211T025636424Z-c43c38a3-9fc2-4820-87f4-330f314a753d` (UTC).
  Versiones S3 confirmadas: `cafeteria` `Gesf5Vf3L4l7bcmcediii04EbI8ZNQvN` y
  `verificacion-rds` `OurOZLh5MlVhgOhHehVZj.R0qwDdAHk8`.
- La tarea de migración terminó con código 0 y reportó `2/2`: ambos negocios
  en versión 10 y estado `activo`. En ambos hosts, `GET /api/configuracion`
  devolvió `ok: true` y `GET /api/caja` respondió con configuración, categorías
  y usuarios, sin error.
- CloudFormation no cambió las pilas de red ni de RDS. Después de las
  verificaciones, `down --yes` eliminó la pila ECS y RDS alcanzó `stopped`.


## Contabilidad B / v10 — 10 de diciembre de 2026

La v10 contiene correcciones generales del sistema para cualquier negocio. Se
verificó en las dos bases registradas de AWS dev porque cada negocio tiene su
propia base operativa; los nombres citados abajo son casos de prueba, no un
límite de disponibilidad de las funciones.

- Imagen `v3.6.0` publicada en ECR con digest `sha256:8b7ba319a10c31b5c1f835662f2385f55d52df26a598f15c3afd73a470371b1c`.
- Snapshot previo de RDS `programa-cajas-v10-pre-20261210` disponible. `backup --all` guardó dos respaldos en S3 con resultado `ok`: `cafeteria` y `verificacion-rds` (ejecución `20261210T211653659Z-a4957270-aaaa-4533-9794-b8fd34577a2a`).
- La tarea dedicada `migrate cafeteria` aplicó la versión 10. El tenant de prueba `verificacion-rds` se migró con una tarea aislada que usó el propietario de sus tablas (`posadmin`), ya que su rol de aplicación no puede modificar el esquema.
- Lectura posterior en ambas bases: `schema_migrations` llega a 10; existen `proveedores`, `eventos_auditoria`, `movimientos.nro_recibo_interno` y el trigger `movimientos_historia_v10`. En `control_tenants`, ambos registros quedaron `activo` y `schema_version = 10`.
- `/api/health` respondió HTTP 200 antes y después de las migraciones. La API externa de facturación sigue fuera de este alcance.
- El despliegue reutiliza el secreto retenido `programa-cajas/dev/migrations/cafeteria`; la plantilla anterior falló al intentar crearlo por segunda vez. El script de despliegue ahora pasa su ARN existente a CDK.
- Al terminar, `down --yes` eliminó `ProgramaCajasEcsDev` y RDS alcanzó el estado `stopped`. Se conservaron el snapshot y los respaldos de S3.

Pruebas del 28 de noviembre de 2026 (Bolivia), en `us-east-2`, contra
`programa-cajas-dev-db`. Se usó la imagen de ECR `v3.2.1` y se invocó la
aplicación por IP privada desde la VPC con `Host: cafeteria.pos.test`.

## TLS y aprovisionamiento

- El ejecutor `caf0af2ae2824152a8a8e5b6a1aa6313` verificó el certificado del
  servidor con la CA regional de RDS y negoció TLS 1.3 en `control_plane` y
  `negocio_cafeteria`. El security group de RDS acepta TCP 5432 desde el
  security group de la aplicación. El ejecutor `8122dd203602404c844cd3102d43caf5`
  repitió la prueba con `scripts/verify-rds-ssl.js`.
- El ejecutor `2100b5ed0c294ef59d64a03ec008fc62` reaplicó el aprovisionamiento
  dos veces para cada slug, `cafeteria` y `verificacion-rds`. Cada ejecución
  devolvió la versión 5. Se conservaron los UUID de tenant, los conteos de
  usuarios, turnos, movimientos y configuración, el historial de migraciones
  con sus fechas y las credenciales de developer.

## Permisos y reversión

La base de control y el secreto original de `cafeteria` utilizaban `posadmin`.
En la base operativa, `posadmin` posee las tablas y secuencias y conserva acceso
explícito para administración, migraciones y restauración. El segundo tenant
conserva `tenant_verificacion_rds` como propietario de los objetos que creó.
Los roles de aplicación `tenant_cafeteria_app` y `tenant_verificacion_rds_app`
tienen permisos de datos y uso de secuencias en su propia base. `pg_dump` usa
la conexión del tenant y los permisos de lectura de ese rol.

Los ejecutores `6a7b890d083942ac86ed33252b80381d` y
`d16afabc0ab6482cbfc2f0a26556dab4` probaron las credenciales candidatas antes
del cambio de versión. Cada rol se conectó a su base vía TLS 1.3 y recibió
`42501` al conectar a la base del otro tenant. Los permisos de `control_plane`
y `postgres` siguen como estaban. Los roles pueden iniciar sesión en las bases
compartidas por `PUBLIC`. Ambos tenían cero tablas de aplicación accesibles
en las dos bases, incluida `control_tenants`.

El ejecutor `34be98ce2fe84207bc334ebe90701536` movió `AWSCURRENT` en los dos
secretos. El ejecutor `71c84df3cb6f4ad4bcf372026b9101ad` leyó
`database_secret_ref` desde el registro, abrió conexiones nuevas con los
roles de aplicación y obtuvo `42501` en ambos cruces. También repitió el
aprovisionamiento con la conexión de migración separada y obtuvo la versión
5 en los dos tenants.

El ejecutor `6bfd108d50d3471d9285cf884c1a32e0`, con el rol de tarea de la
aplicación, leyó `AWSCURRENT` con y sin indicar la etiqueta. El mismo rol
obtuvo `AccessDeniedException` al pedir `AWSPREVIOUS` o un ID de versión
explícito.

El login privado de `cafeteria` respondió HTTP 200 y la consulta de sesión
validó la cookie antes del cambio (`e7fc9f9066fd4c13a5620be9187994da`) y en
la nueva tarea después del cambio (`2dcd7309f179466f9b67d676e6a12b13`).
Se revisaron 106 eventos de 29 streams de CloudWatch. Hubo cero coincidencias
con los valores de Secrets Manager o con patrones de credenciales.

Para revertir el secreto desde un ejecutor administrativo, mueve `AWSCURRENT`
al ID anterior con `aws secretsmanager update-secret-version-stage`. Pasa el
ID nuevo a `--remove-from-version-id` para que AWS detecte si cambió la versión
desde la verificación.

| Secreto bajo `programa-cajas/dev/tenants/` | `--move-to-version-id` | `--remove-from-version-id` |
| --- | --- | --- |
| `cafeteria` | `b813b2ac-e4ef-4d7b-927b-e54c66eb1b28` | `9652454a-02b8-4a1c-a65c-12d4badcb6a6` |
| `verificacion-rds` | `fbc2363b-34e6-4fba-870b-49494d29f803` | `929a9654-8190-48d1-b576-cbb1e9838460` |

```bash
AWS_PROFILE=pos-aws aws secretsmanager update-secret-version-stage \
  --region us-east-2 --secret-id programa-cajas/dev/tenants/cafeteria \
  --version-stage AWSCURRENT \
  --move-to-version-id b813b2ac-e4ef-4d7b-927b-e54c66eb1b28 \
  --remove-from-version-id 9652454a-02b8-4a1c-a65c-12d4badcb6a6
```

Tras restablecer las versiones anteriores y comprobar conexiones nuevas, la
reversión de permisos de `cafeteria` restaura `CONNECT,TEMPORARY` para `PUBLIC`
en `negocio_cafeteria`. La segunda base ya era privada y conserva esa ACL.

En `negocio_cafeteria`, ejecuta como `posadmin`.

```sql
BEGIN;
GRANT CONNECT, TEMPORARY ON DATABASE negocio_cafeteria TO PUBLIC;
REVOKE CONNECT ON DATABASE negocio_cafeteria FROM tenant_cafeteria_app;
REVOKE USAGE ON SCHEMA public FROM tenant_cafeteria_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public FROM tenant_cafeteria_app;
REVOKE USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public FROM tenant_cafeteria_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM tenant_cafeteria_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE USAGE, SELECT ON SEQUENCES FROM tenant_cafeteria_app;
COMMIT;
```

Para `negocio_verificacion_rds`, mueve primero `AWSCURRENT` con los IDs de
ese tenant. Después ejecuta el `REVOKE CONNECT` y el
`REVOKE USAGE ON SCHEMA` como `posadmin`, cambiando los nombres de la base y
del rol de aplicación. Ejecuta las cuatro sentencias sobre tablas, secuencias
y permisos predeterminados como `tenant_verificacion_rds`. Conserva la ACL
privada de esa base.

## Conexiones

`SHOW max_connections` equivale a 79 en `pg_settings`. PostgreSQL reserva 3
conexiones de superusuario y 2 adicionales. La muestra inicial durante la
sonda mostró 8 procesos en `pg_stat_activity`, 2 de tipo `client backend`.
CloudWatch registró un máximo de 16 `DatabaseConnections` en 30 muestras
horarias de la semana anterior.

Con `PG_POOL_MAX=3`, una tarea tiene un máximo de 11 conexiones para los dos
tenants, con 5 para control y 3 por base operativa. Con una tarea deseada y
`maximumPercent=200`, el presupuesto de despliegue es 22. Se reservaron además
12 conexiones ordinarias para operaciones simultáneas de migración (4),
respaldo y restauración (4) y administración (4). El total presupuestado es
34 de las 74 conexiones ordinarias, con 40 disponibles. Este cálculo supone
un proceso de aplicación por tarea y los dos tenants activos con sus pools
abiertos.

La definición activa `ProgramaCajasEcsDevTaskDefinitionEC225775:4` confirmó
`PG_POOL_MAX=3`. En el despliegue `ecs-svc/6727771544934048119`, el target
group mostró dos tareas saludables simultáneas. La nueva tarea
`533d983745df468c82b2da7814db30f4` entró en ejecución a `00:13:16.417 UTC`,
y la anterior `9abe11c2488d4ebfa38a61f1c727491c` empezó a detenerse a
`00:13:45.865 UTC`. Durante ese intervalo de 29,448 segundos, el máximo
de `DatabaseConnections` en la muestra de un minuto fue 11.

Los ejecutores `237bd3c2737c4c268da4aa3b1892c013` y
`ea6e7e0bf05d469f83068f288ce66aae` llenaron simultáneamente sus tres pools
con límites `[5, 3, 3]`. `pg_stat_activity` registró 22 conexiones de esos
dos ejecutores, 24 clientes en total y 30 procesos incluyendo los internos.

Con el rol de aplicación de `verificacion-rds` y el pool limitado a 3, se
generó un reporte Excel de 366 186 bytes sobre 4 001 movimientos sintéticos y
se cerró el turno 3 en paralelo. Se registró el estado `cerrada`, con 4 060 de
efectivo esperado y declarado, y diferencia cero. Las dos operaciones
tomaron 4,794 segundos en conjunto.

## Respaldo lógico

El ejecutor `cab2ee3e71ac41ca9494ea39a46a421c` usó `pg_dump` y `pg_restore`
16.16. El bucket `programa-cajas-dev-tenant-backups-919800783621` tiene las
cuatro opciones de bloqueo público, versionado, SSE-S3 y una política que
exige transporte cifrado. AWS devolvió `IsPublic=false` para la política del
bucket y `ServerSideEncryption=AES256` para la versión del respaldo.

- Objeto `cafeteria/caja-backup-cafeteria-20261129T000505539Z-67756603-363b-4fb1-94e6-c5697e98cba3.dump`, de 101 269 bytes.
- Versión `4TalJd9rMrbBgbbXfZwJLE8LALTr5NCk`.
- SHA-256 `13af966b61a407d91d71b30827b1f33bdbbee7871144dd8760b37a0322ac3687`, comparado tras descargar esa versión.
- Restaurado en `restore_cafeteria_b1bb734b6b7b`. Coincidieron los conteos de las 27 tablas y las cinco migraciones, y la tabla `usuarios` contenía solo filas del tenant restaurado. `negocio_verificacion_rds` respondió antes y después, en versión 5.
- Después de cambiar el secreto, el ejecutor `e71f752e592c4be89e11ad77854ea259`
  volvió a generar un dump de `cafeteria` con `tenant_cafeteria_app`. El dump de
  comprobación local tenía 101 318 bytes y el segundo tenant siguió respondiendo.
- El ejecutor `93dc776b6ecc42b995fc0e7e48ce8037` eliminó la base temporal de
  restauración tras la comprobación. Se conserva la versión de S3.

## Retención de RDS

`programa-cajas-dev-db` informó un día de retención. El proyecto AWS figura
como `FREE` y `ACTIVE`. En este checkout, el valor por defecto también es
uno y `RDS_BACKUP_RETENTION_DAYS=7` sintetiza siete días. `cdk diff` con change
set marcó que `Postgres9DC8BB04` podría reemplazarse. Se mantuvo la retención
efectiva de un día y quedó pendiente la prueba de recuperación a un punto en
el tiempo con siete días de retención.

### Diagnóstico del 30 de noviembre de 2026

`aws freetier get-account-plan-state` devolvió `PAID` y `ACTIVE`.
En `us-east-2`, `programa-cajas-dev-db` conservaba un día de retención,
`DbiResourceId=db-FNWKNDRORI4NLJ7XU7XRT43SRQ` y el endpoint
`programa-cajas-dev-db.cvya26aya3i8.us-east-2.rds.amazonaws.com:5432`.
La instancia estaba en `stopped`, con `DeletionProtection=true` y
`PendingModifiedValues={}`.

La plantilla del stack anterior `ProgramaCajasDatabaseDev` con ID
`92939b20-e76b-11f1-b00d-06ffec011bbf` tenía `BackupRetentionPeriod: 7`.
El 23 de noviembre a las 18:28:00.909 UTC, CloudFormation registró
`CREATE_FAILED` en `Postgres9DC8BB04`, con `HandlerErrorCode=InternalFailure`,
HTTP 400 de RDS y Request ID `c3f562fd-7eab-4b6f-8771-87ce876471e1`.
El mensaje de RDS fue:

> The specified backup retention period exceeds the maximum available to free tier customers. To remove all limitations, upgrade your account plan.

La plantilla desplegada y la síntesis de un día tienen las mismas propiedades
de RDS. Sus diferencias se limitan a `CDKMetadata.Analytics` y a los acentos
del output `SslMode`. Entre las síntesis de uno y siete días solo cambian
`Postgres9DC8BB04.Properties.BackupRetentionPeriod` y el output
`BackupRetentionDays`.

`cdk diff --method=change-set --exclusively` reprodujo el aviso de posible
reemplazo. El change set de inspección `rds-fase1-detalle-rHKMY5` (ID
`923dceed-7640-4cc6-b8cd-9039c9249f89`) quedó en `CREATE_COMPLETE` y
`AVAILABLE`, sin ejecutarse. Para `Postgres9DC8BB04`, CloudFormation informó
`Action=Modify` y `Replacement=Conditional`. El único detalle de la instancia
fue `BackupRetentionPeriod` de 1 a 7, con `ChangeSource=DirectModification`,
`Evaluation=Static` y `RequiresRecreation=Conditionally`. La evaluación del
valor es estática y la recreación es condicional. La respuesta no expone la
condición interna que resolvería si este cambio recrearía la instancia.

## Estado al cierre

AWS confirmó `desiredCount=0`, `runningCount=0` y `pendingCount=0` en ECS, y
`stopped` en RDS. El identificador físico `db-FNWKNDRORI4NLJ7XU7XRT43SRQ`
se conservó y la protección contra eliminación sigue activa. AWS indicó un
reinicio automático de RDS el 6 de diciembre de 2026 a las `00:25:15 UTC`.

El rol IAM temporal fue eliminado y las dos revisiones del ejecutor quedaron
en `DELETE_IN_PROGRESS`, sin tareas en ejecución. Se conservaron los dos
tenants y el respaldo versionado. El ALB de desarrollo sigue provisionado.

## Validación de respaldos por tenant en S3 del 30 de noviembre de 2026

Las horas de esta sección se expresan en UTC. La operación se ejecutó desde
WSL2 en `/home/jairo/proyectos/programa-cajas` con Docker 29.9.3 y el perfil
del proyecto para `us-east-2`.

### Almacenamiento y despliegue

- S3 devolvió `NoSuchLifecycleConfiguration` antes del cambio. El bucket
  contenía una versión histórica de `cafeteria` del 29 de noviembre.
- Se importaron el bucket y su política `RequireTLS` en
  `ProgramaCajasBackupDev`. Se corrigió el primer intento de actualización,
  que había intentado crear la política ya existente. El diff posterior a la
  importación de la política solo añadió el lifecycle al bucket.
- A las 16:30:08 CloudFormation registró la actualización. Terminó en
  `UPDATE_COMPLETE` con protección de terminación. S3 confirmó las cuatro
  opciones de bloqueo público, `IsPublic=false`, `RequireTLS`, versionado
  `Enabled`, `AES256`, bloqueo de SSE-C y lifecycle de 90/30/7 días con
  limpieza de marcadores expirados.
- Next.js compiló dentro del build Docker autorizado. ECR publicó `v3.3.3`
  a las 16:28:59 con digest
  `sha256:9359c29ee2806f2bbb2eade61b42406481f941582e87663affbac1f17a83a178`.
- Pasaron `bash -n`, `node --check`, la síntesis de ambos stacks y
  `git diff --check`. Las comprobaciones de entrada rechazaron la restauración
  sin `--apply` y el lote sin `BACKUP_S3_BUCKET` antes de conectarse.
- La revisión de ECS se desplegó y el servicio alcanzó una tarea deseada y una
  activa. Se verificó por `HeadObject` que la versión histórica de
  `cafeteria` sigue accesible, con 101.269 bytes y SSE-S3.
- La tarea `8c1bf72a9a4c4d4a97a02d90508d2fb5` verificó a las 16:35:13.749
  que el rol de mantenimiento se conecta a `postgres` con `CREATEDB` y
  carece de acceso de lectura a la tabla del registro central.

### Respaldo de las bases operativas

La tarea `94949284b01d44f19d8b36181cca89df` terminó con código 0. Registró
2 éxitos y 0 fallos bajo la ejecución
`20261130T163510170Z-d5d36a86-906e-4f8c-8475-04d48cba30ff`.
Ambos objetos tienen la clave `<slug>/caja-backup-<slug>-<ejecución>.dump`.
Una consulta independiente a S3 confirmó las versiones, `AES256` y el
SHA-256 almacenado. S3 registró ambos objetos a las 16:35:12.

| Tenant | VersionId | Bytes | SHA-256 en base64 |
| --- | --- | ---: | --- |
| `cafeteria` | `ECs_HJORKgNS33tTAE0lpucUzzHsS77i` | 101357 | `+XtKIR6Lv8/ri2xts/YeSCeOGdoL5GinPgqFcOcf+VQ=` |
| `verificacion-rds` | `1tUN36jeNUS5yyKi5xfdVbiWaLgWLndU` | 138719 | `x7TImuwbC/bEj+YUJlhJNWbt1GfQyFztWwD17cJkMuM=` |

### Restauración aislada y continuidad

La tarea `29a9d13814b848e49c8295f92d541b9b` terminó con código 0. A las
16:37:25.689 verificó el SHA-256 de la versión `ECs_HJORKgNS33tTAE0lpucUzzHsS77i`
descargada de S3. Restauró en
`restore_cafeteria_27e0d5812dae49b6913eb7449cec6a15`,
con `pg_restore` entre las 16:37:26.092 y las 16:37:26.665. El resultado
confirmó cinco migraciones, presencia de cajas, un usuario muestreado de
`cafeteria` y cero usuarios de otros tenants. La base temporal se eliminó a
las 16:37:26.796.

La consulta con el rol de aplicación de `verificacion-rds` verificó la
identidad de la base, una caja activa y la presencia de usuarios propios.

| Fase | Inicio UTC | Fin UTC | Resultado |
| --- | --- | --- | --- |
| Antes de la restauración | 16:37:25.727 | 16:37:25.760 | OK |
| Durante la transacción de restauración | 16:37:26.369 | 16:37:26.370 | OK |
| Durante la misma transacción de restauración | 16:37:26.624 | 16:37:26.625 | OK |
| Después de la restauración | 16:37:26.698 | 16:37:26.701 | OK |
| Después de eliminar la base temporal | 16:37:26.829 | 16:37:26.859 | OK |

### Estado al cierre

ECS quedó con 0 tareas deseadas y 0 activas. RDS quedó en `stopped` a las
16:44:05. Una consulta posterior confirmó que las dos versiones nuevas
seguían accesibles en S3 con RDS detenido. Se conservaron los stacks,
las definiciones de tarea y el rol de mantenimiento.

## Cambio directo de retención de RDS del 30 de noviembre de 2026

Desde WSL se verificaron `docker info` y `aws.exe sts get-caller-identity` antes
de operar. La consulta inicial en `us-east-2` confirmó que
`programa-cajas-dev-db` estaba en `stopped`, con retención de 1 día,
`DbiResourceId=db-FNWKNDRORI4NLJ7XU7XRT43SRQ`, endpoint
`programa-cajas-dev-db.cvya26aya3i8.us-east-2.rds.amazonaws.com:5432`,
`DeletionProtection=true` y `PendingModifiedValues={}`. Se presentó el impacto
de costos y se obtuvo autorización explícita antes de arrancar la instancia.

RDS aceptó `StartDBInstance` y se esperó hasta `available`. En ese estado se
confirmaron de nuevo la retención de 1 día, el identificador, el endpoint,
la protección contra eliminación y la ausencia de cambios pendientes.
Se llamó a `ModifyDBInstance` con `DBInstanceIdentifier`,
`BackupRetentionPeriod=7` y `ApplyImmediately=true`, sin solicitar cambios en
otras propiedades. Una consulta posterior confirmó 7 días efectivos,
`available`, el mismo identificador y endpoint, `DeletionProtection=true` y
`PendingModifiedValues={}`.

Luego RDS aceptó `StopDBInstance`. La consulta final, realizada alrededor de
las 19:38 UTC, confirmó `stopped`, retención efectiva de 7 días,
`DbiResourceId=db-FNWKNDRORI4NLJ7XU7XRT43SRQ`, el mismo endpoint,
`DeletionProtection=true` y `PendingModifiedValues={}`. No hubo bloqueos.

No se ejecutó el change set de CloudFormation. El cambio directo crea drift
respecto de la plantilla desplegada que declara 1 día de retención. Queda
pendiente una revisión separada para reconciliar CDK y CloudFormation.

## Ventana restaurable y PITR del 30 de noviembre de 2026

Consulta de solo lectura en `us-east-2` mediante `DescribeDBInstances` y
`DescribeDBInstanceAutomatedBackups`, alrededor de las 19:55 UTC:

| Dato | Valor observado |
| --- | --- |
| Instancia original | `programa-cajas-dev-db` (`db-FNWKNDRORI4NLJ7XU7XRT43SRQ`) |
| Estado original | `stopped`; endpoint sin cambios; `DeletionProtection=true`; sin modificaciones pendientes |
| Retención configurada y efectiva | 7 días en ambas respuestas de RDS |
| Estado de respaldos automáticos | `active` |
| Primer punto restaurable UTC | `2026-11-23T18:36:08.479Z` |
| Último punto restaurable UTC | `2026-11-30T16:36:21Z` |
| Cobertura histórica observada | 6 días, 22 horas y 12,521 segundos entre ambos límites |

Los siete días son la **política de retención** de la instancia original; no
constituyen por sí solos siete días completos de historial. El intervalo
anterior es la **cobertura disponible** que RDS informó en esta consulta.
La última hora restaurable precede la consulta porque la instancia original
está detenida.

Se seleccionó `2026-11-29T12:00:00Z` para la prueba PITR. Está dentro del
intervalo publicado y, a las 19:55 UTC del 30 de noviembre, tenía 31 horas y
55 minutos de antigüedad. Con autorización explícita se creó
`programa-cajas-dev-pitr-20261129-1200` en `us-east-2`, identificador físico
`db-XYUITJ5ZB6KN5FBIYFTOUSAX3U`. RDS registró el evento de restauración
para ese punto a las `2026-11-30T20:04:31.794Z`.

La instancia restaurada usó el grupo de subredes aisladas de la original,
`PubliclyAccessible=false`, cifrado de almacenamiento y el mismo grupo de
parámetros. Un security group exclusivo solo permitió TCP 5432 desde el grupo
exclusivo de una tarea ECS puntual. La aplicación y sus DNS no apuntaron al
destino temporal. RDS llegó a `available` antes de ejecutar la verificación.

La primera tarea de lectura (`fdd1d51cfff944d19b61d04379321a45`) terminó
con código 1 y PostgreSQL `28P01`. El secreto de mantenimiento se creó después
del punto restaurado, lo que es compatible con ese rechazo de autenticación;
no se determinó la causa exacta. La segunda tarea
(`ba7c4626863b43408207aa1dce8a9c76`) utilizó el secreto de aplicación
creado antes de ese punto y terminó con código 0. La tarea sustituyó el host
por el endpoint temporal sin mostrar credenciales y verificó TLS y
`BEGIN READ ONLY` en las tres bases.

| Base restaurada | Lectura UTC | Resultado |
| --- | --- | --- |
| `control_plane` | `2026-11-30T20:13:05.366Z` | Dos tenants esperados, ambos con `schema_version=5` |
| `negocio_cafeteria` | `2026-11-30T20:13:05.489Z` | Cinco migraciones, 1 usuario propio, 0 ajenos, 1 caja física |
| `negocio_verificacion_rds` | `2026-11-30T20:13:05.607Z` | Cinco migraciones, 2 usuarios propios, 0 ajenos, 1 caja física |

**PITR exitosa:** el punto de más de 24 horas se restauró y las tres bases
pasaron la verificación de solo lectura. Se solicitó `DeleteDBInstance` con
`SkipFinalSnapshot=true` y `DeleteAutomatedBackups=true` para el destino
temporal. La consulta final encontró solamente la instancia original,
`stopped`, con el mismo `DbiResourceId` y siete días de retención. RDS ya no
encontró la instancia PITR; ambos security groups temporales se eliminaron y
la tarea verificadora quedó `STOPPED` con código 0. El estado final del recurso
temporal es **eliminado**. La restauración lógica de dumps versionados en S3,
documentada arriba, es evidencia independiente de esta prueba PITR.

## CDK y vista previa de reconciliación del 30 de noviembre de 2026

Se cambió el valor predeterminado de `RDS_BACKUP_RETENTION_DAYS` en
`infra/lib/database-stack.js` de 1 a 7. Con la variable ausente, la síntesis
de `ProgramaCajasDatabaseDev` declara `BackupRetentionPeriod: 7` en
`Postgres9DC8BB04` y `BackupRetentionDays: "7"`. Conserva el ID lógico,
`DBInstanceIdentifier=programa-cajas-dev-db`, `DeletionProtection=true`,
`DeletionPolicy=Snapshot`, `UpdateReplacePolicy=Snapshot`, el secreto
`programa-cajas/dev/rds-master` y `PostgresSecretAttachment75CD6F6F` con
`TargetId: Ref Postgres9DC8BB04`. Frente a la plantilla desplegada, la
síntesis cambia la retención y su output, omite `CDKMetadata` y corrige los
acentos del output `SslMode`. Desplegar de nuevo una plantilla que declare
1 día puede reducir la retención efectiva de RDS y acortar la ventana PITR.

La detección formal `DetectStackDrift` en `us-east-2` terminó con
`DETECTION_COMPLETE`, `StackDriftStatus=DRIFTED` y dos recursos modificados;
ID `5e034670-ecfd-11f1-9e4f-06475fccde81`, marca UTC
`2026-11-30T20:33:57.335Z`:

| Recurso | Estado y diferencia formal |
| --- | --- |
| `Postgres9DC8BB04` | `MODIFIED`; `/BackupRetentionPeriod`: esperado `1`, real `7`; las demás propiedades comprobadas coinciden. |
| `PostgresParameters8EA48B37` | `MODIFIED`; `/Parameters`: CloudFormation informó esperado `{}` y real `null` en la diferencia, aunque `ExpectedProperties` contiene `rds.force_ssl=1` y `ActualProperties` omite `Parameters`. Una consulta directa `DescribeDBParameters` devolvió `rds.force_ssl=1`, `Source=system`. |
| `PostgresSubnetGroup9F8A4D6E` | `IN_SYNC`, sin diferencias. |
| Secreto `ProgramaCajasDatabaseDevPostgresSecretE6AE770B3fdaad7efa858a3daf9490cf0a702aeb` | `IN_SYNC`, sin diferencias. |
| `PostgresSecretAttachment75CD6F6F` | `NOT_CHECKED` en `DescribeStackResource`; no aparece entre los recursos evaluados por `DescribeStackResourceDrifts`. |

Se creó **solo para inspección** el change set
`rds-seven-revert-drift-20261130`, ID
`512d198a-1f3a-4853-bf9b-a2c2333487c5`, con
`ChangeSetType=UPDATE`, `DeploymentMode=REVERT_DRIFT`, plantilla sintetizada
y valor anterior del parámetro `BootstrapVersion`. `DescribeChangeSet` devolvió
`CREATE_COMPLETE`, `ExecutionStatus=AVAILABLE`, `StackDriftStatus=DRIFTED` y
las siguientes tres entradas de recursos. La [respuesta JSON completa](EVIDENCIA_REVERT_DRIFT_RDS_DEV_2026-11-30.json)
conserva los contextos anteriores, posteriores y de la última plantilla:

| Recurso | Acción, reemplazo y detalle |
| --- | --- |
| `CDKMetadata` | `Remove`, `PolicyAction=Delete`, `Replacement=False`, `ResourceDriftStatus=UNSUPPORTED`; sin `Scope` ni detalles. Se debe a que la síntesis local omite ese recurso. |
| `Postgres9DC8BB04` | `SyncWithActual`, `ResourceDriftStatus=MODIFIED`, `Scope=[Properties]`. Único detalle: `/Properties/BackupRetentionPeriod`, `BeforeValue=7` desde `ACTUAL_STATE`, `AfterValue=7` desde `TEMPLATE`, `PreviousValue=1`, `ActualValue=7`, `AttributeChangeType=SyncWithActual`, `ChangeSource=DirectModification`, `Evaluation=Static`, **`RequiresRecreation=Conditionally`**. `ResourceChange.Replacement` no fue informado. |
| `PostgresParameters8EA48B37` | `Modify`, `Replacement=False`, `ResourceDriftStatus=MODIFIED`, `Scope=[Properties]`. Único detalle: `/Properties/Parameters`, `BeforeValue={}` desde `ACTUAL_STATE`, `AfterValue={"rds.force_ssl":"1"}` desde `TEMPLATE`, `PreviousValue={"rds.force_ssl":"1"}`, `ActualValue={}`, `AttributeChangeType=Modify`, `ChangeSource=DirectModification`, `Evaluation=Static`, `RequiresRecreation=Never`. |

El change set no contiene entradas para `PostgresSecretAttachment75CD6F6F`,
el secreto ni el grupo de subredes. La asociación existente sigue en
`CREATE_COMPLETE` y su plantilla conserva `SecretId: Ref` del mismo secreto y
`TargetId: Ref Postgres9DC8BB04`. Esto no elimina el riesgo de un efecto
indirecto sobre la asociación si RDS se recreara.

**Ejecución bloqueada:** la vista previa todavía marca la recreación de RDS
como condicional y afecta al grupo de parámetros y a `CDKMetadata`. Por tanto,
no hay evidencia suficiente de una reconciliación ejecutable que garantice
conservar `DbiResourceId=db-FNWKNDRORI4NLJ7XU7XRT43SRQ`. No se ejecutó el
change set, `cdk deploy` ni ninguna operación que arranque o modifique RDS.

### Análisis adicional de la vista previa, sin cambios en AWS

El grupo `PostgresParameters8EA48B37` tiene la misma definición en la
plantilla desplegada y en la síntesis: `Family=postgres16`, la misma
descripción y `Parameters={"rds.force_ssl":"1"}`. En el change set,
`PreviousDeploymentContext` y `AfterContext` conservan esa propiedad;
`BeforeContext` informa `Parameters={}`. RDS devolvió el valor efectivo
`rds.force_ssl=1` con `Source=system`, ningún parámetro con `Source=user` y
`ParameterApplyStatus=in-sync` en la instancia. Por ello, la modificación
procede de la comparación del drift, no de un cambio de plantilla. La
interpretación de que CloudFormation compara ajustes de usuario y omite el
valor del sistema es una inferencia compatible con estas respuestas; la
respuesta de drift no explica su implementación interna.

`CDKMetadata` no representa una configuración física de RDS. La plantilla
desplegada contiene `Analytics` y la vista previa anterior propuso `Remove`
porque la síntesis se hizo con `--no-version-reporting`, que omitió el
recurso. Al sintetizar de nuevo sin esa opción, `CDKMetadata` reaparece,
pero su cadena `Analytics` difiere de la desplegada. El recurso figura como
`UNSUPPORTED` para drift; no hay un valor real independiente de `Analytics`
con el cual compararlo. Conservar exactamente el recurso desplegado en la
plantilla candidata evitaría esta diferencia de metadatos. También difieren
los acentos del output `SslMode`; esa diferencia no generó una entrada de
recurso en el change set.

No se creó otra vista previa `REVERT_DRIFT`: conservar la declaración explícita
`rds.force_ssl=1` mantiene la modificación del grupo en la reconciliación de
drift. Omitir `Parameters` igualaría lo que CloudFormation ve hoy, pero
eliminaría la garantía declarativa de TLS y dependería del valor predeterminado
del motor. Eliminar solo la diferencia de `CDKMetadata` no satisface el
criterio de una vista previa limitada a RDS.

El esquema del tipo `AWS::RDS::DBInstance` obtenido con `DescribeType` incluye
`/properties/BackupRetentionPeriod` en `conditionalCreateOnlyProperties`.
Esto coincide con `RequiresRecreation=Conditionally` para
`Postgres9DC8BB04`, incluso cuando el valor real y el deseado son 7. La
[referencia de la propiedad](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-rds-dbinstance.html#cfn-rds-dbinstance-backupretentionperiod)
indica que su actualización puede causar interrupciones, pero esa referencia
no elimina la condición del change set concreto. `GetStackPolicy` no devolvió
una política de stack. Una barrera concreta antes de cualquier ejecución sería
una política de CloudFormation con `Deny` para `Update:Replace` y
`Update:Delete` sobre `LogicalResourceId/Postgres9DC8BB04`, comprobada con
`GetStackPolicy` y sin una política temporal que la sustituya. Esa barrera
impediría el reemplazo; no garantizaría que el change set termine bien.
Hasta entonces, el riesgo de reemplazo y los cambios del grupo siguen
bloqueando la ejecución.
