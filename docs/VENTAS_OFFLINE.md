# Ventas sin conexión

## Uso y recuperación

Con una sesión y un turno ya abiertos, el POS permite guardar ventas durante una interrupción de red. **Espera el aviso de guardado local antes de dar por registrado el cobro en el dispositivo.** Una venta guardada todavía necesita confirmación del servidor. Evita cobrarla de nuevo o crear otro ticket para resolver un error de envío.

1. Vuelve al POS del negocio con la misma sede, terminal, navegador, perfil y operador. Conserva los datos del sitio. La recarga mantiene la cola, aunque volver a cargar la aplicación o iniciar sesión requiere conexión.
2. Revisa el indicador y abre **Ver tickets locales** para identificar las ventas pendientes y confirmadas por los primeros ocho caracteres de la clave, el turno y, cuando está disponible, el número de movimiento. Las fallidas muestran el motivo y un botón por ticket.
3. Si la conexión vuelve, deja abierto el POS. Si aparece un error, sigue la tabla y usa **Reintentar ticket** cuando corresponda. La operación conserva el contenido original.
4. Antes de cerrar, comprueba los tickets de todas las terminales. El arqueo consulta otra vez IndexedDB y bloquea el cierre local si detecta ventas sin confirmar de ese turno. Otro dispositivo puede desconocer esas ventas.
5. Si ya se cerró el turno y la venta no llegó a registrarse, solicita revisión administrativa. Solo una reapertura autorizada del turno original permite incorporarla. Si ya se había confirmado, el mismo reintento recupera el movimiento aun con el turno cerrado. Abrir otro turno no traslada la venta.

| Estado local | Significado y actuación |
| --- | --- |
| `pendiente` | IndexedDB confirmó la escritura. Se envía al recuperar la conectividad con la sesión original. |
| `con_error` temporal | Fallo de transporte, tiempo agotado, respuesta incompleta, 408, 429 o fallo de servidor. Tras el primer y segundo fallo se programa otro intento a los 5 y 15 segundos, respectivamente. Desde el tercero queda disponible el reintento manual. |
| `con_error` de sesión | 401 o 403. Inicia sesión en el negocio con el operador original y reintenta. Si la sesión expiró antes de empezar el envío, una venta todavía pendiente se procesa al volver a entrar. |
| `con_error` de negocio | El servidor rechazó el cobro o la identidad local es incoherente. Revisa turno, catálogo, importe, permisos o datos del ticket. Reintenta solo después de resolver la causa. |
| `sincronizada` | La acción devolvió `ok: true`, la misma clave y un identificador de movimiento válido. Una anulación posterior conserva el vínculo histórico. La confirmación del movimiento es independiente del resultado fiscal. |

El progreso del envío es transitorio. Cerrar una pestaña conserva el último estado persistido. La hora del próximo intento y el contador sobreviven a una recarga. Los errores antiguos sin clasificación quedan disponibles para revisión manual. Las ventas sincronizadas con la versión anterior pueden carecer del número de movimiento local y se conservan sin reenvío.

**Sincronización completada** requiere conexión, lectura de cola válida, al menos una venta sincronizada y ausencia de envíos activos o ventas sin confirmar del negocio en este navegador. Ante ventas de otro operador o sin identidad se muestra un aviso general, sin exponer los datos del ticket. Una identidad ausente o contradictoria requiere conciliación administrativa con el registro original. El POS no permite atribuirla al usuario actual.

## Origen y corte de sede

En una instalación ordinaria, **Sede única** identifica el local del negocio sin asignarle un ID de sucursal. El ticket guarda `sedeId` con el marcador `unica`, o el ID de la sesión cuando existe. Conserva además `deviceId` del cajero, rol, estación, apertura y los identificadores de negocio, operador y turno. Las sesiones administrativas carecen de terminal emparejada y mantienen `deviceId` nulo. Las claves del catálogo separan negocio y sede.

