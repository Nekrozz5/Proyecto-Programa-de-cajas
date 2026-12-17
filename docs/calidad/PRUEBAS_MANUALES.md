# Pruebas manuales del POS

Ejecuta los casos con datos sintéticos en un negocio y bases de prueba. Para
comparar datos persistidos usa consultas de lectura en la base del negocio.
Cada fila describe una comprobación por realizar. Registra ID de la regla,
entorno, revisión, pasos ejecutados y resultado observado en la evidencia del
PR. Los comandos y el aislamiento están en [Pruebas](../PRUEBAS.md).

## Comprobaciones locales

<a id="m01"></a>
### M01 · Arranque y migraciones

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Clúster aislado y dos negocios de prueba. Si se ensaya el paso por v9, usar una copia descartable preparada para la eliminación de estructuras antiguas de stock directo y lotes. | Aprovisionar un negocio, iniciar `npm run dev` y abrir su subdominio. Repetir el aprovisionamiento y comparar ambos historiales y el control. | El portal muestra el negocio correcto. Hay una fila por versión, incluida v10, y el máximo de cada historial coincide con `control_tenants.schema_version`. Los marcadores de un negocio aparecen exclusivamente en la base que los creó. |

<a id="m02"></a>
### M02 · Autenticación, sesión y permisos de entrada

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Proxy de prueba confiable con una IP válida. | En un intervalo de 15 minutos, hacer cinco intentos de credenciales incorrectas desde esa IP y probar credenciales válidas desde ella. | El nuevo intento queda bloqueado durante 15 minutos. |
| Proxy deshabilitado y cuenta de prueba. | Hacer veinte intentos fallidos para la misma cuenta en 15 minutos. Probar la clave correcta durante el bloqueo y después del vencimiento. | La cuenta queda bloqueada durante 15 minutos y vuelve a admitir el acceso al vencer. Los límites de canje POS tienen su propia [referencia](../SEGURIDAD.md#límites-de-emparejamiento-pos). |
| AUTH-004. Cuentas propias de cajero, administrador y perfil técnico. | Revisar el selector y acceder con el nombre técnico escrito. Como cajero, abrir `/admin`. En un cobro de prueba, declarar otro ID de prueba y cotejar el operador persistido. | El perfil técnico permanece oculto en el selector y acepta sus credenciales. El cajero queda fuera del panel. El movimiento guarda al operador de la cookie HttpOnly. |
| AUTH-004. Turno abierto y cobro preparado por el cajero. | Desde una sesión administrativa separada, dar de baja al cajero. Confirmar el cobro que seguía abierto y consultar la operación en la base de prueba. | La acción rechaza la sesión del cajero inactivo. Se conservan venta, detalle, pagos, stock, Kardex y auditoría comercial. |
| Terminal de prueba emparejada y sesión de cajero abierta. | Revocar la terminal desde administración y volver a operar desde ella. | La interfaz identifica la terminal revocada y el servidor rechaza el acceso de esa sesión. |
| Cuenta propia de prueba y formulario de alta de administrador. | Cambiar la contraseña propia sin clave actual y probar alta de administrador con menos de ocho caracteres. | Se exige la clave actual y se rechaza el alta con contraseña corta. |

<a id="m03"></a>
### M03 · Turnos y validaciones

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Cajero emparejado y estación disponible. | Abrir turno y repetir la apertura para la misma estación. Cerrar, intentar vender y registrar un egreso en ese turno. Abrir uno nuevo. | La segunda apertura y los movimientos del turno cerrado se rechazan. El nuevo turno abre con un identificador correlativo. |
| Turno abierto y producto con saldo. | Probar egresos e ingresos de cambio sin motivo, en cero y negativos. Probar ventas con cantidad cero y negativa. | Cada intento se rechaza y los movimientos y el stock permanecen iguales. |

<a id="m04"></a>
### M04 · Stock y concurrencia

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Reventa con presentación de 24 unidades y otro producto. | Comprar una presentación. Intentar superar el saldo con una línea y con dos líneas del mismo artículo. Probar un ticket de dos productos cuyo segundo producto no alcance. | La compra suma 24 unidades base. El consumo repetido se agrupa y el ticket que excede el saldo se rechaza por completo. Se conservan los pagos, el stock y el Kardex previos al intento. |
| Una unidad disponible y dos terminales de prueba con turno abierto. | Intentar vender esa unidad simultáneamente en ambas. | Se registra una venta y un consumo. La otra terminal recibe rechazo por stock y el saldo final es cero. |

<a id="m05"></a>
### M05 · Vuelto, efectivo y arqueo ciego

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Turno abierto, artículo de Bs 25. | En efectivo, ingresar Bs 50 como recibido. | El POS muestra Bs 25 de cambio y registra Bs 25 como pago en efectivo al confirmar. |
| Turno de prueba distinto con fondo de Bs 100. | Cobrar Bs 30 en efectivo y Bs 20 en QR. Registrar un egreso de Bs 10 y una reposición de sencillo de Bs 50 con sus motivos. Abrir el arqueo como cajero y declarar Bs 168 en efectivo y Bs 20 en QR. | El formulario se abre sin importes esperados. El arqueo cerrado registra Bs 170 esperados en efectivo, Bs 20 esperados en QR y diferencia de −Bs 2 en efectivo. La reposición aumenta el cajón y deja ventas y ganancia bruta iguales. |

<a id="m06"></a>
### M06 · Recetas y CPP

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Insumo comprado en kg e insumo para una reventa. | Comprar 10 kg a Bs 10/kg y otros 10 kg a Bs 20/kg. Crear una receta con cantidad en gramos, venderla y luego intentar exceder el insumo limitante. Crear también una reventa 1:1. | El CPP queda en Bs 15/kg y se actualiza el costo de las recetas vinculadas. El Kardex refleja la masa consumida en unidad base. La venta que excede el saldo se rechaza sin cambiarlo. La reventa usa un insumo como saldo físico. |

<a id="m07"></a>
### M07 · Anulación y reapertura

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| VENTA-007. Turno abierto, venta con receta y saldos iniciales anotados. | Cambiar la receta o el CPP después de vender. Verificar que el cajero carece del botón de anular y confirmar con su sesión un formulario que seguía abierto en el perfil administrativo. Como administrador, probar un motivo de dos caracteres rodeados por espacios. Anular con motivo válido y repetir. | Cada rechazo conserva venta, detalle, pagos, stock, Kardex y auditoría. La anulación autorizada restaura el consumo original una vez, guarda ejecutor, fecha y motivo, y excluye el cobro de arqueos, ventas, ganancias y gráficos. |
| VENTA-007. Turno con venta y administrador habilitado. | Preparar una anulación en administración y cerrar el turno desde el POS. Confirmar la anulación pendiente. Abrir otro turno en la misma estación con otro cajero e intentar reabrir el turno cerrado. Cerrar el turno de ese cajero. Abrir un turno para el titular original en otra estación e intentar reabrir de nuevo. Cerrar el turno que genera el segundo conflicto. | La anulación se rechaza y conserva venta, detalle, pagos, stock, Kardex y auditoría tras el cierre. Cada reapertura incompatible deja intacto el turno cerrado, su contador, su historial, sus eventos de auditoría y sus trabajos de correo. El turno que causa el conflicto sigue abierto. |
| Turno original cerrado y libre de ambas colisiones. Dos sesiones administrativas independientes. | Preparar la reapertura del mismo turno en ambas sesiones con motivos distintos y confirmar a la vez. En el POS del titular, volver a cerrar el turno con un conteo distinto. Comparar la bitácora, el historial del turno y los trabajos de correo. | Una sola sesión confirma la reapertura y el contador aumenta una vez. El evento guarda al ejecutor y su motivo. Se conservan ambos arqueos y sus diferencias. Hay un trabajo de correo por cierre. La reapertura y su rechazo producen cero trabajos adicionales. |

<a id="m08"></a>
### M08 · Multicaja

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Administrador y dos cajeros en perfiles distintos. | Crear «Caja 2 - Barra» en administración. Abrir turnos simultáneos en dos estaciones y operar en ambas. Intentar desactivar una estación ocupada. Tras cerrar, reducir a una estación activa e intentar desactivarla. | Los turnos registran sus propios movimientos. Se bloquea desactivar una estación ocupada o la última activa. |
| Dos perfiles de cajero emparejados. Caja principal con fondo de Bs 100 y «Caja 2 - Barra» con Bs 40. | Cobrar Bs 30 mixtos en Principal (Bs 10 efectivo y Bs 20 QR) y Bs 25 en efectivo en Barra. Cerrar Principal con Bs 109,99 en efectivo y QR sin declarar. Cobrar otros Bs 30 en efectivo en Barra y cerrarla con Bs 95 en efectivo y QR cero. | Principal espera Bs 110 en efectivo y Bs 20 en QR, con falta de Bs 0,01 en efectivo y QR real y diferencia sin declarar. Barra sigue operativa después del cierre de Principal, espera Bs 95 en efectivo y Bs 0 en QR, y cierra con diferencia cero. Cada cobro queda ligado a su turno y operador. |

<a id="m09"></a>
### M09 · Reportes y exportaciones

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Periodo con ventas, descuentos, compra, anulación y turno cerrado. | Descargar Excel Contable, CSV y PDF de turno. Contrastar el periodo, columnas, movimientos y totales con la fuente. Revisar gráficos de siete días, por hora, por producto y medio de pago. | El Excel contiene las [diez hojas](../ARQUITECTURA.md#reportes-contables-y-auditoría) y conserva CMV histórico, descuento por línea, saldos de Kardex y totales. El CSV abre con las columnas esperadas. El PDF presenta resumen, estimaciones tributarias y movimientos. Los gráficos concilian con ventas completadas. |
| Compra válida y otra incompleta en el mismo periodo. | Consultar *Pendientes Fiscales*, descargar el paquete mensual e intentar exportar RCV Compras TXT y Excel. Repetir tras completar los datos de prueba. | El pendiente indica origen y campos faltantes. El paquete lo muestra en *Pendientes* y lo excluye de *RCV Compras Validado*. Se bloquea el RCV mientras hay pendientes. El RCV validado tiene 22 columnas. |

<a id="m11-local"></a>
### M11 local · Traducción automática en navegador

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Chrome con traducción automática habilitada y negocio de prueba. | Abrir el cobro y el panel administrativo, navegar y operar después de que Chrome evalúe la traducción. | Las directivas `notranslate` se conservan y ambas pantallas responden sin errores de reconciliación del DOM. |

<a id="m12"></a>
### M12 · Modificadores y catálogo

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Producto con receta de leche entera, insumo sustituto y extras. | Configurar grupo único obligatorio con opción por defecto, leche de almendras +Bs 1,50, y grupo múltiple opcional con extra de café +Bs 3, sirope +Bs 2 y variantes operativas como «Sin azúcar». Asignarlos al producto. Probar selección incompleta y cobrar con reemplazo y extra. | Aparece el modal, se exige completar obligatorios y el precio sube Bs 4,50 con las dos opciones. Se descuentan las cantidades exactas de sustituto y extra. La leche entera queda intacta. El ticket conserva costo y recargo de las opciones. |
| Ticket anterior y administrador. | Anular el ticket y cotejar movimientos con `detalle_movimientos_modificadores`. | Se reintegran sustituto y extra según el consumo original y la leche entera conserva su saldo. |
| Catálogo con varias categorías y resultados de búsqueda. | Activar varias categorías, usar el buscador y confirmar una venta. | Listado y contadores se actualizan al filtrar. Registra si el filtro persiste tras cobrar. El checklist anterior esperaba un reinicio, pero el [catálogo actual](../../app/caja/_components/CatalogoProductos.js#L36) mantiene estado local y expone controles explícitos para limpiarlo. |

<a id="m13"></a>
### M13 · Combos

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Receta y reventa 1:1, ambas con saldo. | Crear un combo con ambas y cupo de cinco, vender hasta agotar el cupo, intentar una sexta venta y anular una anterior. Configurar otro combo con inicio futuro. | El costo es la suma de componentes. Se descuentan los insumos y una unidad de cupo por venta. El sexto cobro se bloquea y la anulación repone el stock y el cupo. La promoción futura aparece habilitada desde su inicio. |

<a id="m14"></a>
### M14 · Régimen, snapshot y permisos fiscales locales

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Negocio de prueba con configuración contable y datos sintéticos de comprador. | Intentar facturar en control interno. En Régimen General capturar tipo y número de documento, incluido CI. Registrar venta y egreso, cambiar IVA e IT y consultar los movimientos previos. | Control interno bloquea emisión fiscal y congela tasas cero. En régimen general se guarda la identidad y el snapshot de cada movimiento. El cambio de configuración conserva los importes históricos. La confirmación fiscal se verifica en [M22](#m22). |
| Régimen General, estación y cajero de prueba. | Deshabilitar por separado `habilita_respaldo_fiscal` de estación y `puede_registrar_respaldo_fiscal` del cajero. Probar una venta y un egreso con respaldo fiscal con cada restricción. | El servidor rechaza ambos intentos y deja igual el historial comercial. |
| Dos bases de prueba y recibos internos registrados. | Verificar las protecciones y auditoría de [Contabilidad B](../CONTABILIDAD_B_V10.md) con cambios de importe y borrado de pago en copias aisladas. Revisar eventos de anulación, cierre y reapertura y numeración de recibos. | PostgreSQL rechaza los cambios históricos. Los eventos preservan el movimiento original y los recibos usan su propia secuencia. |

<a id="m15"></a>
### M15 · Mixto y descuentos

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Ticket de Bs 30. | Cobrar Bs 10 en efectivo y Bs 20 en QR con Bs 50 recibidos. Probar también un desglose que difiera un centavo. | Se muestra Bs 40 de cambio y se guardan ambas porciones con el mismo ID de movimiento. El desglose incorrecto se rechaza. |
| VENTA-004. Turno abierto, ticket bruto de Bs 10,00 y cuentas de cajero y administrador. | Probar Bs 1,50 y Bs 1,51 con ambos roles. Como administrador, probar también descuentos de Bs 9,99, Bs 10,00 y Bs 10,01. Comparar venta, detalle, pagos, stock, Kardex y auditoría antes y después de cada rechazo. | El cajero puede cobrar Bs 8,50 y recibe el aviso del tope para Bs 1,51. Administración puede cobrar Bs 8,50, Bs 8,49 y Bs 0,01. El descuento de Bs 10,00 deja neto cero y el cobro ordinario exige un neto positivo. El descuento de Bs 10,01 excede el bruto. Cada rechazo deja el estado comercial intacto. |
| VENTA-004. Ticket bruto de Bs 35,90 y cajero. | Probar Bs 5,39 y Bs 5,40 como descuentos. | El 15 % equivale a Bs 5,385. El redondeo permite Bs 5,39 y se rechaza Bs 5,40 sin cambios comerciales. |
| Ticket de tres precios distintos, subtotal Bs 40. | Aplicar Bs 5 de descuento y cotejar los netos en el detalle del Excel. | Los descuentos reparten Bs 5 y los ingresos suman Bs 35. |

<a id="m16"></a>
### M16 · Kardex e integridad

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Insumos en ml o g y operaciones de compra, merma, venta, reverso o anulación. | Desplegar el Kardex y ejecutar **Auditar Integridad del Kardex Ahora**. Cotejar costos y saldos tras cada operación. | Los costos métricos preservan hasta seis decimales. El número de insumos auditados coincide con el inventario y hay cero descuadres. |

<a id="m17"></a>
### M17 · Presentaciones y vencimiento

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Presentación de café de 170 g, con CPP y saldo conocidos. | Comprar una, registrar una merma de envase cerrado y contar dos envases y 35 g sueltos. Declarar vencimientos sucesivos con saldo positivo y con saldo cero. | Compra y merma mueven 170 g cada una. El Kardex guarda nombre y factor, la merma y el conteo conservan el CPP y el conteo guarda 375 g, desglose y delta. Con saldo se conserva la fecha más próxima. Con saldo cero se adopta la nueva. El radar informa fechas y carece de selector de lotes. |

<a id="m18"></a>
### M18 · Respaldo de compras

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Régimen General de prueba con IVA configurado al 13 % y proveedor sintético. | Registrar compra con factura, proveedor, NIT, autorización o CUF, código de control y tipo de compra. Revisar Kardex y respaldo fiscal, hoja *Resumen Contable* y alcance tributario del PDF de turno. | El Kardex incluye la compra y persiste `nro_autorizacion_cuf`, `codigo_control` y `tipo_compra`. El crédito de compras se refleja en el Excel según el snapshot. El PDF presenta los impuestos de los egresos del turno, según el [generador del PDF](../../app/admin/exportarPDF.js#L74). La validación de uso fiscal corresponde a [M22](#m22). |

<a id="m19"></a>
### M19 · Mostrador y mototaxi

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Propietario, cajero, administrador y turno abierto. | Habilitar el servicio en configuración. Hacer cobros locales y mototaxi en efectivo, QR y mixto. Completar datos de un envío, desmarcarlo antes de cobrar y revisar el movimiento local. Anular otro envío y cerrar. Inspeccionar el historial. | Aparece mototaxi y siguen ocultas las apps reservadas. Se conservan canal y desglose. El canal local guarda entrega y referencia en `NULL`. El historial del envío conserva datos tras anular, el stock se repone y sus pagos quedan fuera del cierre. |
| Mototaxi activo y sesión abierta antes del corte de red. | Cobrar un envío offline, cotejar IndexedDB y reconectar. | La venta confirmada conserva canal, datos de entrega, clave y fecha originales. |

<a id="m21"></a>
### M21 · Jerarquía de roles

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| AUTH-004. Propietario, administrador y perfil técnico del negocio de prueba. | Revisar navegación del propietario y abrir configuración contable, fiscal y de delivery. Revisar el selector de roles, el directorio y los formularios de baja y cambio de clave. | La barra muestra «Propietario(a)» y el propietario dispone de esas opciones. El perfil técnico queda fuera del directorio y de las opciones de alta. La jerarquía protege su cuenta contra la baja y el cambio de clave por roles comerciales. |

<a id="m24"></a>
### M24 · Recuperación offline

Usa un perfil de prueba y conserva los datos del sitio. Los [fallos controlados en Chromium](../../tests/e2e/offline.spec.js#L448) se retiran al dispararse. Registra por separado cada ensayo manual, incluido el de dos terminales.

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| OFF-001. Turno abierto sin red, dos cafés de Bs 25 con vainilla de Bs 1 por unidad, un jugo de Bs 20 y descuento de Bs 2,50 con motivo. | Ensayar por separado un fallo de apertura de IndexedDB, cuota agotada y aborto de la transacción después del éxito de la solicitud. Confirmar el cobro, comprobar el carrito, retirar el fallo y repetir en el mismo modal. Reconectar. | Tras el fallo siguen las dos líneas, cantidades, vainilla, descuento y motivo, sin aviso de guardado ni fila nueva. El reintento conserva la clave y vacía el carrito solo tras guardar una fila. Se confirma un movimiento de Bs 69,50, un pago y consumos de dos cafés y un jugo. |
| OFF-001. Mismo pedido, escritura confirmada en IndexedDB con respuesta perdida para el modal. | Revisar la cola y reintentar primero con otro descuento y luego con el original. Reconectar. | El intento modificado se bloquea. El original recupera la única fila con su clave, fecha y contenido intactos. Se descuenta el stock una sola vez. |
| OFF-002. Turno abierto con conexión y sin pendientes visibles. | Interrumpir la lectura de pendientes al declarar el arqueo y restaurarla después del intento. | Se informa el error, no se envía el cierre y el turno continúa abierto. |
| Turno y sesión abiertos, dos terminales y datos de prueba. | Cobrar sin red en una terminal. Intentar cerrar allí, cerrar desde la otra terminal, reconectar la primera y revisar tickets locales. Reabrir el turno original con autorización y reintentar el ticket sin cambiar su contenido. | El guardado local se confirma antes de vaciar el carrito. El arqueo local se bloquea y el cierre remoto deja el ticket en revisión. Tras reabrir se confirma una vez con el movimiento y el turno originales, siguiendo la [guía de recuperación](../VENTAS_OFFLINE.md#uso-y-recuperación). |

<a id="m26"></a>
### M26 · Ventas en espera

Usa un negocio de prueba, un turno con Bs 100 de fondo y un perfil de navegador dedicado. Conserva los datos del sitio entre pasos. Los importes y saldos de la tabla son resultados esperados.

| Caso | Acciones | Resultado esperado |
| --- | --- | --- |
| ESP-001 · A, B y C | En A agrega tres cafés con canela (Bs 25 más Bs 1 por unidad) y uno sin canela, con descuento de Bs 2. Cierra el modal de cobro y guarda A. Cobra B, un jugo de Bs 20, en efectivo. Recarga. Agrega C, un sándwich de Bs 30. Al recuperar A usa **Guardar actual y continuar** para C. Cambia el café a Bs 27 y simula que solo hay dos cafés disponibles antes de aceptar A. Restablece la disponibilidad a diez, verifica de nuevo y acepta. Completa el motivo del descuento y cobra A en efectivo. Cancela una vez el descarte de C, después confírmalo. Declara Bs 229 al cerrar. | A pasa de Bs 101 estimados a Bs 109 vigentes y queda bloqueado mientras falta stock. El motivo se introduce de nuevo. Los dos pagos son Bs 20 y Bs 109. Solo se consumen un jugo y cuatro cafés. Los saldos desde 1, 10 y 10 unidades son 0 jugos, 6 cafés y 10 sándwiches. C queda sin movimiento, pago ni consumo. El cierre queda sin diferencia. |
| ESP-002 · Ámbito y corrupción | Guarda un borrador y abre dos pestañas en el mismo perfil. Recupera desde una y comprueba el estado en la otra. Cambia al segundo cajero y abre un turno de prueba. Repite en otro negocio. En un perfil de pruebas dedicado, incluye una fila de espera del turno con cantidad cero junto a una válida. Intenta cerrar tras resolver la válida. | Solo el titular en su apertura puede recuperar el borrador y una sola pestaña lo controla. La fila corrupta queda oculta y preservada. El cierre se detiene con un aviso sobre el almacenamiento. Después de un cierre válido y una reapertura autorizada, los borradores de la apertura anterior quedan fuera de la lista. |
| ESP-003 · Fallos y cobro incierto | Simula falta de cuota al guardar A y vuelve a intentar. En ventas distintas, pierde la respuesta de cobro en línea antes y después del registro. En otro borrador recuperado, corta la red, induce un fallo de guardado del ticket y usa **Reintentar guardado local**. Repite si se escribió el ticket pero se perdió la confirmación. Reconecta y abre **Ver tickets locales**. | Un fallo al pausar conserva carrito y descuento. El cobro en revisión conserva la clave original. Si se registró, aparece un solo movimiento con su pago y consumo. Sin evidencia, la revisión persiste y el cierre queda bloqueado. El reintento local usa el mismo ticket, la cola bloquea el arqueo hasta confirmar y el cajero nunca pide otro pago. |

**Registro de la fase 05.** Se revisó el recorrido y se añadió cobertura al
[archivo de regresión](../../tests/e2e/ventas-en-espera.spec.js). Pendientes la corrida
en Chromium y los ensayos manuales de la tabla. El resultado unitario histórico
de la fase 02 se consigna en la [matriz de cobertura](MATRIZ_COBERTURA.md#ventas-en-espera).

<a id="m25"></a>
### M25 · Recibos térmicos en navegador y en papel

Usa un negocio y un turno de prueba, sin servicios fiscales externos. Prepara ventas sintéticas distintas y pon en otra fila del historial una referencia fácil de reconocer. Para comprobar privacidad, usa marcadores diferentes para comprador, documento, teléfono, dirección, costo y motivo del descuento en los datos de prueba que los admitan. Registra el movimiento confirmado de cada venta.

| Caso | Preparación | Qué debe aparecer en 58 y 80 mm |
| --- | --- | --- |
| A · Efectivo exacto | Una línea de Bs 25,00, cobrada en línea con Bs 25,00 recibidos. Abre **Imprimir** en **Último Ticket** antes del primer intento. | Una sola línea, efectivo y recibido Bs 25,00, cambio Bs 0,00. El primer intento va sin la marca **COPIA**. Desde el historial lleva esa marca. |
| B · Mixto con descuento y conceptos largos | 36 productos distintos, una unidad por línea y subtotal de Bs 10,00 por línea con el adicional incluido. Usa «Ají de maní con piñón y limón» en 34 líneas, «Ají y piñón» seguido de 12 repeticiones de «Ñandú» con adicional Bs 0,04 en la penúltima y «Última opción con limón» en la última. En la penúltima usa precio base Bs 9,96. Registra bruto Bs 360,00, descuento Bs 2,50 con motivo sintético, efectivo aplicado Bs 157,50, QR Bs 200,00 y recibido Bs 160,00. Selecciona **Reimprimir**. | **COPIA**, 36 líneas en orden, modificadores legibles, descuento −Bs 2,50 una vez, total Bs 357,50 y cambio Bs 2,50. Busca el último modificador y comprueba que los importes, acentos y la ñ se conservan al paginar. |
| C · QR | Una línea de Bs 20,00, con un modificador de Bs 0,00 que contenga tildes y ñ, cobrada íntegramente por QR. Abre **Reimprimir**. Para el histórico sin número de recibo ni ID de producto, usa el caso de presentación [unitario](../../tests/unit/ticket-termico.test.js#L81) para obtener datos equivalentes de prueba. | **COPIA** y QR Bs 20,00, sin efectivo, recibido ni cambio. QR es una etiqueta de pago. En el histórico se ven el movimiento y el respaldo «Línea #…». La fecha de origen se muestra en hora de La Paz, incluso si la sincronización es posterior. |

1. En **Papel**, selecciona 58 mm y pulsa **Imprimir ahora**. Elige **Guardar como PDF** en el diálogo. Selecciona el ancho de hoja que corresponda y 100 % de escala, con encabezados y pies desactivados. Registra tamaño y márgenes del diálogo. Para comparar con el ensayo aislado, usa alto de 200 mm y márgenes de página cero si la vista del navegador lo permite. Reabre desde el historial para repetir en 80 mm. Para volver a observar un primer original en el otro perfil, usa una venta sintética nueva del caso A.
2. Recorre todas las páginas del PDF. Coteja movimiento, fecha, cantidades, subtotales, pagos y total. Verifica que haya contenido en cada página y que la última incluya el final del ticket. Busca los marcadores privados y la referencia de la otra venta. Deben quedar fuera junto con el selector de papel, botones, avisos, navegación y filas del historial. Revisa que cifras y palabras largas quepan en el ancho y que ningún salto pierda líneas ni separe un modificador de su concepto cuando el conjunto cabe en una hoja.
3. En otra venta A, cancela el primer diálogo. Usa **Preparar copia** y verifica la marca y el mismo movimiento. Si la vista sigue esperando el diálogo, usa **Cerrar vista previa** y recupera **Reimprimir** en el historial. Repite tras elegir otra venta y confirma que solo se prepara la fila seleccionada. Coteja que imprimir, cancelar y reimprimir conservan la cantidad de movimientos, pagos y consumos de cada venta.
4. Con sesión y turno abiertos, corta la red en el perfil de prueba y guarda una venta. Comprueba el aviso local y la ausencia de un ticket imprimible. Reconecta y, hasta que el servidor confirme, conserva la misma venta en la cola. Después de confirmarse debe ofrecer **COPIA** con el movimiento definitivo. Si queda en revisión, sigue [M24](#m24). Ante una lectura fallida con conexión restablecida, usa **Reintentar consulta** o abre la copia desde el historial.
5. Prueba la copia con cajero titular y venta propia, y con administrador o propietario del mismo negocio. Comprueba el rechazo con otro cajero, otro negocio o el perfil técnico. Repite con aporte, egreso, venta anulada y turno cerrado. Para comprobar la segunda lectura, deja una vista abierta, anula la venta de prueba desde otra sesión autorizada y pulsa **Imprimir ahora** en la primera. El diálogo no debe abrirse. Los [casos de integración](../../tests/integration/postgres-tickets.test.js#L157) y [el recorrido E2E](../../tests/e2e/tickets-termicos.spec.js#L156) detallan los límites de acceso y la revalidación.

#### Ficha de piloto por equipo

Completa una fila por combinación de estación, impresora, navegador y perfil. Cuando el operador solicite la prueba y facilite acceso, elige la impresora en el diálogo, selecciona el tamaño del rollo y envía una sola copia sintética por intento. Empieza con la copia B para ver importes, modificadores y saltos. Anota las opciones usadas, mide ancho de rollo, ancho útil y márgenes reales a izquierda y derecha, y comprueba legibilidad, números completos, continuidad del papel, espacio de arrastre y corte final. Comprueba A y C con una copia de cada caso cuando el operador autorice esos intentos. Registra fecha, casos y referencia a la copia de prueba, y marca **Validado**, **Con incidencia** o **Pendiente**. Si falta equipo o acceso, deja **Pendiente** y continúa las ventas. Una copia se puede recuperar mientras la venta y el turno sigan vigentes.

| Equipo, estación y conexión | SO, navegador y versión | Controlador y versión | Perfil, rollo medido y ancho útil | Márgenes y escala | Legibilidad, saltos y corte | Fecha, evidencia y resultado |
| --- | --- | --- | --- | --- | --- | --- |
| Por identificar | Por registrar | Por registrar | 58 mm nominal. Ancho útil por medir | Por medir en papel | Por comprobar | Pendiente de equipo y copia física |
| Por identificar | Por registrar | Por registrar | 80 mm nominal. Ancho útil por medir | Por medir en papel | Por comprobar | Pendiente de equipo y copia física |

El contenido del POS reserva 5 mm por lado en 58 mm y 4 mm por lado en 80 mm, con 48 y 72 mm útiles de diseño, respectivamente. La hoja y los márgenes del controlador se seleccionan en el diálogo. La vista previa PDF comprueba el contenido y la paginación del navegador. La ficha en papel acredita la combinación concreta de terminal y controlador.

## SMTP externo

Usa un entorno aislado, un proveedor SMTP de pruebas y buzones controlados.
Antes de enviar, aprueba explícitamente el entorno, los destinos exactos, el
remitente, el contenido sintético, la cantidad de mensajes y los reintentos.
Restringe la salida SMTP a los destinos aprobados y aplica el límite de envíos
en el entorno de ensayo. Configura `SMTP_USER`, `SMTP_PASS` y
`SMTP_ENCRYPTION_KEY` mediante el mecanismo de secretos del entorno. En la
evidencia usa alias para las direcciones y omite credenciales y códigos.

<a id="m10"></a>
### M10 · Envío, cierre y fallos SMTP

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| NOT-001 y NOT-002. Un turno sintético y un único buzón activo y verificado. Los registros pendiente e inactivo usan alias sintéticos fuera de la lista permitida. | Con la ficha aprobada, usar «Probar Conectividad SMTP» con el buzón indicado, cerrar el turno y verificar el reporte automático antes de reenviarlo una vez desde el historial. Revisar en el transporte de ensayo los destinatarios de cada intento. Identificar el reenvío como manual en la evidencia y asociar ambos reportes al mismo turno mediante sus identificadores de mensaje. | Los intentos apuntan únicamente al buzón autorizado y allí se observan el correo de prueba, el reporte y el reenvío. El arqueo queda persistido antes del procesamiento de la cola y el cierre responde sin esperar la entrega. Los dos adjuntos se abren, cuadran con el arqueo sintético y pertenecen al mismo turno. |
| NOT-001 y NOT-003. Transporte local simulado. | Simular autenticación rechazada y timeout en el correo de prueba. En el cierre, interrumpir el proceso de ensayo tras la aceptación simulada y devolver un rechazo parcial al procesar otro arqueo. | Se informa cada error simulado. El cierre queda guardado, la reserva se recupera y solo el destinatario rechazado figura en el reintento parcial. |

La ficha inicial de M10 propone tres mensajes a un solo buzón, con un reenvío
manual incluido y cero reintentos automáticos autorizados. Si un intento falla
o queda incierto, consulta el proveedor y el buzón antes de autorizar otro.
Confirma que la cola de prueba quede sin envíos pendientes antes de cerrar el
ensayo.

| Evidencia externa de M10 | Registro requerido | Estado |
| --- | --- | --- |
| Aceptación SMTP | Hora con zona, identificador de mensaje y aceptación del proveedor para el destino autorizado, incluido el reenvío. Guardar también las marcas de cierre y respuesta del POS. | Pendiente |
| Llegada al buzón | Hora real de llegada, carpeta y coincidencia del identificador para cada mensaje. Marcar el reenvío manual y calcular el tiempo de aceptación a llegada. | Pendiente |
| Contenido del Excel | Descargar y abrir los dos `Reporte_Turno_<id>_<fecha>.xlsx` recibidos. Cotejar turno, hojas «Arqueos de Caja» y «Movimientos», conteos y totales contra los datos sintéticos aprobados. | Pendiente |

La comprobación con un proveedor ante autenticación rechazada o demora del
saludo, y su recuperación posterior, sigue pendiente de un ensayo propio.

<a id="m20"></a>
### M20 · Configuración y destinatarios

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| NOT-003. Dos negocios sintéticos, configuraciones SMTP distinguibles y destinos aprobados. | Enviar una prueba desde cada negocio. Guardar parámetros nuevos en uno y repetir ambos envíos sin reiniciar. Revisar el formulario tras recargar y comprobar el cifrado persistido mediante una consulta que devuelva solo el resultado de la comprobación. | El siguiente envío del negocio editado usa los parámetros nuevos y el otro conserva los suyos. El formulario mantiene la contraseña guardada oculta. |
| NOT-002. Dos destinatarios nuevos con buzones o alias controlados y autorizados. | Dar de alta el primero, comprobar que llega el código, probar uno erróneo y luego el válido. Para el segundo, esperar más de 15 minutos antes de introducir su código. | El correo trae cuatro cifras. El intento erróneo incrementa el contador y conserva el estado pendiente. El válido cambia a «Verificado» y habilita reportes. El vencido se rechaza. |

Los recorridos con proveedor y con interfaz siguen pendientes. Los casos
locales de [vigencia y contador](../../tests/integration/postgres-correos-cierre.test.js#L157)
y [recarga por negocio](../../tests/integration/postgres-correos-cierre.test.js#L228)
usan dobles y quedan pendientes de ejecución en esta revisión.

## Proveedor fiscal externo

<a id="m22"></a>
### M22 · Factura.bo, SIAT piloto y revisión contable

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Negocio de prueba sin credencial propia o con proveedor deshabilitado, con trazas de salida disponibles. | Revisar el comportamiento al guardar un recibo y al procesar una solicitud fiscal ya pendiente. | El recibo no genera solicitud ni tráfico. Una solicitud sin condiciones de envío permanece pendiente y no emite tráfico. |
| Sandbox remoto `mock` y excepción de cafetería configurada según [Contabilidad D](../CONTABILIDAD_D_V12.md#activación). | Procesar la venta sintética y comparar solicitud y movimiento. | La solicitud queda `simulada` y CUF y número confirmado quedan ausentes en el movimiento. |
| Cuenta propia en SIAT piloto, actividad y productos homologados. | Comparar emisión y consulta para CI y NIT. Contrastar identificación excepcional solo con el contrato escrito del proveedor. Probar ausencia de identificación sobre Bs 1.000 y sustitutos improcedentes. | Una confirmación exige estado, NIT, sucursal, punto de venta, fecha, total, número y CUF coincidentes. Se coteja IVA y se registra cualquier diferencia. Los casos improcedentes se bloquean. |
| SIAT piloto con escenarios de respuesta controlados y factura sintética confirmada. | Probar timeout, 409, rechazo, búsqueda en historial y reintento. Conciliar clave, paginación y vigencia con el proveedor. Anular fiscalmente y comparar el historial interno. | Hay como máximo un documento por solicitud. Los estados inciertos y rechazados tienen evidencia conciliable. La anulación fiscal conserva su propio ajuste y el flujo interno conserva su estado independiente. |
| RCV validado localmente, paquete mensual y documentos de respaldo. | Conciliar compras, pagos y documentos con el responsable contable antes de usar la salida fiscal. | Los documentos del periodo se cuentan una vez y los pendientes y discrepancias quedan identificados. La evidencia consigna el criterio del responsable contable. |

## Infraestructura y restauración

<a id="m11"></a>
### M11 · Proxy, cookies y múltiples terminales

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Despliegue HTTPS de prueba con proxy de confianza y dos terminales. | Iniciar sesión desde ambas, revisar la cookie y los encabezados de `/api/caja`. Abrir y cerrar desde terminales de prueba y volver a consultar estados. | La cookie incluye `Secure` con el protocolo reenviado correcto. La respuesta incluye `Cache-Control: no-store` y las terminales consultan estados actualizados de sus turnos. |

<a id="m23"></a>
### M23 · Reinicio, respaldo y restauración

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| NOT-001 y NOT-003. Instancia desechable del procesador, base y proveedor SMTP de ensayo autorizados. | Interrumpir solo la instancia de prueba durante un envío. Con otra instancia de ensayo y la misma clave de cifrado, comprobar el turno, recuperar el trabajo al vencer la reserva y cerrar un segundo turno. Conciliar con el proveedor y el buzón antes de un reenvío adicional autorizado. | La instancia de reemplazo descifra la configuración, conserva destinatarios, recupera el trabajo del primer arqueo y envía el nuevo Excel. Ambos cierres quedan guardados. La evidencia identifica las posibles recepciones duplicadas tras una aceptación incierta. |
| Dos copias aisladas de negocios con v11 y respaldos de prueba. | Aplicar v12 y las pendientes. Ensayar la recuperación de cada copia siguiendo [Contabilidad D](../CONTABILIDAD_D_V12.md#antes-de-aplicar-la-v12) y el [procedimiento de respaldos](../RESPALDOS_S3.md#ensayo-aislado-de-restauración). Comparar prefijo, versión, SHA-256, historial, conteos y datos representativos. | Se valida versión y objeto de cada negocio. La restauración recupera su versión y sus datos esperados sin intercambiar negocios. Se registra el alcance del despliegue pendiente por base. |

La [prueba local de cola y recuperación](../../tests/integration/postgres-correos-cierre.test.js#L27)
interrumpe un subproceso con transporte simulado. La recuperación en un
entorno externo con SMTP sigue pendiente de autorización y ejecución.

## Capacidades reservadas

Los criterios de reactivación de [marca, temas y apps de comida](../FUNCIONES_OCULTAS_Y_RESERVADAS.md)
pertenecen al trabajo de reactivación. La ocultación vigente de las apps se
revisa en [M19](#m19). Los casos de homologación de pagos mixtos fiscales, líneas
con modificadores y notas de crédito o débito se rigen por
[Contabilidad D](../CONTABILIDAD_D_V12.md#validación-pendiente-para-cerrar-la-tarjeta).
