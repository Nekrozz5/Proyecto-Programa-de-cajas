# Diagnóstico del ensayo de restauración v9

La copia original llegó a la validación básica sin filas en `cajas_fisicas`, según el resultado aportado por el operador. La reparación posterior se detuvo en `sesion_cafeteria` antes del bloqueo de tabla y del INSERT. El log reducido a ese nombre de paso admite tres resultados de la consulta original: `false`, `NULL` o excepción. La causa individual y el resultado de v9 quedan **no verificables** con los artefactos locales.

## Recorrido y evidencia histórica

| Orden | Control y destino | Esperado por el código | Evidencia y estado |
|---|---|---|---|
| Original 1 | Selección de objeto, S3 | Clave del prefijo `cafeteria/`, versión explícita no nula, región y bucket configurados, `--apply`. | **cumple**. El journal registra la pareja que el cargador tomó de un único `dump_verificado` del intento original. |
| Original 2 | Registro central, mantenimiento y segundo tenant | Dos tenants activos y bases distintas. Resolver la conexión de `verificacion-rds` y disponer de las conexiones de control y mantenimiento. | **cumple** como condiciones de avance del intento que llegó a restaurar. Los UUID, referencias, etapas y roles efectivos utilizados por la tarea original requieren evidencia histórica adicional. |
| Original 3 | Descarga S3 | La versión devuelta coincide y el SHA-256 calculado sobre el cuerpo coincide con el checksum S3. | **cumple**. El journal del cargador está detrás del filtro que leyó `dump_verificado` de la tarea original. El informe previo también documenta los metadatos S3; esa segunda fuente acredita tamaño y checksum declarado. |
| Original 4 | Nombre y conexión temporal, control y mantenimiento | libpq apunta al nombre generado. El nombre no está registrado ni coincide con la conexión de control o mantenimiento. Hay una primera lectura OK del segundo tenant y se repite el control de nombre. | **cumple** por avance a `pg_restore`. Para ver los valores, hace falta conservar el log original y las identidades que usó. |
| Original 5 | Crear temporal, mantenimiento | Crear desde `template0` con conexiones deshabilitadas, capturar OID, revocar privilegios de PUBLIC, habilitar conexiones. | **cumple** por restauración y limpieza. El cargador exige un evento de borrado con OID válido. |
| Original 6 | Restaurar y leer en paralelo, temporal y segundo tenant | `pg_restore` sale 0 en una transacción, sin propietario ni ACL del dump. Al menos una lectura `durante` con la misma pareja PID/inicio antes y después de leer; los fallos de lectura durante impiden continuar. | **cumple**. El cargador exigió `pg_restore_fin=ok` y dos lecturas solapadas del intento original antes de guardar la pareja. |
| Original 7 | `validarRestaurada`, base temporal | Base correcta, sin `public.control_tenants`, migraciones > 0, cualquier fila de caja, 0 usuarios ajenos y 1–10 propios en la muestra. | **incumple**. El filtro del cargador exige el error específico de validación básica. El operador identifica 0 filas de caja. Los otros cinco valores individuales quedan **no verificables** en local. |
| Original 8 | `validarEsquemaV9`, misma conexión a la temporal | Controles de la tabla siguiente. | **no verificable**. La excepción del paso anterior impidió llamar al validador. |
| Original 9 | Lectura después de restaurar, `verificacion-rds` | Base registrada, una caja activa y al menos un usuario con UUID del tenant. Se llama en `finally`. | **no verificable** para el resultado individual. El journal que conserva la pareja no exige ese evento; la sonda busca su resultado en el stream exacto. |
| Original 10 | Limpieza, control, mantenimiento y archivos locales del contenedor | Cerrar pools, revalidar destino y OID, borrar la misma base y limpiar el directorio temporal. | **cumple** para el borrado PostgreSQL, acreditado por el filtro local del evento `temporal_eliminada`. La limpieza de archivos se intenta en `finally`; su resultado individual es **no verificable** en local. |
| Original 11 | Lectura tras el DROP y cierre | Segundo tenant legible tras el borrado. Una prueba completa también requiere `restauracion_verificada`, `esquema_v9_verificado=ok` y su mismo OID en el evento de borrado, sin fallo y con salida 0. | **no verificable** para la lectura final. El cierre del intento original **incumple**. La tarea original tenía salida 1 según el control que habilitó el cargador. |