Si aparece **Hay tickets sin origen verificado**, conserva el perfil y avisa a Administración. No edites el ticket ni cambies su UUID. El guardado de una sesión posterior y la reapertura del turno no acreditan el origen. Una fila antigua sin datos suficientes queda fuera del envío ordinario y sigue contando para el cierre del turno. Una fila confirmada se conserva sin reenvío.

En el ensayo, el responsable verifica los perfiles y las terminales antes del corte. Solo se admite el historial de local único acreditado. El propietario registra internamente cada cobro pendiente con su clave, contenido, fecha, operador, terminal, turno y apertura. Si el origen sigue en duda, se detiene el corte. Esta acreditación carece de acción pública.

Con una sesión del ensayo válida en el origen, usa **Consultar pendientes acreditados por sede** en el acceso a caja. Verifica la referencia y pulsa **Reintentar ticket**. El servidor coteja el censo, la sesión y la huella del cobro. Conserva la apertura original aunque el registro se complete en una reapertura autorizada del mismo turno. Si el permiso se retiró, hace falta una concesión vigente y una nueva sesión. Una respuesta perdida se puede recuperar con la misma clave. Los casos sin acreditación siguen en conciliación.

El navegador ordinario no puede iniciar la operación del paso 2. La entrada de conciliación depende de una sesión por sede ya emitida. Siguen pendientes el acceso multisede de extremo a extremo y la regla para nuevos cobros sin conexión posteriores al corte.

## Borradores y cobros en revisión

**Ventas en espera (n)** muestra carritos guardados sin cobrar del cajero y la apertura verificados. **Ver tickets locales** muestra ventas que ya se cobraron y quedaron guardadas en la cola, incluidas las que esperan confirmación del servidor. Un ticket fallido muestra su referencia y **Reintentar ticket** en el indicador de conexión. La lista de borradores y la cola ocupan almacenes distintos del navegador.

1. Con conexión y el turno abierto, pulsa **Poner en espera** y **Guardar en espera**. Comprueba que el carrito se vació y el contador aumentó. Si falla el guardado, conserva el carrito y reintenta desde el mismo diálogo.
2. Para continuar, abre **Ventas en espera**, elige **Recuperar**, revisa el total vigente y pulsa **Aceptar y recuperar** cuando esté disponible. Si el carrito está ocupado, puedes cancelar o usar **Guardar actual y continuar**. Si falta stock o cambió el precio, sigue la revisión en pantalla. Al cobrar, vuelve a completar el motivo del descuento y los datos de pago que correspondan.
3. Vuelve al mismo sitio, perfil, terminal emparejada, negocio, cajero, estación y apertura de turno. Una recarga conserva la última copia confirmada. Si otra pestaña controla el borrador, resuélvelo allí o espera que venza su control si se interrumpió. Las ediciones de un carrito recuperado quedan guardadas al volver a ponerlo en espera. Borrar los datos del sitio, cambiar de perfil o perder el dispositivo puede dejar los datos fuera de alcance. Conserva el perfil original para recuperar tanto borradores como cobros locales.
4. Si el cliente todavía no pagó y abandona la compra, elige **Descartar** y **Confirmar descarte**. Cancelar preserva el borrador. Antes del arqueo, resuelve los borradores de esa apertura uno por uno y revisa por separado los tickets locales de cada terminal. Si el POS avisa de datos de espera sin verificar, conserva el almacenamiento y solicita revisión.

Si falta una confirmación de un borrador recuperado, **evita pedir dinero de nuevo, emitir otro ticket o iniciar otra venta**. Conserva la clave original del aviso **Cobro en revisión** y sigue el caso correspondiente.

