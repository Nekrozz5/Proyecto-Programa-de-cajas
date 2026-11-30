# Respaldos PostgreSQL en S3

Desde la raíz del repositorio en WSL, ejecuta `bash deploy/aws-dev.sh backup cafeteria`
con RDS disponible y la versión de ECS que incluye el respaldo en S3 desplegada.
El comando espera a la tarea puntual y muestra su código de salida y sus logs.
Cada objeto se guarda bajo `<slug>/<nombre-del-dump>` con SSE-S3. Tras verificar
el SHA-256 devuelto por S3, el script actualiza `control_tenants.ultimo_backup_exitoso`.

Para ejecutar el script fuera de ECS, usa `npm run backup -- <slug>` con
`pg_dump` disponible. Si defines `BACKUP_S3_BUCKET`, configura también `AWS_REGION`.
`BACKUP_KEEP_LOCAL=true` conserva la copia local después de verificar la subida.
`MAX_BACKUPS_LOCAL` limita los archivos retenidos por tenant en `BACKUP_DIR` cuando
se ejecuta en modo local o con `BACKUP_KEEP_LOCAL=true`. Ante un fallo de subida,
el script sale con error y deja el dump en `BACKUP_DIR` mientras el almacenamiento
del ejecutor esté disponible. El almacenamiento local de una tarea ECS es efímero.

## Seleccionar y verificar una versión

Usa una identidad de restauración autorizada para listar versiones del bucket
(`s3:ListBucketVersions`) y descargar la versión elegida (`s3:GetObjectVersion`).
La task role del respaldo solo tiene permisos de escritura de objetos y de
abortar subidas multiparte. El bucket existente está en `us-east-2`.

Ejecuta los bloques en la misma sesión de Bash. Si un comando falla, detén el
procedimiento y conserva la evidencia disponible para revisar el fallo.

```bash
bucket=programa-cajas-dev-tenant-backups-919800783621
slug=cafeteria
umask 077
trabajo=$(mktemp -d)
dump="$trabajo/respaldo.dump"

aws s3api list-object-versions --region us-east-2 --bucket "$bucket" \
  --prefix "$slug/" \
  --query 'Versions[].[Key,VersionId,LastModified,Size,IsLatest]' --output table
```

Copia la clave y el `VersionId` de una misma fila. Descarga esa versión y
compara el SHA-256 binario en base64 con el valor devuelto por S3.

```bash
read -r -p 'Key: ' clave
read -r -p 'VersionId: ' version_id
esperado=$(aws s3api get-object --region us-east-2 --bucket "$bucket" \
  --key "$clave" --version-id "$version_id" --checksum-mode ENABLED \
  --query ChecksumSHA256 --output text "$dump") &&
calculado=$(openssl dgst -sha256 -binary "$dump" | openssl base64 -A) &&
test -n "$esperado" && test "$calculado" = "$esperado" &&
printf 'SHA-256 verificado para la versión %s\n' "$version_id"
```

Para una versión histórica sin `ChecksumSHA256` en S3, compara la salida de
`sha256sum "$dump"` con el hash registrado para esa misma clave y versión. El
ensayo anterior incluye un ejemplo. Continúa solo si coincide con un valor
registrado. [Evidencia de RDS y ECS en dev](EVIDENCIA_RDS_ECS_DEV.md#respaldo-lógico)

## Restaurar y comprobar

Usa un ejecutor con acceso a PostgreSQL y el cliente PostgreSQL 16, la versión
mayor que usan tanto la imagen ECS como RDS en dev. Configura servicios de
libpq `restore_admin` (base de
mantenimiento, rol con permiso para crear bases), `tenant_origen` y `tenant_segundo`
(conexiones operativas de los dos tenants). Carga las contraseñas mediante
`PGPASSFILE` con permisos `0600` y usa `sslmode=verify-full` y la CA de RDS.

Para verificar los conteos exactos, usa un registro obtenido del estado
respaldado. Si preparas un ensayo nuevo, pausa las escrituras y migraciones
del tenant origen, ejecuta el bloque de conteos y genera su dump antes de
reanudar las escrituras. Para un respaldo histórico, coloca los conteos
registrados en `$trabajo/origen.tsv` y ejecuta `verificar_segundo`.

```bash
conteos() {
  psql -X -A -t -F $'\t' -v ON_ERROR_STOP=1 --dbname="$1" <<'SQL'
SELECT format('SELECT %L, count(*) FROM %I.%I',
              schemaname || '.' || tablename, schemaname, tablename)
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename
\gexec
SQL
}

verificar_segundo() {
  psql -X -v ON_ERROR_STOP=1 --dbname='service=tenant_segundo' \
    -c 'SELECT current_database(), count(*) AS migraciones FROM public.schema_migrations'
}

# Para un ensayo nuevo, tomar esta referencia mientras las escrituras están pausadas.
conteos 'service=tenant_origen' > "$trabajo/origen.tsv"
verificar_segundo
```

Comprueba que la consulta al segundo tenant devuelve su propia base operativa.
Crea una base con nombre único y restaura con `--exit-on-error` y una sola
transacción. El nombre se limita a 63 caracteres, incluidos el prefijo y el sufijo.

```bash
sufijo=$(openssl rand -hex 6)
restauracion="restore_${slug:0:42}_${sufijo}"
destino="service=restore_admin dbname=$restauracion"

createdb --maintenance-db='service=restore_admin' --template=template0 -- "$restauracion" &&
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges \
  --dbname="$destino" "$dump" &&
conteos "$destino" > "$trabajo/restaurada.tsv" &&
diff -u "$trabajo/origen.tsv" "$trabajo/restaurada.tsv"
```

El `diff` debe quedar vacío. Incluye el número de filas de cada tabla de
`public`, entre ellas `public.schema_migrations`. Guarda el resultado con la
clave y la versión para documentar el ensayo. Repite `verificar_segundo` y
confirma que responde en su propia base. Elimina la base temporal que creaste
y vuelve a comprobar el segundo tenant.

```bash
dropdb --maintenance-db='service=restore_admin' -- "$restauracion" &&
verificar_segundo
```

## Propuesta de retención pendiente de aprobación

[La configuración editable](../deploy/s3-backup-lifecycle.json) aborta subidas
multiparte incompletas a los 7 días, elimina versiones no actuales después de
30 días en ese estado y expira las versiones actuales a los 90 días. En el
bucket versionado, expirar la versión actual crea un marcador de borrado
y esa versión pasa a estar sujeta a la regla de versiones no actuales.

Ejecuta este comando solo después de aprobar la propuesta. Reemplaza la
configuración de ciclo de vida del bucket y las reglas afectan también a los
objetos existentes.

```bash
aws s3api put-bucket-lifecycle-configuration --region us-east-2 \
  --bucket programa-cajas-dev-tenant-backups-919800783621 \
  --lifecycle-configuration file://deploy/s3-backup-lifecycle.json
```
