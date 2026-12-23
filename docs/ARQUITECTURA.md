# Arquitectura técnica

El POS y la administración comparten una aplicación Next.js App Router. El
registro central y los datos operativos viven en PostgreSQL. Cada negocio
recibe el mismo código y esquema, con una base operativa propia. Consulta la
[decisión sobre PostgreSQL](ADR-001-POSTGRES-ONLY.md) y la
[arquitectura multi-negocio](ARQUITECTURA_MULTI_TENANT.md).

## Capas y dependencias

| Capa | Responsabilidad |
| --- | --- |
| `app/` y `components/ui/` | Interfaz React para caja y administración. Los contextos de cada área coordinan estado de la interfaz. |
| `app/api/` y `server/actions/` | Entradas HTTP y mutaciones desde la interfaz. Resuelven el negocio, comprueban sesión y permisos cuando la operación los exige y delegan en servidor. |
| `server/domain/` | Cálculos puros de costos, consumo e impuestos. |
| `server/repositories/` | SQL parametrizado, persistencia y coordinación de las escrituras del negocio. `server/queries.js` expone la fachada de consultas. |
| `server/tenancy/` y `database/` | Resolución y contexto del tenant, pools PostgreSQL, migraciones y aprovisionamiento. |
| `server/fiscal/`, `server/lib/` y `server/reportes/` | Adaptador fiscal, servicios de sesión y correo, y composición de reportes. |

Los límites entre capas se revisan con [Coding Standards](../CODING_STANDARDS.md).
Para ubicar un archivo por tipo de cambio, consulta la [guía de desarrollo](../GUIA_DESARROLLO.md).
Las dependencias y versiones se declaran en [package.json](../package.json).

## Petición y contexto del negocio

En HTTP, el host identifica el negocio. Las Server Actions protegidas recuperan
el `tenantId` de la sesión validada. El servidor consulta el registro central,
contrasta el negocio con la sesión cuando corresponde y establece el contexto
asíncrono en `server/tenancy/tenant-context.js`. La conexión operativa se
resuelve por el mapa local o la referencia al secreto del negocio. El cliente
no selecciona la conexión.

