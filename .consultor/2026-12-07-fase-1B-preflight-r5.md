# Fase 1B · Preflight de RestoreTask revisión 5

Proyecto de destino `195920580707`, región `us-east-2`. Horas en UTC. La revisión se limitó a lecturas de metadatos. El operador informó que el servicio web está estable y que su definición activa usa la revisión 5 y `v3.5.8`.

## RestoreTask y referencias

Entre las **02:33:53 y las 02:34:00 del 8 de diciembre de 2026**, STS confirmó el ARN exacto exigido por `deploy/aws-dev.sh` con el perfil `jairo-admin`. El output `RestoreTaskDefinitionArn` de `ProgramaCajasEcsDev` señala la familia `ProgramaCajasEcsDevRestoreTaskEA92C2AA`, revisión **5**. El contenedor `App` declara la imagen `programa-cajas:v3.5.8`. El rol de tarea es `ProgramaCajasEcsDev-RestoreTaskTaskRoleA2B3FC9A-FIWu1ba8HSEY` y el de ejecución es `ProgramaCajasEcsDev-RestoreTaskExecutionRole2FC1DC6-NzogNDVJKEzS`. La configuración usa `awslogs`, el grupo existente `/ecs/programa-cajas-dev` y el prefijo `app` en la región seleccionada. Fuentes `GetCallerIdentity`, `DescribeStacks`, `DescribeTaskDefinition` y `DescribeLogGroups`.

| Referencia observada o autorizada por r5 | Metadatos de destino, 8 de diciembre |
| --- | --- |
| Control, campo JSON `CONTROL_DATABASE_URL` del secreto `programa-cajas/dev/app` | **VERIFICADO**. La referencia apunta al ARN completo que devolvió `DescribeSecret`. Tiene una versión marcada `AWSCURRENT`, sin eliminación pendiente ni clave KMS propia declarada. |
| Mantenimiento, campo JSON `connectionString` de `programa-cajas/dev/restore-admin` | **BLOQUEANTE**. La revisión usa un ARN parcial para este nombre. `DescribeSecret` devolvió `ResourceNotFoundException` tanto para la referencia sin selector de campo como para el nombre exacto. ECS necesita este secreto para inyectar la conexión antes de iniciar `App`. |
| Sonda, `programa-cajas/dev/tenants/verificacion-rds` | **BLOQUEANTE**. El rol de tarea permite ese nombre con su sufijo de Secrets Manager. `DescribeSecret` devolvió `ResourceNotFoundException` por nombre exacto. El código resuelve la referencia del registro en ejecución. Su valor en PostgreSQL queda **NO VERIFICADO**. |

La inspección de secretos, IAM, logs y RDS se realizó entre las **02:34:36 y las 02:34:51**. Entre las **02:35:15 y las 02:35:19**, la consulta por nombre exacto y el listado filtrado que incluye eliminaciones pendientes confirmaron cero coincidencias para los dos secretos faltantes. Los metadatos acreditan existencia y etapa del secreto de control. La presencia y el contenido de su campo JSON dependen de la inyección efectiva. No se leyeron valores.

## Políticas declaradas y acceso

Las políticas de identidad recuperadas por IAM coinciden con `infra/lib/ecs-stack.js:84–100,150–198`. Ambos roles confían en `ecs-tasks.amazonaws.com`. La inspección encontró una política inline por rol y cero políticas adjuntas y límites de permisos visibles en esos roles.

| Uso | Permiso declarado en la revisión observada |
| --- | --- |
| Lectura del dump por versión | Rol de tarea, `s3:GetObjectVersion` limitado al patrón de dumps de `cafeteria` en el bucket del proyecto. El código solicita clave y versión exactas y verifica versión y SHA-256 de los bytes recibidos. |
| Resolución de la sonda | Rol de tarea, `secretsmanager:GetSecretValue` limitado al nombre de la sonda con sufijo de seis caracteres. Si se indica etapa, debe ser `AWSCURRENT`. El permiso exige que se omita `VersionId`. |
| Inyección de control y mantenimiento | Rol de ejecución, `secretsmanager:GetSecretValue` y `secretsmanager:DescribeSecret` sobre el ARN completo de control y el patrón con sufijo de mantenimiento. |
| Descarga de imagen y logs | Rol de ejecución, `ecr:GetAuthorizationToken` y acciones de lectura de capas y manifiesto para el repositorio de la imagen. `logs:CreateLogStream` y `logs:PutLogEvents` acotados al grupo configurado. |

