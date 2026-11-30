# Verificación de RDS y ECS en desarrollo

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