| Lo que ocurrió | Qué hacer |
| --- | --- |
| Falló el guardado local y el modal ofrece **Reintentar guardado local** | Mantén abierto el mismo modal y utiliza ese botón. El POS conserva en memoria los datos del intento y busca si ya existe un ticket con la misma clave y contenido antes de intentar guardarlo. Si nunca se escribió el ticket, al salir se pierden esos datos de pago. |
| El ticket quedó guardado y aparece en la cola | Conserva el ticket. Reconecta con el operador original y comprueba la confirmación del movimiento. Si el indicador ofrece **Reintentar ticket**, reenvía el mismo registro según el error indicado. |
| Se perdió la respuesta en línea | Usa **Dejar en revisión** si aparece. Recupera conexión en el origen y verifica el movimiento por la clave original. El POS concilia automáticamente cuando recibe evidencia del movimiento correspondiente. Si sigue en revisión, entrega la clave a Administración y conserva el registro local. La ausencia en el historial por sí sola no confirma el resultado del cobro. |

Un borrador que ya estaba recuperado cuando se cortó la red puede entrar al flujo de cobro offline si conserva en memoria la verificación de la apertura y del catálogo. Para ponerlo en espera o recuperar otro borrador se requiere conexión.

El vínculo `pos-espera-origen:<id>` en el almacenamiento local conserva el ámbito del borrador antes de su alta en IndexedDB. Se verifica en cada recuperación y edición. En sede única, el formato anterior sigue requiriendo la coincidencia de terminal, operador, estación, turno y apertura. Una sede numerada exige además el vínculo explícito. Ante una discrepancia, conserva ambos almacenes y solicita revisión.

## Flujo y garantías

1. `ModalCobro` asigna una `claveVenta` UUID. Al detectar la desconexión, guarda el payload, el origen y el instante ISO del navegador en `pos-offline-v1/ventas_pendientes`. Solo después de completar la transacción local se vacía el carrito. IndexedDB mantiene la versión 1. El almacén `catalogo_cache` usa la clave compuesta de negocio y sede.
2. `CajaProvider` es el único responsable de `useConectividad` y `useOfflineSync` en cada árbol de caja. La conectividad se comprueba con `/api/health`, al montar, al cambiar la red y cada 30 segundos. La cola se relee al cambiar de sesión o conexión, al actualizarse, al recuperar el foco y al vencer la espera de un reintento.
3. `offline-sync.js` procesa en orden de fecha las ventas elegibles del negocio y usuario. Comprueba la coherencia de la cabecera y el payload. Envía el turno y el operador originales, `tenantId`, `origen_offline` y `created_at` con la misma clave. Tras 30 segundos sin respuesta se desconoce el resultado del envío. La petición podría haberse confirmado en el servidor.
4. Las pestañas comparten avisos por BroadcastChannel y se coordinan mediante Web Locks cuando el navegador lo permite. Al adquirir el bloqueo se relee IndexedDB. Si ambas llegan a enviar, la protección definitiva está en PostgreSQL. La actualización local transaccional impide que un fallo tardío revierta una confirmación.
5. `registrarVentaAction` exige la cookie válida y el usuario activo. Contrasta el origen con la sesión. El servidor determina la base operativa y los permisos vigentes. El cliente no elige una conexión ni concede permisos. Para una venta nueva, el repositorio bloquea el turno y valida que esté abierto y que el operador esté autorizado.
6. `registrarVentaCompleta` normaliza el UUID y toma un bloqueo transaccional por clave. El índice único `movimientos_clave_venta_uq` protege la misma clave dentro de cada base. Si ya existe, comprueba operador y turno y devuelve el mismo movimiento, incluso si se anuló. En una venta nueva se confirman juntos cabecera, pagos, líneas, stock, Kardex y solicitud fiscal cuando corresponda. Solo el primer registro de una factura inicia el procesamiento fiscal. Las solicitudes pendientes se concilian por el flujo fiscal.
7. Al recibir confirmación, la aplicación actualiza la cola, el historial y el catálogo. Una respuesta perdida se resuelve reintentando el mismo UUID. El ticket conserva `fecha_hora` de origen y `sincronizado_en` del servidor.

