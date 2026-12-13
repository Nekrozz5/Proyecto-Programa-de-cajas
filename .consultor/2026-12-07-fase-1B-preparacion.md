# Fase 1B · Preparación del ensayo de restauración de `cafeteria`

Proyecto `195920580707`, región `us-east-2`, 7 de diciembre de 2026. La fase 1A sigue cerrada y sirve de referencia de código y alcance. La evidencia de noviembre corresponde al proyecto `919800783621`. Esta preparación incluyó lecturas de metadatos del destino y la escritura de este informe. El entorno quedó encendido y el ensayo queda pendiente de autorización.

## Comprobaciones previas

Las horas de AWS son UTC y corresponden a la ventana de consulta de esta sesión.

| Requisito | Estado y evidencia | Dato pendiente y responsable |
| --- | --- | --- |
| WSL y Docker | **VERIFICADO**. Directorio físico `/home/jairo/proyectos/programa-cajas`, kernel WSL2 y AWS CLI Linux en `/usr/local/bin/aws`. El operador aportó respuesta de `docker info`, servidor `29.10.1`, a las **22:09:07 UTC** (`18:09:07 -04`). | — |
| Identidad | **VERIFICADO**. El guard de `deploy/lib/aws-guard.sh` se comprobó por presencia de variables, sin leer sus valores. STS devolvió `arn:aws:iam::195920580707:user/jairo-admin`, coincidencia exacta con `deploy/aws-dev.sh:31-36`, antes de consultar recursos. Primera llamada a las **22:09:27 UTC**, sin conectividad al endpoint de autenticación desde el sandbox. La repetición con red autorizada devolvió el ARN entre **22:09:27 y 22:10:04 UTC**. Todas las llamadas usaron `AWS_PROFILE=jairo-admin`, `--profile jairo-admin` y `--region us-east-2`. | — |
| Output desplegado | **VERIFICADO**. `cloudformation describe-stacks`, **22:10:04–22:11:18 UTC**. `ProgramaCajasEcsDev` estaba `UPDATE_COMPLETE`. `RestoreTaskDefinitionArn` = `arn:aws:ecs:us-east-2:195920580707:task-definition/ProgramaCajasEcsDevRestoreTaskEA92C2AA:4`. Clúster `ProgramaCajasEcsDev-ClusterEB0386A7-LWKFqMfVZRP2`. | Volver a leer el output tras autorizar cualquier revisión nueva. |
| Revisión, imagen y roles de ECS | **VERIFICADO**. `ecs describe-task-definition` del ARN del output, **22:11:18–22:11:54 UTC**. Familia `ProgramaCajasEcsDevRestoreTaskEA92C2AA`, revisión `4`, estado `ACTIVE`. `App` usa `195920580707.dkr.ecr.us-east-2.amazonaws.com/programa-cajas:v3.5.7` y declara `node scripts/restore-postgres.js`. Rol de tarea `arn:aws:iam::195920580707:role/ProgramaCajasEcsDev-RestoreTaskTaskRoleA2B3FC9A-FIWu1ba8HSEY`. Rol de ejecución `arn:aws:iam::195920580707:role/ProgramaCajasEcsDev-RestoreTaskExecutionRole2FC1DC6-NzogNDVJKEzS`. Grupo de logs `/ecs/programa-cajas-dev`, prefijo `app`. | **NO VERIFICADO** el conjunto de permisos efectivos de estos roles y del operador. En una revisión previa, el operador de AWS puede acreditar los grants efectivos aplicables a la versión del objeto, la sonda, la extracción de imagen, la inyección de secretos y los logs, además del permiso de lanzamiento y `PassRole`. Declaración local en `infra/lib/ecs-stack.js:84-100,150-198`. |
| Digest de la etiqueta | **VERIFICADO**. `ecr describe-images` del registro `195920580707`, repositorio `programa-cajas`, etiqueta `v3.5.7`, **22:11:54–22:12:05 UTC**. Digest `sha256:f8804f7a406b78e3fd9afa6b933951e4aa4e3ba8b8a966939ba88ab1c87955fa`, tipo `application/vnd.oci.image.index.v1+json`. | El digest de `App` en ejecución se recoge en el ensayo. Si ECS reporta el manifiesto de plataforma, cotejarlo como miembro del índice aprobado para esa plataforma. |
| Estado de RDS | **VERIFICADO**. `rds describe-db-instances`, **22:10:04–22:11:18 UTC**. `arn:aws:rds:us-east-2:195920580707:db:programa-cajas-dev-db` estaba `available`, PostgreSQL `16.13`, privado, TCP `5432`, VPC `vpc-0d0b4348f8ee8a6ed`, SG `sg-063baa81789f61ca6`. Se observó el hostname de RDS para el cotejo privado del operador. | **NO VERIFICADO** destino real de las sesiones, conectividad efectiva desde la tarea y margen de conexiones, CPU y disco para el ensayo. El operador puede cotejar el endpoint y permisos de red con la configuración desplegada y aportar métricas que ya tenga disponibles. |
| Inyección de secretos y bucket | **VERIFICADO**. `ecs describe-task-definition`, **22:11:18–22:11:54 UTC**. `CONTROL_DATABASE_URL` referencia `programa-cajas/dev/app-JRkMEF`, campo `CONTROL_DATABASE_URL`. `RESTORE_DATABASE_URL` referencia `programa-cajas/dev/restore-admin`, campo `connectionString`. Ambas referencias son de `195920580707` y `us-east-2`. `App` declara `BACKUP_S3_BUCKET=programa-cajas-dev-tenant-backups-195920580707`. | **NO VERIFICADO** la resolución de las referencias, los destinos de conexión o los privilegios PostgreSQL. La sonda resuelve su referencia desde `control_tenants` en ejecución. El operador puede acreditar estos puntos con las sesiones autorizadas descritas abajo. |
| Respaldo exitoso específico | **VERIFICADO** mediante el evento `ok` de `cafeteria` aportado por el operador, registrado en CloudWatch a las **2026-12-07T21:18:38.990Z**. Clave `cafeteria/caja-backup-cafeteria-20261207T211838064Z-7fb5a43b-728b-402e-abeb-54cb6d5a105c.dump` y `VersionId` `VjsRZcDhoAfxU9W.OevaqIKV_Vs9lV86`. S3 confirmó esa pareja dentro del bucket de destino. | — |
| Versión S3, tamaño y SHA-256 | **VERIFICADO**. Una llamada `s3api head-object` con checksum habilitado, **2026-12-07T22:22:34Z–22:22:35Z**, después de verificar nuevamente el ARN exacto por STS a las **22:22:34 UTC**. Bucket `programa-cajas-dev-tenant-backups-195920580707`, propietario esperado `195920580707`. S3 devolvió `VersionId` `VjsRZcDhoAfxU9W.OevaqIKV_Vs9lV86`, coincidencia exacta, **90 595 bytes**, `ChecksumSHA256` `PrvH+3pegt6BqD7mYqqpNOhwITILdH8FQnp9Pn/0Pw0=`, tipo `FULL_OBJECT` y cifrado `AES256`. `LastModified` fue `2026-12-07T21:18:39Z`. | **NO VERIFICADO** el hash calculado sobre el cuerpo. La tarea deberá comprobarlo durante el ensayo. |
| Preparación de la comprobación v9 | **VERIFICADO** por lectura local. La revisión del flujo y la propuesta SQL se documentan abajo. | **NO VERIFICADO** en el dump y en la temporal. Para acreditar v9 en el ensayo, el operador debe aprobar el cambio de imagen y la revisión que lo incorpore. |

