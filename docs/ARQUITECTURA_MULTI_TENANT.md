# Arquitectura multi-negocio

## Decisión

La aplicación usa PostgreSQL como único motor de persistencia. Es una decisión
definitiva que cada negocio tenga una base operativa PostgreSQL independiente en
todos los planes, incluido Básico. El registro central tiene su propia base,
`control_plane`. La arquitectura inicial aloja todas estas bases en una sola
instancia privada de RDS PostgreSQL.
El servidor resuelve el negocio por el subdominio, consulta el registro y
verifica la coincidencia del `tenant_id` de la sesión cuando corresponde.

`cafeteria` es el negocio piloto. Todos los planes usan la misma aplicación y el
mismo esquema operativo. Cada negocio guarda su configuración en su propia base.
Las correcciones generales, incluida la [v10 contable](CONTABILIDAD_B_V10.md),
forman parte del producto común. El nombre de un negocio piloto o de prueba
solo identifica dónde se verificó una migración.

```text
Desarrollo: navegador → subdominio .localhost → Next.js → PostgreSQL local
                                                   ├─ control_plane
                                                   └─ base operativa del tenant

Cloud previsto: navegador → ingreso HTTPS validado → Next.js en ECS → RDS privado
                                                             ├─ control_plane
                                                             └─ base operativa del tenant
```

Cloudflare Tunnel con `cloudflared` es una opción de ingreso prevista para el corte público; no se da por desplegada ni validada aquí. Si se usa, debe preservar `Host` para resolver el tenant por subdominio. El flujo de petición y sesión se muestra en [Esquema de funcionamiento](ESQUEMA_FUNCIONAMIENTO.md).

## Niveles de aislamiento

- **Base lógica del tenant.** Es la base de datos PostgreSQL que contiene el
  esquema y los datos operativos de un solo negocio.
- **Instancia RDS compartida.** Aloja las bases lógicas independientes de varios
  negocios en la misma instancia de PostgreSQL.
- **Instancia RDS dedicada.** Aloja la base operativa de un solo negocio en una
  instancia reservada para ese negocio.
- **Servicio ECS compartido o dedicado.** Un servicio compartido atiende a
  varios negocios. Un servicio dedicado ejecuta la misma aplicación para un
  solo negocio.

La tabla describe las modalidades previstas por plan. La fase inicial usa la
instancia RDS y el servicio ECS compartidos.

| Plan | Base operativa | Instancia RDS | Servicio ECS |
| --- | --- | --- | --- |
| Básico y Estándar | Una por negocio | Compartida | Compartido |
| Premium | Una por negocio | Compartida o dedicada | Compartido o dedicado |
| Empresarial | Una por negocio | Compartida o dedicada | Compartido o dedicado |

Premium y Empresarial pueden dedicar RDS, ECS o ambos según las necesidades de
aislamiento. En Empresarial, el entorno dedicado también puede incluir secretos
propios. La base operativa por negocio se mantiene en todas estas modalidades.

La instancia RDS compartida sigue siendo un dominio común de disponibilidad. Para
reducir el radio de impacto al crecer, los tenants se distribuirán entre varios
RDS (sharding por grupos).

## Componentes obligatorios

### Registro de control

La base de control tendrá, como mínimo:

- `tenant_id` estable y no reutilizable.
- nombre y estado del negocio.
- plan contratado y nivel de aislamiento.
- identificador del shard/RDS asignado.
- nombre lógico de la base del tenant.
- referencia al secreto de conexión en AWS Secrets Manager.
- versión de esquema y último backup exitoso.
- estado del último aprovisionamiento y su error, si existiera.

### Base de cada negocio

Cada base contiene el esquema operativo del POS. La configuración del negocio
es singleton dentro de su base y las versiones aplicadas se registran en
`schema_migrations`. Al publicar una versión operativa, se aplica la misma
migración a cada base existente y el aprovisionamiento la aplica a cada negocio
nuevo. La ejecución se controla por base para preservar el aislamiento de datos.

### Sesión y autorización

El token de sesión deberá incluir el tenant resuelto por el servidor. Todas las
acciones, repositorios y reportes deberán adquirir la conexión a través del
contexto autenticado; no se permitirá seleccionar un tenant mediante un parámetro
del cliente.