## Inventario y migraciones

**Se permite stock negativo por conflicto al sincronizar una venta offline ya cobrada.** La venta en línea sigue exigiendo existencias. Los cupos de combos permanecen vigentes. El descuento se hace en un único UPDATE por insumo agregado y se lee el saldo resultante de esa misma escritura.

Con una unidad inicial y una venta de dos unidades, el saldo queda en −1. El Kardex registra `consumo_venta` de 2 y una traza `ajuste_offline` de cantidad e importe cero con el mismo saldo y una observación del conflicto. La anulación toma solo el consumo y registra un `reingreso_anulacion` de 2. El saldo vuelve a 1.

El verificador del Kardex y la predicción de compras ya excluyen la traza del consumo físico. El Excel cronológico muestra ambas filas y el consolidado consulta `insumos.stock_actual`. En registros históricos la traza puede contener una cantidad negativa. Al interpretar exportaciones anteriores, excluye `ajuste_offline` del cálculo de unidades. Esta corrección conserva las filas históricas.

| Migración en el código | Efecto |
| --- | --- |
| v13 | Añade `movimientos.origen_offline` y `movimientos.sincronizado_en`. |
| v14 | Añade `movimientos_insumos.observacion` y admite `ajuste_offline` en la restricción de tipos. |

El historial ordinario definido en `database/migraciones-tenant.js` llega a v28. Los pasos 1 y 2 de sucursales se instalan por separado en pruebas. Para establecer qué se aplicó realmente, consulta el historial completo en **cada base operativa** autorizada y revisa la secuencia sin huecos.

```sql
SELECT version, applied_at FROM schema_migrations ORDER BY version;
```

El resultado de una base temporal solo acredita esa base. Las migraciones de negocios existentes requieren el procedimiento de autorización y respaldo del proyecto.

## Límites

- El almacenamiento local depende del origen, navegador, perfil, cuota y conservación de los datos del sitio. Perder el dispositivo o borrar esos datos puede destruir ventas sin enviar. Los registros permanecen en el navegador, incluidos los datos de entrega y facturación. Protege el acceso al perfil.
- El servidor no puede verificar de forma independiente una caída de red, la hora del dispositivo o el contenido que tenía el catálogo en el instante del cobro. Aplica las reglas vigentes y rechaza diferencias en los importes de pago recibidos. El reintento conserva el payload, sin editarlo ni crear otra clave.
- La cola cubre ventas guardadas localmente. No garantiza el arranque sin red, la ejecución con todas las pestañas cerradas ni la recuperación de una operación en línea que nunca se guardó en IndexedDB. Apertura, arqueo, ingresos, egresos y anulaciones siguen requiriendo conexión.
- La idempotencia se aplica a la misma clave en el mismo negocio. Registrar manualmente otro ticket con un UUID nuevo crea otra venta.

## Pruebas

Consulta [Pruebas del POS](PRUEBAS.md#ventas-offline) para los comandos y el aislamiento de PostgreSQL.

| Archivo | Evidencia |
| --- | --- |
| `tests/unit/offline-sync.test.js` | Confirmaciones válidas e incompletas, identidad, errores, espera progresiva y compatibilidad con errores antiguos. |
| `tests/integration/postgres-offline.test.js` | Concurrencia, repetición, identidad, cierre, solicitud fiscal sin proveedor, importe, reporte, consumo y anulación. |
| `tests/integration/postgres-consumo-caracterizacion.test.js` | Conflicto de stock, fecha, traza y restitución de insumos. |
| `tests/e2e/offline.spec.js` | Chromium, IndexedDB real, recarga, dos pestañas con y sin Web Locks, pérdida de respuesta tras el commit, sesión, usuario, negocio, cierre y recuperación. |
| `tests/e2e/delivery.spec.js` | Persistencia y sincronización de ventas locales y mototaxi. |