Una etiqueta ECR describe el estado de la referencia en el momento de la consulta. El ARN de la tarea ejecutada, su `taskDefinitionArn`, el `imageDigest` de `App` y su código de salida se recolectan luego con `ecs describe-tasks` acotado al clúster y a esa tarea. [Referencia de ECS](https://docs.aws.amazon.com/cli/latest/reference/ecs/describe-tasks.html) · [Referencia de ECR](https://docs.aws.amazon.com/cli/latest/reference/ecr/describe-images.html)

### Cotejo del dump por versión

La línea del productor vincula `tenant = cafeteria` y `estado = ok` con `ejecucion`, `key` y `versionId`. La clave debe ser exactamente `cafeteria/caja-backup-cafeteria-<ejecucion>.dump`, y la versión debe ser no nula y distinta del literal `null`. La línea habitual contiene clave y versión. El tamaño y el checksum se extraen de S3. El productor solicita SHA-256 de objeto completo en un único PUT SSE-S3 y exige confirmación de la versión y del SHA-256 antes del `ok`. Fuentes locales `scripts/backup-postgres.js:87-124,189-197,227-236` y `docs/RESPALDOS_S3.md:97-124`.

Se ejecutó la única tentativa autorizada, con `AWS_MAX_ATTEMPTS=1`, para la clave y el `VersionId` del evento. Se leyeron solo metadatos. El costo estimado para una petición S3 Standard fue **USD 0,0000004** antes de descuentos, a USD 0,0004 por mil solicitudes GET y otras lecturas. La respuesta acotada devolvió `StorageClass` sin valor y el cargo efectivo sigue pendiente. [Tarifas de S3](https://aws.amazon.com/s3/pricing/) · [Referencia de `head-object`](https://docs.aws.amazon.com/cli/latest/reference/s3api/head-object.html)

```bash
AWS_MAX_ATTEMPTS=1 AWS_PROFILE=jairo-admin aws s3api head-object \
  --profile jairo-admin --region us-east-2 --no-cli-pager \
  --bucket programa-cajas-dev-tenant-backups-195920580707 \
  --expected-bucket-owner 195920580707 --key "$clave" --version-id "$version_id" \
  --checksum-mode ENABLED \
  --query '{Version:VersionId,Bytes:ContentLength,SHA256:ChecksumSHA256,TipoChecksum:ChecksumType,Cifrado:ServerSideEncryption,Clase:StorageClass,Modificado:LastModified}'
```

La respuesta cumple el cotejo previo de versión, tamaño positivo, SHA-256 en base64, tipo `FULL_OBJECT` y cifrado `AES256`. El tiempo de modificación es corroboración auxiliar. La tarea comprobará el hash de los bytes que reciba durante el ensayo.

### Lecturas PostgreSQL si el operador ya dispone de sesiones autorizadas

**NO VERIFICADO** que existan sesiones accesibles en esta preparación. Los bloques son `SELECT` parametrizados para las sesiones ya abiertas del operador. Los parámetros se resuelven localmente a partir de las referencias que el operador ya tenga autorizadas. Compartir solo booleanos, conteos y hora. El cotejo de endpoint corresponde al operador, usando el destino efectivo y el par IP/puerto de la sesión frente al endpoint privado de RDS y su resolución vigente. En cada sesión, este bloque comprueba IP, puerto y uso de TLS. La configuración del cliente aporta aparte la evidencia de validación del certificado y hostname.

```sql
SELECT COALESCE(inet_server_addr() = ANY ($1::inet[])
                AND inet_server_port() = $2::integer, false) AS endpoint_coincide,
       EXISTS (SELECT 1 FROM pg_catalog.pg_stat_ssl
               WHERE pid = pg_backend_pid() AND ssl) AS usa_tls;
```

En una sesión de mantenimiento preexistente bajo el rol de `restore-admin`, esperar `true` en todos los campos. `CREATEDB`, `CONNECT` e identidad del rol acreditan prerrequisitos. La creación, propiedad y administración de la temporal se observan durante el ensayo. En una sesión de administración ya abierta en cada base protegida, ejecutar también el segundo bloque, esperando `0`. La evaluación por catálogo cubre privilegios de tabla, columna y propietario mediante las funciones de permisos. Revisar por separado membresías que permitan `SET ROLE` y funciones `SECURITY DEFINER` si existen para ese rol.

```sql
SELECT current_database() = 'postgres' AS base_mantenimiento,
       session_user = 'programa_cajas_restore'
         AND current_user = session_user AS identidad_esperada,
       rolcanlogin AND rolcreatedb AND NOT rolsuper AND NOT rolinherit
         AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls AS atributos,
       has_database_privilege(current_user, current_database(), 'CONNECT') AS puede_conectar,
       NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS grupo
                   WHERE grupo.rolname IN ('rds_superuser', 'rdsadmin', 'pg_read_all_data', 'pg_write_all_data')
                     AND pg_has_role(current_user, grupo.oid, 'MEMBER')) AS sin_roles_elevados
FROM pg_catalog.pg_roles WHERE rolname = current_user;

SELECT count(*)::integer AS relaciones_public_con_privilegios
FROM pg_catalog.pg_class AS c
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
  AND (has_table_privilege('programa_cajas_restore', c.oid,
                           'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege('programa_cajas_restore', c.oid,
                                   'SELECT, INSERT, UPDATE, REFERENCES'));
```

En control, esperar `2`, `2` y `true`, respectivamente. `$1` y `$2` son las formas autorizadas de la referencia de la sonda, por nombre y por ARN, deducidas de su recurso autorizado. Si se dispone de una sola forma, usarla en ambos parámetros. El cotejo con la política desplegada permite aclarar el permiso de resolución. En la sesión ya abierta con el rol de aplicación de `verificacion-rds`, usar el nombre de base y UUID conocidos del registro como `$1` y `$2` del segundo bloque. Esperar tres `true`.

```sql
SELECT count(*)::integer AS tenants_activos,
       count(DISTINCT database_name)::integer AS bases_distintas,
       COALESCE(bool_or(database_secret_ref IN ($1::text, $2::text))
                FILTER (WHERE slug = 'verificacion-rds'), false) AS referencia_sonda_coincide
FROM public.control_tenants
WHERE estado = 'activo' AND slug IN ('cafeteria', 'verificacion-rds');

SELECT current_database() = $1 AS base_correcta,
       EXISTS (SELECT 1 FROM public.cajas_fisicas WHERE activa = 1) AS caja_operativa,
       EXISTS (SELECT 1 FROM public.usuarios WHERE tenant_id = $2::uuid) AS usuario_del_tenant;
```

Fuentes `database/migraciones-control.js:12-24`, `server/tenancy/tenant-registry.js:32-62,87-104`, `scripts/restore-postgres.js:48-66,169-178` y `docs/RESPALDOS_S3.md:56-78`. [Funciones de información y permisos de PostgreSQL 16](https://www.postgresql.org/docs/16/functions-info.html)

## Propuesta para acreditar v9 antes de borrar la temporal

**VERIFICADO** en el código local. `validarRestaurada` compara la base y hace comprobaciones básicas de esquema y datos. El historial de migraciones se reduce a un conteo. La migración 9 reemplaza el `CHECK` de tipos de inventario, elimina dos tablas y cuatro columnas, convierte los productos `directo` a `libre` inactivo e inactiva los combos afectados. La evidencia de qué filas eran `directo` o qué combos se vieron afectados requeriría una referencia anterior a v9. El criterio propuesto comprueba el estado estructural y que queden cero productos `directo`. Fuentes `scripts/restore-postgres.js:140-157,195-225` y `database/migraciones-tenant.js:577-624`.

Extender `validarRestaurada` para reservar un cliente del mismo pool `destino` con `destino.connect()`. Ejecutar la lectura actual y este `SELECT` con ese mismo cliente, después de que finalice correctamente `restaurarMientrasSeLee`. Pasar `nombre` y el OID capturado tras crear la temporal como `$1` y `$2`. El chequeo debe terminar antes de salir al `finally` que llama a `leerSegundo('despues')`. La comparación del `CHECK` corresponde a su expresión de catálogo en PostgreSQL 16, ignorando espacios y paréntesis de presentación. Una expresión distinta debe fallar y quedar visible como booleano falso. [Catálogo `pg_constraint`](https://www.postgresql.org/docs/16/catalog-pg-constraint.html)

```sql
SELECT current_database() = $1 AS base_correcta,
       EXISTS (SELECT 1 FROM pg_catalog.pg_database
               WHERE datname = current_database() AND oid = $2::oid) AS oid_correcto,
       (SELECT count(*)::integer FROM public.schema_migrations) AS migraciones,
       COALESCE((SELECT array_agg(version ORDER BY version) = ARRAY[1,2,3,4,5,6,7,8,9]
                 FROM public.schema_migrations), false) AS historial_1_a_9,
       to_regclass('public.movimientos_productos_directos') IS NULL AS sin_movimientos_directos,
       to_regclass('public.producto_lotes') IS NULL AS sin_producto_lotes,
       to_regclass('public.configuracion_negocio') IS NOT NULL AS existe_configuracion,
       (SELECT count(*)::integer FROM pg_catalog.pg_attribute
        WHERE attrelid = 'public.productos'::regclass
          AND attnum > 0 AND NOT attisdropped
          AND attname IN ('stock', 'stock_minimo', 'fecha_vencimiento')) AS columnas_stock_legacy,
       (SELECT count(*)::integer FROM pg_catalog.pg_attribute
        WHERE attrelid = to_regclass('public.configuracion_negocio')
          AND attnum > 0 AND NOT attisdropped
          AND attname = 'usa_stock_directo') AS columnas_config_legacy,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_constraint AS c
         WHERE c.conrelid = 'public.productos'::regclass
           AND c.conname = 'productos_tipo_inventario_ck'
           AND c.contype = 'c' AND c.convalidated
           AND regexp_replace(pg_catalog.pg_get_expr(c.conbin, c.conrelid),
                              '[()[:space:]]', '', 'g') =
               $$tipo_inventario=ANYARRAY['libre'::text,'receta'::text,'combo'::text]$$
       ) AS check_tipos_v9,
       (SELECT count(*)::integer FROM public.productos
        WHERE tipo_inventario = 'directo') AS productos_directos;
```

Esperar todos los booleanos en `true`, `migraciones = 9` y los tres conteos restantes en `0`. La igualdad del arreglo ordenado comprueba las nueve versiones exactas, con sus posiciones. El arreglo se compara dentro de SQL y el resultado registra solo el booleano. La restauración aplica el dump y la validación hace lecturas.

Emitir `esquema_v9_verificado` en JSON con `utc`, `estado` (`ok` o `error`), `destino`, `oid`, `bucket`, `key`, `versionId` y los booleanos y conteos anteriores. En error de consulta, emitir el mismo evento con `estado: error` y un motivo fijo. Vincularlo con `dump_verificado` y `temporal_eliminada` del mismo `app/App/<ID_TAREA>`. Conservar `taskArn`, `taskDefinitionArn` y `App.imageDigest` del plano de ECS junto al stream. El UUID de la temporal, su OID y la pareja clave/versión enlazan el resultado con el objeto y la base de ese intento. Para una correlación directa con el borrado, añadir `oid` a `temporal_eliminada` tras confirmar la identidad y completar el DROP.

Si una comprobación devuelve falso, un conteo difiere o el `SELECT` falla, registrar el error y propagar `ErrorRestauracion` con texto fijo. Liberar siempre el cliente reservado con `release()` en su `finally` antes del cierre de pools. Conservar las sondas posteriores, el cotejo del nombre contra los registros, la igualdad del OID antes del DROP y la limpieza del directorio efímero. Exigir salida distinta de cero ante un fallo de v9. Si la tarea se interrumpe y la limpieza automática queda incompleta, el operador puede identificar el residuo por los eventos y verificar instancia, propietario, OID y ausencia en el registro antes de decidir por separado cualquier borrado manual. Fuentes `scripts/restore-postgres.js:195-237` y `docs/RESPALDOS_S3.md:145-151`.

La revisión 4 observada es la referencia de partida. Para usar la propuesta, el operador debe autorizar el cambio puntual de `scripts/restore-postgres.js`, su comprobación controlada, construcción y publicación de una imagen nueva, y el despliegue de una **nueva revisión de RestoreTask**. Antes de aprobar el ensayo, volver a verificar el output `RestoreTaskDefinitionArn`, la revisión activa, el digest aprobado de la imagen, los roles y las referencias. La revisión numérica futura se obtiene del output desplegado. La autorización para ejecutar el ensayo y limpiar la temporal es posterior e independiente.

## Evidencia que solo producirá el ensayo

| Requisito | Estado | Evidencia mínima y responsable |
| --- | --- | --- |
| Imagen ejecutada e integridad de los bytes | **NO VERIFICADO** | El operador conserva `taskArn`, revisión, `App.imageDigest`, y `dump_verificado` de la misma tarea con la pareja exacta. Correlaciona el digest de plataforma con el índice aprobado cuando corresponda. |
| Versión 9 en la temporal | **NO VERIFICADO** | La tarea con la revisión que incorpore la propuesta emite `restauracion_verificada` y `esquema_v9_verificado` para la misma temporal. El segundo evento debe incluir el OID y `estado: ok`. El operador conserva ambos eventos del stream de la misma tarea. |
| Continuidad de `verificacion-rds` durante la transacción | **NO VERIFICADO** | Criterio independiente. Exigir `pg_restore_fin` en `ok`, `lecturas_solapadas.cantidad >= 1` y ninguna sonda `durante` fallida. La sonda cuenta solo si `pg_stat_activity` muestra el mismo PID y el mismo `xact_start` no nulo, para la misma temporal y `application_name`, antes y después de una lectura correcta. Conservar también las lecturas `antes`, `despues` y `despues_de_eliminar`, todas `ok`. Un restore demasiado rápido puede terminar con cero lecturas solapadas y debe fallar aunque el dump sea v9. Fuentes `scripts/restore-postgres.js:52-66,80-138,193-223`. |
| Limpieza y resultado final | **NO VERIFICADO** | El operador conserva `temporal_eliminada` para el mismo nombre y OID, la última lectura correcta y código `0` de `App`. Una sonda final fallida puede producir salida `1` sin `ensayo_fallido`. |

- **Ruta del informe** · `.consultor/2026-12-07-fase-1B-preparacion.md`.
- **Bloqueantes pendientes** · Evidencia PostgreSQL y de permisos efectivos, y revisión con captura v9 aprobada.
- **Siguiente decisión del operador** · Decidir si autoriza preparar la revisión con la captura v9. La restauración sigue pendiente de autorización independiente.