### Límite de emparejamiento POS

El canje del código usa `login_intentos` en la base operativa del tenant.
`emparejar:ip:<ip>` admite 5 fallos y `emparejar:tenant:<tenantId>` admite 20.
Cada contador tiene una ventana de 15 minutos y un bloqueo de 15 minutos.
Cuando falta una IP válida, se aplica solo el contador del tenant. Un canje
exitoso borra únicamente el contador de su IP.

### Reportes y analíticas

Los repositorios de reportes y analíticas usan la conexión del tenant activo.
Los reportes usan `America/La_Paz` para delimitar los días sobre instantes UTC.
La suite verifica resultados financieros y Kardex con dos bases PostgreSQL
temporales que tienen IDs de turno coincidentes y totales distintos.

## Presupuesto de conexiones

Con un proceso de aplicación por tarea, el presupuesto es
`tareas simultáneas × (límite del pool de control + tenants activos por tarea × PG_POOL_MAX) + reserva operativa`.
Cuenta el máximo de tareas simultáneas, incluido el solapamiento entre las
tareas nuevas y las anteriores durante el despliegue. Reserva conexiones
ordinarias para migraciones, respaldos, restauraciones y administración, y
compara el total con la capacidad ordinaria de PostgreSQL.

Si `PG_POOL_MAX` falta o está vacío, el límite por pool operativo es 3 con
`NODE_ENV=production` y 10 en los demás entornos. Un máximo explícito del pool
tiene prioridad, como en el registro de control. Un valor configurado de
`PG_POOL_MAX` debe ser un entero mayor o igual a 1.

Al superar unos 15 tenants activos, evaluar PgBouncer como contenedor auxiliar
antes que RDS Proxy. El cálculo aplicado y los resultados de carga están
registrados en [Evidencia RDS/ECS de desarrollo](EVIDENCIA_RDS_ECS_DEV.md#conexiones).

## Backups y restauración

- La instancia inicial es Single-AZ con backups automáticos. Multi-AZ queda
  para una fase posterior.
- Las conexiones cloud usan `PG_SSL=true`; cuando `PG_SSL_CA` está definida,
  Node.js y `pg_dump` validan la cadena de confianza y el hostname del servidor.
- `npm run backup -- <slug>` genera un archivo de formato personalizado con
  `pg_dump` y retención local por tenant. El almacenamiento en S3 queda para el
  despliegue cloud.
- Después de generar el archivo, actualiza `control_tenants.ultimo_backup_exitoso`.
- Prueba periódica de restauración en una base temporal.
- Registro del resultado y versión de esquema de cada backup.

Un snapshot completo de RDS no sustituye al backup individual por tenant.

## Aprovisionamiento y corte operativo

1. Aplicar las migraciones de control y registrar el negocio.
2. Crear la base operativa en la instancia asignada y ejecutar
   `npm run provision:tenant -- <slug>`. Antes de aplicar las migraciones, el
   script exige un pool de conexiones distinto del de control y verifica que el
   nombre de la base conectada coincida con el registrado para el tenant.
3. Conciliar los datos del primer negocio antes del corte operativo.
4. Verificar un respaldo PostgreSQL y su restauración en una base temporal.

Durante el aprovisionamiento, `control_tenants.estado` sigue este flujo:

```text
activo/error -> migrando -> activo
                    └----> error
```

`ultimo_error_provisionamiento` conserva el motivo técnico del último fallo y
permite reintentar el tenant sin registrarlo nuevamente.

La decisión de adoptar PostgreSQL queda registrada en el [ADR-001](ADR-001-POSTGRES-ONLY.md).

## Restricciones

- No se harán forks del código por tipo de negocio.
- No se ejecutará una migración destructiva sobre todos los tenants a la vez.
- Los reportes de plataforma recorrerán bases autorizadas; no se mezclarán datos
  financieros en una consulta operativa común.
- En desarrollo, las conexiones se resuelven con `TENANT_DATABASE_URLS_JSON`.
- En cloud, `database_secret_ref` se resuelve mediante el resolver de secretos
  configurado en `server/tenancy/tenant-registry.js`; si no existe, el tenant no
  puede abrirse accidentalmente con una conexión incompleta.