**Permisos efectivos y acceso real de RestoreTask r5 — NO VERIFICADOS.** Los permisos declarados y la confianza son datos de IAM. La evaluación efectiva depende también de las políticas aplicables del proyecto y de recurso, y de KMS si se utilizan claves propias. Tampoco se probó `iam:PassRole` ni el permiso efectivo de lanzamiento del operador. Las consultas de metadatos usaron `jairo-admin`. El cotejo previo de S3 del **7 de diciembre de 2026, 22:22:34–22:22:35 UTC**, acredita la versión exacta, su tamaño, cifrado y checksum almacenado. La lectura por el rol de tarea y el hash del cuerpo siguen **NO VERIFICADOS**. Fuente [preparación de fase 1B](2026-12-07-fase-1B-preparacion.md#cotejo-del-dump-por-versión).

## Evidencia PostgreSQL del proyecto de destino

| Pregunta | Evidencia fechada y límite |
| --- | --- |
| ¿`restore-admin` conecta a `postgres` en el RDS previsto con un rol adecuado? | **NO VERIFICADO en PostgreSQL.** El 8 de diciembre entre las 02:34:36 y las 02:35:19, los metadatos confirmaron RDS privado disponible en PostgreSQL 16.13 y que el secreto requerido no se encontró. Falta comprobar identidad del servidor, base de mantenimiento, TLS, rol dedicado, `LOGIN`, `CREATEDB`, `CONNECT` y ausencia de privilegios elevados. El requisito está en `docs/RESPALDOS_S3.md:62–78`. |
| ¿El registro tiene a los dos tenants activos y con bases distintas? | **NO VERIFICADO.** El evento de backup exitoso de `cafeteria` del **7 de diciembre de 2026 a las 21:18:38.990 UTC**, cotejado con S3 en la preparación, acredita que el productor respaldó esa base. El modo `--all` también admite registros suspendidos o con historial de esquema. No hay una lectura del registro de destino que acredite ambos estados, dos nombres de base distintos y la referencia de la sonda. Fuentes `scripts/backup-postgres.js:200–237` y el informe de preparación, `19–20,76–84`. |
| ¿`verificacion-rds` tiene una caja activa y un usuario propio? | **NO VERIFICADO.** El 8 de diciembre a las 02:35:19 terminó la comprobación de metadatos del secreto esperado sin encontrarlo. Falta la lectura de `public.cajas_fisicas` y `public.usuarios` con la identidad de aplicación de ese tenant. El chequeo de salud web devuelve un estado estático y no consulta PostgreSQL. Fuentes `scripts/restore-postgres.js:52–66` y `app/api/health/route.js:1–12`. |

Las pruebas SQL del **30 de noviembre de 2026** sobre mantenimiento, aislamiento y lectura de la sonda pertenecen al proyecto anterior `919800783621`. Acreditan ese ensayo y sus conexiones en ese momento. Fuentes `docs/EVIDENCIA_RDS_ECS_DEV.md:235–237,253–273` y `.consultor/2026-12-07-fase-1A.md:7–8`.

## Vía más corta para el preflight SQL

El operador confirmó que no tiene sesión SQL privada abierta ni endpoint de AWS Client VPN en Ohio. Una vez resueltas las dos referencias bloqueantes, se puede usar una **tarea Fargate puntual con la definición r5 existente**, en las subredes y el grupo de aplicación que usa el flujo de restauración. El override del comando de `App` ejecutaría un verificador Node de solo lectura en vez del script de restauración. La tarea usaría las inyecciones existentes, el resolver de la sonda y el cliente `pg` de la imagen. El flujo habitual de lanzamiento está en `deploy/aws-dev.sh:300–357`.

- **Mantenimiento.** Cotejar en memoria que la conexión apunta al RDS previsto, que el destino y puerto de la sesión coinciden y que TLS verifica el servidor. Consultar `current_database()`, identidad del rol, `LOGIN`, `CREATEDB`, `CONNECT` y membresías y atributos elevados. Si se requiere acreditar ausencia de privilegios sobre tablas o columnas en las bases protegidas, el chequeo debe ejecutarse con una sesión auditora autorizada en cada base y devolver solo conteos. El rol de tarea r5 no autoriza el secreto de `cafeteria` para ese chequeo.
- **Control y sonda.** Contar dos tenants activos con dos nombres de base distintos y verificar que la referencia registrada de la sonda corresponde al secreto autorizado. Resolverla con el rol de tarea, abrir su base de aplicación y comprobar nombre de base, al menos una caja activa y un usuario con el identificador del registro.
- **Salida y permisos.** Ejecutar solo `SELECT` con transacciones de solo lectura y tiempos límite. Emitir únicamente booleanos, conteos y un código de salida, incluso en fallos. El operador necesita `ecs:RunTask` y `iam:PassRole` para los dos roles de r5, además de lectura del estado de la tarea y del stream. La ejecución necesita acceso a ECR, Secrets Manager y CloudWatch Logs, más conectividad desde el grupo de aplicación a RDS por TCP/5432. Los roles necesitan los permisos declarados de inyección y de la sonda, y `kms:Decrypt` si se usan claves propias. Este preflight prescinde de S3 y de cualquier DDL. El permiso de crear y borrar la temporal se ejercitaría en un ensayo separado.
- **Costo posible.** La configuración declarada es de 0,5 vCPU y 1 GiB. Fargate Linux cobra CPU y memoria por segundo desde que empieza la descarga de la imagen, con un mínimo de un minuto. Pueden sumar cargos por los eventos de CloudWatch Logs y la IPv4 pública de la tarea, si se asigna. AWS publica USD 0,005 por hora de IPv4, prorrateado por segundo con mínimo de 60 segundos. [Precios de Fargate](https://aws.amazon.com/fargate/pricing/) · [Precios de IPv4](https://aws.amazon.com/vpc/pricing/)

**Decisión siguiente.** Autorizar por separado resolver las dos referencias faltantes en el proyecto de destino. El lanzamiento de la tarea puntual y el ensayo quedan pendientes. No se modificaron recursos ni se apagó el entorno.