Fuentes del recorrido: [S3, lecturas y restauración](../scripts/restore-postgres.js#L23), [secuencia principal](../scripts/restore-postgres.js#L227), [filtros que anteceden al journal del diagnóstico](diagnosticar-restauracion.sh#L250) y [cierre del wrapper de reparación](reparar-ensayo-cafeteria.sh#L297).

La tarea original es `0dc3ebb3ec9a41109b8e4f0234be7140` y el journal del cargador identifica la tarea instrumentada `3a59a9c7045f4e9894b0fa7c54b2a00e`. El cargador agregó el evento `validacion_basica_restaurada` antes de evaluar el booleano, después de comprobar el hash del código de la imagen. El journal local conserva la pareja S3 y el ID de tarea; los valores individuales de ese evento requieren el stream o una exportación del mismo. El log local de noviembre corresponde a otro objeto y a cinco migraciones. [Instrumentación](diagnosticar-restauracion.sh#L34) · [Journal del dump](.diagnostico-restore-0dc3ebb3ec9a41109b8e4f0234be7140/dump) · [Ensayo de noviembre](../scratch/evidencia-restauracion.log#L3)

## Reparación posterior, antes de una nueva selección del dump

| Orden | Control y destino | Esperado | Evidencia y estado |
|---|---|---|---|
| R1 | WSL, Docker, STS, CloudFormation, ECS, RDS y VPC | Workspace, identidad del proyecto, revisiones e imagen fijadas, bucket y logs, RDS PostgreSQL privado y disponible, puerto 5432, VPC/SG y subredes válidas. | **cumple** como controles de avance del wrapper que registró las dos tareas de backup. Su lectura actual queda pendiente. |
| R2 | Registro, resolución de secreto y preparación de `cafeteria` | Región, bucket, proveedor AWS, SSL y CA. Registro activo en `negocio_cafeteria`, referencia canónica, única fila con esa base, pool distinto del control. URI PostgreSQL al endpoint previsto, puerto 5432, base esperada, usuario/contraseña presentes, ningún fragmento y lista permitida de parámetros. El wrapper elimina los parámetros antes de conectar. | **cumple** por orden de ejecución para la tarea que llegó a `sesion_cafeteria`, según el log descrito por el operador. La tarea previa `99169e00e47b4aac924887ab94b02d94` había fallado en `resolver_cafeteria` según el control que habilitó el reintento. El journal no conserva el error original del resolver. |
| R3 | Conexión y comienzo de transacción, `negocio_cafeteria` | Conexión abierta, `BEGIN`, límites de 15 s para consultas y 5 s para bloqueos. | **cumple** por orden de ejecución para el intento reportado en `sesion_cafeteria`. |
| R4 | `sesion_cafeteria`, conexión operativa | Todos los predicados de la tabla siguiente son verdaderos. | **incumple** como control conjunto, según el evento reportado para la tarea `e6de3919cced4ee48b3479a4e2210a4d`. Cada predicado y el posible error PostgreSQL quedan **no verificables** para esa tarea. |
| R5 | Bloqueo, caja y commit, `negocio_cafeteria` | Bloquear `cajas_fisicas`; insertar una caja activa solo con tabla vacía; comprobar que exista cualquier fila y confirmar transacción. | **no verificable**. El intento quedó antes del bloqueo e INSERT. El conteo de cajas de la temporal no acredita el conteo de la base viva. |
| R6 | Backup, `cafeteria`, S3 y plano de control | Reconsultar tenant activo. Verificar base, ausencia de registro central y usuarios ajenos. Preparar libpq con la misma base, generar dump no vacío, confirmar SHA-256 y versión S3, actualizar exactamente una fila en control. | **no verificable**. No se llegó a ejecutar en la reparación. |
| R7 | Elegir nueva versión, logs de backup | Salida 0, confirmación de caja, exactamente un backup OK de `cafeteria`, pareja válida y versión distinta de la original; persistir pareja. | **no verificable**. El journal de reparación carece de un archivo `dump` y de tarea de restore. |
| R8 | Nueva restauración y cierre | Repetir el recorrido original con la nueva pareja hasta `validarEsquemaV9`, el borrado y la lectura final. | **no verificable**. |

Fuentes: [preflight y sesión](reparar-ensayo-cafeteria.sh#L19), [transacción](reparar-ensayo-cafeteria.sh#L125), [filtro del primer fallo y selección nueva](reparar-ensayo-cafeteria.sh#L253), [ejecutor de backup](../scripts/backup-postgres.js#L127) y [journal del intento de sesión](.reparar-ensayo-cafeteria/tarea-backup-reintento).

### Predicados de sesión, todos pendientes de una observación individual

| Destino | Control | Esperado | Evidencia histórica |
|---|---|---|---|
| `negocio_cafeteria` | Base efectiva | `current_database() = database_name` del registro. | **no verificable** |
| `negocio_cafeteria` | Rol efectivo | `current_user` igual al usuario decodificado de la URI del secreto. | **no verificable** |
| `negocio_cafeteria` | Usuario autenticado | `session_user = current_user`. | **no verificable** |
| `negocio_cafeteria` | TLS | `pg_stat_ssl.ssl = true` para `pg_backend_pid()`. | **no verificable** |
| `negocio_cafeteria` | Atributos de rol | Fila correspondiente a `current_user`, LOGIN y ausencia de SUPERUSER, CREATEDB, CREATEROLE, REPLICATION y BYPASSRLS. | **no verificable** |
| `negocio_cafeteria` | Registro central en base operativa | `to_regclass('public.control_tenants') IS NULL`. | **no verificable** |
| `negocio_cafeteria.usuarios` | Usuarios ajenos | 0 con `tenant_id <> UUID`; el predicado SQL excluye NULL. | **no verificable** |
| `negocio_cafeteria.usuarios` | Usuarios propios | ≥ 1 con `tenant_id = UUID`, sin filtro de nombre, rol o estado del usuario. | **no verificable** |

`validarRestaurada` exige cualquier caja. `comprobarSegundo` sí exige `activa = 1` y al menos un usuario propio, sin comprobar usuarios ajenos. La sonda muestra ambos conteos de caja. [Sesión exacta](reparar-ensayo-cafeteria.sh#L132) · [Lectura del segundo tenant](../scripts/restore-postgres.js#L52) · [Validación básica](../scripts/restore-postgres.js#L140)

### Condiciones de v9 en la base restaurada

| Control en la temporal | Esperado | Evidencia del intento |
|---|---|---|
| Base efectiva | Nombre de la temporal generada. | **no verificable** en v9 |
| OID efectivo | OID capturado al crear la base. El cotejo de OID del borrado es un control histórico aparte. | **no verificable** en v9 |
| `schema_migrations` | Secuencia ordenada exacta `[1,2,3,4,5,6,7,8,9]`. El total se registra; la comparación exacta implica nueve filas. | **no verificable** |
| `public.productos` | Tabla ordinaria o particionada. | **no verificable** |
| `public.configuracion_negocio` | Tabla ordinaria o particionada. | **no verificable** |
| `public.movimientos_productos_directos` | Relación ausente. | **no verificable** |
| `public.producto_lotes` | Relación ausente. | **no verificable** |
| Columnas antiguas de `productos` | 0 columnas visibles entre `stock`, `stock_minimo`, `fecha_vencimiento`. | **no verificable** |
| Columna antigua de `configuracion_negocio` | 0 columnas visibles `usa_stock_directo`. | **no verificable** |
| `productos_tipo_inventario_ck` | CHECK validado en `productos`, expresión exacta `(tipo_inventario = ANY (ARRAY['libre'::text, 'receta'::text, 'combo'::text]))` bajo colación `"C"`. | **no verificable** para el dump. El operador observó el literal esperado en otra sesión. |
| Filas de `productos` con `tipo_inventario = 'directo'` | 0; se consulta si `productos` es tabla. | **no verificable** |

Fuente: [validador v9](../scripts/restore-postgres.js#L160) y [revisión local del literal](2026-12-07-fase-1B-aplicacion.md#L3).

## Identidades y versiones

| Destino | Identidad esperada y evidencia | Estado para el intento de sesión o el estado actual |
|---|---|---|
| Control | `control_plane`, históricamente `posadmin`. Las tareas inyectan `CONTROL_DATABASE_URL` del secreto `programa-cajas/dev/app`, campo homónimo. La evidencia de diciembre fija una revisión de referencia del secreto, pero no su VersionId leído por cada tarea. | **no verificable** para la etapa y la sesión efectivas del intento. |
| `cafeteria` | `negocio_cafeteria`, referencia `programa-cajas/dev/tenants/cafeteria` o su ARN. Rol previsto `tenant_cafeteria_app`. El 28 de noviembre se documentó el cambio de `AWSCURRENT` desde `b813b2ac-e4ef-4d7b-927b-e54c66eb1b28` con `posadmin` a `9652454a-02b8-4a1c-a65c-12d4badcb6a6` con el rol de aplicación. | **no verificable** el UUID, ARN exacto, versión/etapa efectiva y rol de diciembre o actuales. La versión empleada para publicar el dump también queda pendiente. |
| `verificacion-rds` | Base `negocio_verificacion_rds`, rol previsto `tenant_verificacion_rds_app`, referencia `programa-cajas/dev/tenants/verificacion-rds` o ARN. El alta de diciembre dejó el UUID `9949a2c3-ec9c-4713-873a-c6e53f71655e`, usado como VersionId inicial en `AWSCURRENT`, con journal de alta OK. Esa versión pertenece al alta de diciembre. | **cumple** para el alta histórica registrada. **no verificable** la etapa y sesión precisas en las tareas posteriores y hoy. |
| Mantenimiento | `postgres`, rol dedicado `programa_cajas_restore` con LOGIN y CREATEDB, secreto `programa-cajas/dev/restore-admin`, campo `connectionString`. El cierre de recuperación registra éxito después de comprobar la candidata `85713c38-64d3-47c6-89a4-2ae26bac73ee` en `AWSCURRENT` y `RESTOREBOOTSTRAP`, y el marcador `inicio-85713c38-64d3-47c6-89a4-2ae26bac73ee` en `AWSPREVIOUS`. | **cumple** para ese cierre histórico. **no verificable** qué VersionId y sesión efectivos usó cada restauración o qué hay hoy. |
| S3 | Bucket `programa-cajas-dev-tenant-backups-195920580707`, clave `cafeteria/caja-backup-cafeteria-20261207T211838064Z-7fb5a43b-728b-402e-abeb-54cb6d5a105c.dump`, versión `VjsRZcDhoAfxU9W.OevaqIKV_Vs9lV86`, 90 595 bytes observados en HEAD del 7 de diciembre. | **cumple** para el vínculo productor–objeto–intento original. **no verificable** si permanece accesible hoy. |
| Temporal restaurada | Nombre y OID del evento de borrado, asociado al stream de la misma tarea que descargó y restauró la versión indicada. Sus filas son la copia del dump en ese ensayo. | **cumple** para descarga, restauración y eliminación. **incumple** el requisito de caja según el resultado aportado. La foto exacta de la base viva al tomar el dump requiere evidencia fechada adicional. |

Para enlazar las identidades históricas faltan una captura por tarea de `database_secret_ref` y UUID, el VersionId devuelto al leerlo, `current_database()`, `current_user`, `session_user` y el resultado individual de los predicados. Para enlazar los datos, hace falta el evento básico instrumentado en el stream de la tarea `3a59a9c7045f4e9894b0fa7c54b2a00e` junto a su `dump_verificado`, y una observación fechada de la fuente de backup que permita explicar cualquier diferencia entre el dump y `cafeteria` viva. El nombre de la etapa hoy no fija su VersionId histórico. La sonda conserva los dos tiempos y comprueba el cuerpo del objeto sin cargarlo en PostgreSQL.

Fuentes: [cambios de noviembre](../docs/EVIDENCIA_RDS_ECS_DEV.md#L20) · [alta de diciembre](alta-verificacion-rds.sh) · [UUID del alta](.alta-verificacion-rds/uuid) · [cierre del mantenimiento](recuperar-mantenimiento.sh#L603) · [evidencia del objeto S3](2026-12-07-fase-1B-preparacion.md#L16) · [resolución de AWSCURRENT](../server/tenancy/secrets-manager-resolver.js#L56).

## Decisión pendiente

Los dos bloqueos demostrados son la ausencia de filas de caja en la copia restaurada y el fallo del control conjunto de sesión en el intento de reparación. La falta de una nueva versión y la falta de v9 son pasos pendientes. Si la sonda acredita una sesión válida y una tabla realmente vacía en la fuente correcta, crear una caja activa autorizada y generar una nueva versión resolvería el requisito de caja de la validación básica. Si la fuente ya tiene una caja, la acción mínima relacionada con la copia es obtener una versión que incluya esa fila, previa decisión del operador. Si aparecen otros incumplimientos, el cambio mínimo depende del predicado observado. La verificación posterior requiere la nueva pareja S3, presencia de caja en su temporal, `esquema_v9_verificado=ok`, el OID del mismo destino en el borrado y las lecturas de continuidad del segundo tenant.

## Sonda de solo lectura

Desde WSL con Docker operativo y el perfil autorizado, la sonda verifica AWS y lanza una tarea Fargate puntual con RestoreTask revisión 5. El contenedor usa el CA de RDS incluido en la imagen y ejecuta solamente consultas SQL en transacciones de solo lectura:

```bash
cd /home/jairo/proyectos/programa-cajas && AWS_PROFILE=jairo-admin node .consultor/ejecutar-sonda-restauracion-v9.js
```

El lanzador valida nuevamente la definición, la red, RDS privado y los metadatos de los secretos antes de llamar a `RunTask`. Para la tarea puntual usa el rol ya existente de la aplicación como `taskRoleArn` override, que permite leer los secretos de tenants; conserva el rol de ejecución de RestoreTask para inyectar control y mantenimiento. No modifica políticas IAM ni registra otra definición. Conserva las observaciones históricas de AWS y emite JSON por control para SQL, con destino, esperado, observado y estado. La tarea no usa el comando de restauración ni crea bases; una falla de conexión produce `fallo_conexion` (salida 2), una validación v9 incumplida produce `fallo_validacion_v9` (salida 3), y credenciales inaccesibles o una validación sin evidencia suficiente producen salida 4. La función de restauración v9 sobre una temporal ya eliminada sigue siendo histórica y no se reevalúa en la base viva.

## Observación actual posterior a la sonda

El operador ejecutó la tarea puntual `7917313ccfae4e4f9b2494a2ee74f7c9`. RDS siguió privado y las sesiones de control, `cafeteria`, `verificacion-rds` y mantenimiento conectaron por TLS dentro de la VPC. El registro central devolvió dos tenants activos, bases distintas y referencias canónicas. El cuerpo de la versión S3 original conservó el SHA-256 esperado.

| Control actual | Resultado observado |
|---|---|
| `cafeteria`, identidad | El secreto `AWSCURRENT` conecta como `posadmin`, no como `tenant_cafeteria_app`. La sesión tiene `CREATEDB` y `CREATEROLE`; incumple el rol operativo esperado. |
| `cafeteria`, cajas | `public.cajas_fisicas`: total 0, activas 0. La base viva coincide en este requisito incumplido con el dump histórico instrumentado. No se conoce la foto exacta de la base viva al producir ese dump. |
| `cafeteria`, estructura actual | Historial exacto de migraciones 1–9, tablas y CHECK v9 esperados, sin columnas ni relaciones legadas y sin productos `directo`: cumple. Esto no acredita `esquema_v9_verificado` en la temporal histórica. |
| `verificacion-rds` | Rol propio, TLS, un usuario propio, una caja activa y estructura v9: cumple. |
| Mantenimiento | Conecta a `postgres` como `programa_cajas_restore` por TLS, con `LOGIN`, `CREATEDB` y `CONNECT`: cumple. |

La lectura histórica de `DescribeTasks` ya no devolvió esas tareas detenidas; sus streams exactos de CloudWatch sí devolvieron los eventos. No se alteraron secretos, permisos, RDS ni filas de PostgreSQL en esta sonda. El siguiente cambio de credencial y cualquier alta de caja requieren una operación separada; no se debe repetir la restauración con el dump original esperando que aparezca una caja.

## Cierre del 9 de diciembre de 2026

El operador autorizó corregir el entorno de simulación. Se creó una versión candidata del secreto de `cafeteria`, se preparó y probó `tenant_cafeteria_app` dentro de la VPC con TLS y permisos de datos, y se movió `AWSCURRENT` a `e43407d4-a326-4ee5-a93b-d22b8b01b250`. La versión anterior `cbe827de-a7f8-490c-b3cc-ca7151225e58` quedó en `AWSPREVIOUS`. Se retiraron la etiqueta `AWSPENDING` y la política IAM temporal `CodexCafeteriaPendingRead20261209`.

La tarea de respaldo `04048fef47c841cfa3aa7226dd4bc18b` confirmó la inserción de una única caja de prueba y produjo el objeto `cafeteria/caja-backup-cafeteria-20261209T145405466Z-86826bde-01db-4d72-9747-046d4c826ec2.dump`, versión S3 `WI6HSLzXxrXBHgJI3cshC5.aYA12oqs6`. `HeadObject` confirmó 102 541 bytes, SHA-256 almacenado y cifrado AES256.

La tarea de restauración `01e8af26566143e7b3b41277008c3d41` terminó con salida 0. El log registró `dump_verificado`, dos lecturas solapadas del segundo tenant, `restauracion_verificada`, `esquema_v9_verificado=ok` con nueve migraciones, sin relaciones ni columnas legadas y sin productos `directo`, y `temporal_eliminada` sobre el mismo nombre y OID `19060`. La lectura de `verificacion-rds` fue OK antes, durante, después y tras eliminar la temporal. El wrapper cerró con `ensayo_cafeteria_ok`.

Se forzó un despliegue nuevo del servicio ECS para cerrar los pools antiguos. La nueva tarea quedó en ejecución, el target del ALB figuró `healthy` y la revisión nueva terminó con estado `COMPLETED`, con una tarea deseada y una en ejecución.