Las rutas de estado de caja, autenticación y configuración usan
`Cache-Control: no-store`. El layout raíz aplica `notranslate` para proteger el
DOM de la traducción automática. Las garantías de sesión, revocación y
contadores se describen en [Seguridad](SEGURIDAD.md#controles-de-aplicación-y-despliegue).
Consulta los [diagramas de petición y venta](ESQUEMA_FUNCIONAMIENTO.md).

## Transacciones y migraciones

- `database/postgres.js` administra los pools por URL. `CONTROL_DATABASE_URL`
  apunta al registro central. Cada consulta operativa usa el pool del tenant
  resuelto, bajo su contexto.
- En `server/repositories/db.js`, `enTransaccion(async () => { ... })` crea un
  cliente transaccional en el contexto asíncrono del tenant. `runQuery`,
  `getQuery` y `allQuery` reutilizan ese cliente hasta que se confirma o se
  revierte la transacción. Una llamada anidada reutiliza la transacción
  activa. Fuera de ella, las consultas usan el pool operativo.
- `database/migraciones-control.js` prepara `control_tenants`. Las migraciones
  versionadas de `database/migraciones-tenant.js` confirman el DDL y
  `schema_migrations` en la misma transacción. El aprovisionamiento aplica las
  versiones pendientes y actualiza el registro central después de confirmar
  la base operativa. El historial de cada base acredita su versión aplicada.
- Guarda instantes en `TIMESTAMPTZ` y usa `America/La_Paz` para mostrar horarios y
  agrupar reportes. Para actualizar instalaciones existentes, sigue el
  [procedimiento local](COLABORACION.md#actualizar-tus-bases-locales-cuando-llegue-una-migración)
  o el [procedimiento de AWS dev](AWS-DEV.md).

## Venta, inventario y fiscalidad

`registrarVentaAction` obtiene el operador de la sesión y llama a
`registrarVentaCompleta`. La transacción bloquea la clave de venta, valida el
turno y confirma cabecera, líneas, pagos, consumo de insumos, Kardex y solicitud
fiscal cuando corresponde. El descuento de stock se hace con escrituras
atómicas por insumo agregado, condicionadas a existencias suficientes.

[ConexionServidor](../components/ConexionServidor.js) bloquea la interfaz cuando
el navegador pierde la red o falla la comprobación de `/api/health`. La caja
comprueba el servidor antes de enviar el cobro. Al volver la conexión se
actualiza la caja sin reenviar ventas. Un reintento explícito conserva la clave
y el servidor devuelve el movimiento anterior si ya confirmó la transacción.
IndexedDB conserva borradores sin cobrar y las referencias de intentos en
revisión. Consulta [Cortes y recuperación](VENTAS_OFFLINE.md).

El proveedor fiscal se invoca después del commit. El resultado externo se concilia
por separado con la solicitud. La venta interna permanece registrada si
falla la emisión. Para los estados, reintentos y validaciones de activación,
consulta [Contabilidad D v12](CONTABILIDAD_D_V12.md). Las invariantes
comerciales, incluidas conciliación de pagos y anulación, viven en
[Reglas de negocio](REGLAS_NEGOCIO.md).

## Notificaciones de cierre

`cerrarTurnoAction` llama a `cerrarCaja`, que confirma el arqueo y el trabajo de
correo en la misma transacción. `correos_cierre` conserva los datos del reporte
con una clave por turno y número de reaperturas. El cierre responde antes del
envío SMTP.

El [procesador de cierres](../server/lib/procesador-correos-cierre.js) recorre
los negocios activos y reserva trabajos en su base operativa. Una reserva
vencida permite retomar un envío tras un reinicio. El procesador confirma los
envíos exitosos y reprograma los fallidos. También se puede reenviar un reporte
desde el historial. `server/lib/mailer.js` prepara el resumen HTML y genera en
memoria el adjunto `Reporte_Turno_<id>_<fecha>.xlsx`.

El servicio SMTP necesita conectividad de salida al host y puerto del
proveedor. Nodemailer usa la configuración de `/admin/configuracion` guardada
en la base del negocio y puede recurrir a variables de entorno para parámetros
ausentes. La configuración se lee sin reiniciar la aplicación. Los
destinatarios se verifican mediante un código de cuatro cifras que dura 15
minutos. Consulta los [controles de credenciales SMTP](SEGURIDAD.md#controles-de-aplicación-y-despliegue).

## Programación del reporte diario

El [procesador del diario](../server/lib/procesador-reporte-diario.js) es común
a [la consola](../scripts/reporte-diario.js) y al arranque de Node.js desde
[instrumentation.js](../instrumentation.js). Recorre el registro activo y
establece el contexto de cada negocio por separado. El panel permite guardar
preferencias y consultar resultados. Puede permanecer cerrado.

| `REPORTE_DIARIO_MODO` en el servidor y la consola | Comportamiento |
| --- | --- |
| Sin definir | El servidor no instala un temporizador. Se conserva la invocación explícita de `--ejecutar` para instalaciones anteriores. |
| `interno` | El servidor inicia un ciclo y vuelve a comprobar cada cinco minutos. La consola rechaza `--ejecutar`. Requiere un proceso Node activo. |
| `externo` | Solo el programador independiente invoca `node scripts/reporte-diario.js --ejecutar`. Configurarlo por separado. |
| `desactivado` u otro valor no reconocido | Se inhiben el temporizador y `--ejecutar`. |

**Antes de activar el diario o cambiar de modo**, confirma un solo mecanismo
efectivo de programación en destino. Coteja el valor de esta variable en cada
réplica y en la tarea externa. Busca `[Diario] Programador interno iniciado.`
en el último arranque. Revisa cron, temporizadores del sistema y tareas
administradas, sus comandos y su historial reciente de ejecuciones. Un agente
externo puede tener un entorno propio. La ausencia de una definición local
no descarta su existencia. Detén el mecanismo anterior y espera a que termine
el ciclo en curso antes de habilitar el otro. Aplica el mismo modo en todos
los procesos, reinicia y comprueba la siguiente ejecución y su historial.
Para pausar, utiliza `desactivado` y detén las invocaciones externas.

Con `node scripts/reporte-diario.js --comprobar` se consultan las preferencias
y el vencimiento sin escribir ni enviar. Esta lectura por sí sola no acredita
que haya un programador en marcha. La revisión manual `--revisar negocio AAAA-MM-DD`
sigue disponible en todos los modos y puede enviar correo. Consulta
[M46](calidad/PRUEBAS_MANUALES.md#m46) para el ensayo local del diario de ayer
en texto. El [correo de cierre con Excel](calidad/PRUEBAS_MANUALES.md#m10)
tiene su propia cola por arqueo. El ensayo local del diario usa reloj y
transporte inyectados. Quedan pendientes la programación efectiva en destino
y la comprobación de recepción real.

Los ciclos internos se alinean a los múltiplos de cinco minutos y añaden un
último corte a las 23:59 de Bolivia. Cada proceso espera a que termine su ciclo
antes de programar otro. En el primer ciclo a partir de la hora guardada,
el bloqueo de la configuración protege la generación de ayer. Si se pierde
una jornada completa, revisa esa fecha explícitamente. Tampoco se generan
correcciones automáticas. La cola conserva los reintentos seguros de versiones
ya generadas, incluso de días anteriores.

Cada ciclo reserva hasta 50 trabajos por negocio con `SKIP LOCKED` y un token
por reserva. Se revalidan la programación y el buzón activo y verificado
antes de transmitir. La reserva anterior a la transmisión caduca a los cinco
minutos. Si ya estaba enviando al vencer, o la respuesta fue ambigua, queda
incierto. Coteja con el proveedor el `Message-ID` de la forma
`<diario.tenant_id.fecha.version.destinatario_id@programa-cajas.invalid>`
antes de decidir cualquier intervención. Un rechazo seguro admite reintento
desde los 30 segundos, con espera exponencial hasta una hora, en el siguiente
ciclo elegible. La versión acredita generación y el estado enviado registra
aceptación del transporte. La recepción en bandeja requiere evidencia aparte.

## Reportes contables y auditoría

- En `GET /api/reportes?formato=xlsx`, `server/repositories/reportes.repo.js`
  prepara datos con la conexión del tenant y `server/reportes/excel-workbook.js`
  compone las diez hojas base del Excel general.

  1. Movimientos.
  2. Arqueos de Caja.
  3. Detalle Ventas (CMV).
  4. Rentabilidad por Producto.
  5. Compras y Mermas.
  6. Inventario Kardex.
  7. Kardex Insumos.
  8. Historial Anulaciones.
  9. Resumen Contable.
  10. Pendientes Fiscales, con el origen del documento y sus campos faltantes.

- El Excel general sin turno y el paquete mensual agregan las hojas Servicios y Costos por producto cuando hay servicios activos. El [cálculo de precios](REGLAS_NEGOCIO.md#precio-sugerido-y-punto-de-equilibrio) se comparte con el simulador. Las previsiones permanecen separadas del resultado operativo.

- `rcv_compras_txt` y `rcv_compras_xlsx` exportan 22 campos por documento. Los
  pendientes bloquean esa descarga. El `paquete_mensual` reúne pagos, ventas,
  egresos, arqueos y conciliación, con el RCV validado separado de los pendientes.
- El PDF se genera en el navegador desde `app/admin/exportarPDF.js`. Incluye
  arqueo, métodos de pago, estimaciones tributarias y detalle de movimientos.
  [Comprobaciones de exportación](PRUEBAS.md#9-reportes-y-exportación-multiformato)

## Despliegue

El contenedor de aplicación se ejecuta en ECS Fargate. Las instancias comparten
el estado de sesiones y límites de acceso mediante PostgreSQL. El proxy
conserva el host del negocio y entrega la información de protocolo e IP
según la configuración de confianza. Consulta el
[empaquetado de la aplicación](DOCKER_ECS_FARGATE.md),
el [procedimiento de AWS dev](AWS-DEV.md) y
la [evidencia fechada de RDS y ECS](EVIDENCIA_RDS_ECS_DEV.md).
