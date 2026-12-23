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
| Clúster aislado y dos negocios de prueba. Si se ensaya el paso por v9, usar una copia descartable preparada para la eliminación de estructuras antiguas de stock directo y lotes. | Aprovisionar un negocio, iniciar `npm run dev` y abrir su subdominio. Repetir el aprovisionamiento y comparar ambos historiales y el control. | El portal muestra el negocio correcto. Hay una fila por versión de v1 a v30, incluida la v10 histórica, y el máximo de cada historial coincide con `control_tenants.schema_version`. Los marcadores de un negocio aparecen exclusivamente en la base que los creó. |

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

<a id="m41"></a>
### M41 · Historial unificado de acciones de usuarios

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| AUD-001. Dos negocios sintéticos con IDs locales iguales, turno cerrado y dos sesiones administrativas. | En Arqueos abre **Historial unificado de acciones de usuarios**. Confirma una reapertura y repite desde la segunda sesión pendiente. Pulsa **Consultar historial** y vuelve a abrir el panel tras recargar la página. | Una sola reapertura confirmada con referencia estable, ejecutor administrativo, turno y motivo. La petición rechazada no añade una acción. La segunda empresa no recibe el evento. El cajero queda fuera de la consulta. |
| Negocio sintético con una venta anulable, compra corregible, usuario de prueba y descuento supervisado. | Anula la venta, corrige la compra, da de alta y baja al usuario, cambia una credencial y un permiso fiscal, y consume una autorización de descuento. Repite una anulación y una corrección ya confirmadas. Consulta por tipo e ID de ejecutor o aprobador. | Cada hecho confirmado aparece una vez, el reverso de compra y el reingreso de stock quedan excluidos. El descuento muestra ejecutor y autorizador distintos. Las repeticiones rechazadas quedan fuera. No se serializan credenciales ni detalles privados. |
| Más de 50 hechos simultáneos, navegador a 360 px. | Consulta un día local y recorre las páginas con Tab y Enter. Revisa cobertura, aplica filtros sin coincidencias, interrumpe el POST de consulta y restaura la conexión. Pulsa **Reintentar consulta**. | Orden y referencias estables entre páginas. Se distinguen carga, vacío y error. La consulta recuperada muestra el mismo conjunto solicitado. Los filtros y botones son accesibles con teclado y el historial cabe en el ancho disponible. |

<a id="m29"></a>
### M29 · Devoluciones parciales

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| VENTA-009. Negocio sintético v16, administrador, fondo Bs 100, stock 10, receta de una unidad con costo Bs 2,50. | Vender tres unidades de Bs 4 con descuento de Bs 2, efectivo Bs 4 y QR Bs 6. En el historial a 360 px, abrir **Devolver** con Enter. Interrumpir la consulta, reconectar y reintentar. Pedir cuatro unidades. Probar un motivo de dos caracteres y luego uno válido. | Carga y error visibles. Tras reintentar hay tres disponibles. El motivo corto impide avanzar y el exceso se rechaza sin egreso. Tab recorre cantidad, reposición y motivo. El diálogo cabe en la pantalla. |
| Misma venta. | Devolver una unidad cada vez. Reponer la primera y la tercera. En el escenario AD de Chromium se pierde la primera respuesta después de guardar. Pulsar **Recuperar resultado**. Revisar cada destino y cerrar el diálogo con Escape. | Bs 3,33, 3,34 y 3,33. Efectivo Bs 1,33, 1,34 y 1,33 más QR Bs 2 cada vez, sin confirmación externa. El resultado recuperado advierte contra una segunda entrega. El foco vuelve a **Devolver**. Tres egresos, stock 9, ventas netas cero, CMV Bs 2,50, arqueo Bs 100 y QR cero. El ticket original queda intacto y sin saldo. |
| Otra venta igual y dos vistas administrativas de la última unidad. Recibo con solicitud fiscal sintética y sesión de cajero separada. | Autorizar la última unidad en ambas vistas. Reconsultar el saldo, intentar anular la venta y el egreso. Comprobar el recibo fiscal y el acceso del cajero. | Solo una autorización añade una salida. Sin cuarta unidad, anulación ni devolución fiscal. El cajero carece del botón. No se realizan operaciones bancarias ni fiscales reales. |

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
| REP-001. Negocios sintéticos AX y AY de comparación, con estación y canal local, ventas netas de Bs 100 y 125 (AX) y Bs 200 y 250 (AY) el 31/12/2024 y 01/01/2025. | Abrir Inteligencia Comercial → Comparación de ventas con teclado. Elegir el 01/01/2025 y periodo anterior equivalente, filtrar la estación y canal local. Comparar 02/01/2025 y 01/03/2024 para comprobar medianoche y fin de mes. Elegir una base vacía de dos días y luego un periodo futuro. Invertir el rango, corregirlo, interrumpir la consulta y reintentar. Cambiar el canal durante la carga. Repetir en AY y a 360 px. | AX muestra +Bs 25 y +25 %, AY +Bs 50 y +25 %. Las ventas de medianoche pertenecen al día siguiente. Aparecen las advertencias de duración, periodo incompleto y base cero, y los estados de carga, vacío, error y recuperación. El resultado anterior desaparece al editar. Los controles y valores caben en pantalla y se alcanzan con Tab y Enter. |
| REP-001. Negocios sintéticos AZ y BA con dos ventas completadas el 01/01/2025 a las 00:00 y 23:00 locales. En AZ son Bs 10 y 90 con costos Bs 5 y 81; el segundo producto está inactivo y sin categoría, con dos modificadores. BA tiene el doble de ingresos y los mismos costos. | Entrar en Inteligencia Comercial → Rentabilidad por dimensión con teclado. Filtrar estación y canal local, consultar el 01/01/2025 por producto, hora y categoría y cotejar con el turno. Actualizar el costo del catálogo a Bs 999 y repetir. Ordenar por ganancia y por margen. Consultar 02/01/2025 (devoluciones con y sin reposición), 03/01/2025 (ticket inconsistente) y un día futuro vacío. Invertir fechas, corregirlas, interrumpir la consulta, reintentar y cambiar la dimensión durante la carga. Repetir a 360 px y en BA. | AZ muestra ventas Bs 100, CMV Bs 86, ganancia Bs 14 y margen 14 % en las tres vistas antes y después del cambio de costo. BA muestra Bs 200, 86, 114 y 57 %. Se ven las horas locales, el inactivo y **Sin categoría**. El día 02 devuelve neto Bs -55, CMV Bs -5 y ganancia Bs -50; el día 03 conserva el total y avisa de la falta de desglose. Se muestran vacío, corte incompleto, rechazo y recuperación. El foco llega a los controles y a la tabla desplazable sin desbordamiento de la página. |

Recorrido móvil de REP-001 (12.05). En un negocio sintético con turno abierto, entrar como propietario en Ventas y Resumen. Confirmar el estado sin ventas, vender Bs 25 y actualizar. Revisar turno, fecha de lectura, alertas y datos textuales de los gráficos. A 320, 360 y 390 px comparar los importes con escritorio, abrir Inteligencia y consultar comparación por canal local y rentabilidad por dimensión. Cambiar al canal sin ventas durante una consulta y comprobar que solo aparece el último filtro. Interrumpir la carga de caja, comprobar el aviso y reintentar con conexión. Abrir la misma ruta como cajero y verificar que exige acceso administrativo. Usar Tab y Enter y verificar que la tabla de movimientos y la de márgenes se desplazan dentro de su región.

Recorrido de metas de REP-001, VENTA-007 y AUTH-004 (13.06). En un negocio sintético sin metas y con turno abierto, entrar al Resumen como administrador. Comprobar el estado sin meta, intentar guardar cero y corregir a Bs 100 diarios y Bs 400 mensuales. Cobrar Bs 80, consultar metas y comprobar 80 % y falta Bs 20 en el día, 20 % y falta Bs 320 en el mes parcial. Cobrar Bs 40 más, actualizar el resumen y verificar 120 % y excedente Bs 20. Anular el último cobro y volver a consultar dos veces para obtener 80 % sin duplicar la reversión. Interrumpir la consulta y recuperarla. Editar a Bs 200, perder la respuesta tras guardar y pulsar **Reintentar guardado**. Comprobar dos versiones con responsable y vigencia, y 40 % con falta de Bs 120. Seleccionar un día de un mes cerrado y comprobar solo lectura. Repetir con teclado a 360 px y con otro negocio, sin las metas del primero. Como perfil técnico, comprobar solo consulta y, como cajero, el rechazo de acceso administrativo.

Servicios de REP-001. En un negocio de prueba sin otros gastos registra en enero Alquiler fijo de Bs 1.200, Agua variable de Bs 35 y un servicio propio de Internet fijo de Bs 100. En febrero comprueba Bs 1.300 y Agua pendiente. Edita el alquiler a Bs 850 y registra Agua en Bs 40. Marca Agua como incluida en caja tras ingresar un gasto operativo de Bs 40. El paquete de febrero debe reflejar Bs 990 de gastos operativos y Bs 40 de egresos de caja. Enero conserva Bs 1.335. En marzo pausa Internet y comprueba Bs 850 con Agua pendiente. Repite a 360 px con teclado.

<a id="m11-local"></a>
### M11 local · Traducción automática en navegador

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Chrome con traducción automática habilitada y negocio de prueba. | Abrir el cobro y el panel administrativo, navegar y operar después de que Chrome evalúe la traducción. | Las directivas `notranslate` se conservan y ambas pantallas responden sin errores de reconciliación del DOM. |

<a id="m12"></a>
### M12 · Modificadores y catálogo

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Catálogo de prueba con `000123`, un artículo sin código y un EAN8 válido. Impresora de tinta y cámara de celular con una aplicación que lea Code 128 y EAN. | En **Administración → Catálogo → Etiquetas**, pedir dos copias de `000123` y una de cada otro artículo. Confirmar el código interno. Elegir A4 e imprimir en papel común al 100 %, con encabezados y pies desactivados. Medir el tamaño elegido y los márgenes blancos. Leer cada copia con la cámara. Pegar o escribir el texto en **Escanear código** y pulsar Enter para cada etiqueta. Volver a imprimir desde **Reimprimir etiquetas** y repetir. Registrar fecha, impresora, navegador, resolución, tamaño medido y equipo de lectura. | El lote exige confirmar la asignación antes de imprimir. Las barras son nítidas y la cámara devuelve el texto exacto, incluidos los ceros iniciales. Caja agrega dos unidades del primer artículo y una de cada otro antes de cobrar. La reimpresión conserva códigos y stock. |
| Caja de prueba abierta, lector USB en modo teclado con sufijo Enter. Asignar `000123` a un artículo con dos unidades disponibles, `123` a otro y `OP-1` a uno con opciones. | Anotar fecha, modelo, sufijo y navegador. Ocultar el primero con el buscador. Con Tab enfocar **Escanear código**, leer dos veces la etiqueta `000123` y luego una desconocida. Probar `123`, cancelar `OP-1` y repetirlo confirmando. Cotejar existencias antes y después de cobrar. | El primer artículo pasa de una a dos unidades y no cambia tras el error. El segundo mantiene su código propio. Solo se agrega la opción confirmada. Vuelve el foco al campo. El stock solo baja al cobrar y coincide con el detalle del único movimiento. |
| Administración en dos negocios sintéticos con v30. Lector en modo teclado con sufijo Enter y pantalla de 360 px. | En A, enfocar el campo de alta y escanear una etiqueta con `000123`. Guardar, recargar y abrir la edición. Pegar `123` en otro producto, buscar ambos y probar asignar el primero al segundo. Retirar el segundo, guardar y reabrir. En B asignar `000123` al mismo ID local. Anotar lector, navegador y fecha. | Enter deja el formulario abierto. El código reaparece íntegro tras guardar. Cada búsqueda localiza el artículo correspondiente. La colisión permite corregir sin perder los datos. Tras retirar, el campo queda vacío. B acepta el mismo texto y A mantiene el original. |
| Producto con receta de leche entera, insumo sustituto y extras. | Configurar grupo único obligatorio con opción por defecto, leche de almendras +Bs 1,50, y grupo múltiple opcional con extra de café +Bs 3, sirope +Bs 2 y variantes operativas como «Sin azúcar». Asignarlos al producto. Probar selección incompleta y cobrar con reemplazo y extra. | Aparece el modal, se exige completar obligatorios y el precio sube Bs 4,50 con las dos opciones. Se descuentan las cantidades exactas de sustituto y extra. La leche entera queda intacta. El ticket conserva costo y recargo de las opciones. |
| Ticket anterior y administrador. | Anular el ticket y cotejar movimientos con `detalle_movimientos_modificadores`. | Se reintegran sustituto y extra según el consumo original y la leche entera conserva su saldo. |
| Catálogo con varias categorías y resultados de búsqueda. | Activar varias categorías, usar el buscador y confirmar una venta. | Listado y contadores se actualizan al filtrar. El [catálogo](../../app/caja/_components/CatalogoProductos.js) mantiene el estado local y ofrece controles explícitos para limpiarlo. |

El [caso de impresión de etiquetas](../../tests/e2e/etiquetas.spec.js#L94)
se verificó con PDF de Chromium, rasterización y lectura digital. La prueba
en papel con cámara verifica la lectura óptica y la búsqueda en Caja
mediante entrada manual. Quedan pendientes ese ensayo y la prueba adicional
con lector USB en modo teclado y sufijo Enter de la tabla y [M28](#m28).
Si se incluye UPC-A, coteja que el lector entregue los doce dígitos.

<a id="m27"></a>
### M27 · Productos favoritos

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Turno abierto en un negocio de prueba y navegador de 360 px. Catálogo con dos categorías, un producto con stock unitario y otro con opción obligatoria. | En el primer acceso, comprobar la carga antes de habilitar Favoritos. Con Tab, Shift+Tab, Espacio y Enter, activar el filtro vacío, salir, marcar ambos productos y volver a filtrar. Buscar un término que los excluya y repetir con una categoría distinta. Quitar un favorito desde el listado filtrado. | La carga se anuncia y el catálogo sigue disponible. Se distinguen la lista vacía y la falta de coincidencias. Apagar Favoritos conserva búsqueda y categorías. Marcar y quitar mantienen el carrito. Al quitar desde el filtro, el foco vuelve a Favoritos. Los controles caben en pantalla. |
| Favoritos guardados y turno abierto. | Cambiar el precio del producto con opción y recargar. Seleccionarlo desde Favoritos, intentar confirmar sin la opción obligatoria y luego elegirla. Intentar agregar el producto de stock unitario dos veces. Dar de baja un favorito y recargar. | Se ve el precio actualizado. El selector exige la opción y la cantidad disponible limita el agregado. El ID dado de baja se retira del almacenamiento tras recibir el catálogo confirmado. |
| Dos operadores de A y un negocio B con el mismo ID local de operador y producto que A. | Marcar en A con el primer operador, entrar como el segundo desde el mismo perfil y después entrar en B. Volver al operador original de A. | El segundo operador y B tienen listas propias. Al volver a la primera sesión reaparece su selección. |
| Perfil de prueba con favoritos y almacenamiento local controlable mediante un doble, como en el E2E. | Rechazar primero la lectura y luego una escritura de favoritos. Desactivar el filtro y cobrar otro producto durante el fallo. Restablecer el almacenamiento, pulsar **Reintentar favoritos** y recargar. | El rechazo muestra el aviso correspondiente. La venta se confirma y, tras el reintento, la lista guardada se recupera al recargar. |

<a id="m28"></a>
### M28 · Atajos de teclado del POS

El [caso de atajos](../../tests/e2e/atajos.spec.js#L5) verifica la edición,
el cobro y la navegación. Los [casos de barras](../../tests/e2e/barras.spec.js#L41)
verifican el foco y la captura en Chromium. Completa el caso del lector físico
con el USB de [M12](#m12).

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Turno de prueba, ancho de 360 px y carga demorada. | Pulsar Ctrl+Mayús+3 durante la carga y con el carrito vacío. Llegar a «Atajos de venta» con Tab y desactivarlos con Espacio. Probar Ctrl+Mayús+1 y reactivar la opción. | Durante la carga aparece el indicador. El carrito vacío impide abrir el cobro. La ayuda cabe en pantalla y al desactivar la opción los controles ordinarios siguen disponibles. |
| Un producto de prueba y atajos activos. | Buscar con Ctrl+Mayús+1, escribir, elegir con Enter y enfocar el carrito con Ctrl+Mayús+2 fuera de los campos. Introducir cantidad 0, probar Ctrl+Mayús+3 con el campo enfocado, luego validar con Enter. Corregir a 1 y reintentar. Probar las combinaciones desde el PIN y mientras un IME compone texto. | Los campos conservan el foco y su entrada. La cantidad inválida muestra el aviso y bloquea la apertura. La corrección permite abrir el cobro. |
| Carrito válido y foco fuera de campos de edición. | Mantener pulsado Ctrl+Mayús+3. Recorrer el cobro con Tab y Shift+Tab. Mantener Escape y comprobar el foco y la cantidad. Abrir otra capa con sus controles y probar Ctrl+Mayús+3. Ir al historial, volver, abrir con el atajo y confirmar una vez desde el botón. | Solo aparece un cobro, Escape devuelve el foco al origen y la cantidad queda intacta. Las otras capas mantienen sus controles. En el historial no se abre el cobro con el atajo. Al volver, el botón se acciona una sola vez y se emite un ticket. |
| Un producto con opciones. | Abrir el selector desde la tarjeta con Enter, probar Ctrl+Mayús+3 y pulsar Escape. | El selector conserva prioridad hasta cancelar. Escape devuelve el foco a la tarjeta y el carrito mantiene sus cantidades. |
| Caja abierta con códigos asignados. | Enfocar «Escanear código» con Tab, probar las combinaciones y enviar una etiqueta con ceros iniciales y sufijo Enter. Repetir con «Atajos de venta» apagados. Probar la escritura en el buscador, la cantidad y el PIN. | Solo el campo de lectura interpreta el código. Cada lectura válida agrega una unidad. El cobro permanece cerrado y los otros campos conservan el foco y el texto. |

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
| AUTH-004. Negocio sintético en v15, dos estaciones y dos perfiles de navegador separados. | En el cobro del administrador, abrir **Gestionar mi PIN de aprobación**, ingresar su contraseña actual y guardar un PIN de prueba. Cancelar el cobro. En el otro perfil y la segunda estación, abrir un turno de cajero con Bs 100. | La gestión limpia las credenciales y confirma el alta. El cajero conserva su sesión y carece del control de gestión. Mantener las credenciales fuera de capturas y registros. |
| VENTA-004. Producto de Bs 10 en pantalla de 360 px. | Descontar Bs 2. Probar sin red, volver a conectar, escribir el motivo y avanzar con Tab. Probar un PIN incorrecto y luego el correcto con Enter. Cambiar a Bs 2,01 y volver a Bs 2. Aprobar, pulsar Escape y reabrir. | El cobro queda bloqueado sin aprobación. La solicitud requiere conexión y motivo. El error permite reintentar con el PIN vacío. Aprobar nunca cobra. Editar y cancelar invalidan la aprobación. Los controles caben sin desplazamiento horizontal. |
| AUTH-004 y VENTA-004. Mismo cajero y carrito. | Aprobar y dejar vencer dos minutos. Volver a aprobar y revocar el PIN desde el perfil administrativo antes de cobrar. Tras el rechazo, configurar un PIN nuevo y aprobar. En el escenario AB de Chromium se pierde la respuesta después del registro. Pulsar **Recuperar resultado** y cerrar declarando Bs 108. | Vencimiento y revocación impiden el cobro. La recuperación deja un movimiento, un pago de Bs 8 y un consumo. El evento conserva cajero, aprobador y motivo. El arqueo del cajero queda sin diferencia. |
| Ticket de tres precios distintos, subtotal Bs 40. | Aplicar Bs 5 de descuento y cotejar los netos en el detalle del Excel. | Los descuentos reparten Bs 5 y los ingresos suman Bs 35. |

<a id="m16"></a>
### M16 · Kardex e integridad

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Insumos en ml o g y operaciones de compra, merma, venta, reverso o anulación. | Desplegar el Kardex y ejecutar **Auditar Integridad del Kardex Ahora**. Cotejar costos y saldos tras cada operación. | Los costos métricos preservan hasta seis decimales. El número de insumos auditados coincide con el inventario y hay cero descuadres. |
| INV-006. Una compra con factura de fecha distinta al registro, una corrección y más de 150 movimientos posteriores del insumo. | Seleccionar el insumo, navegar con **Más antiguos** y **Más recientes**, elegir **Compras originales** y acotar ambos días al de registro. Consultar los reemplazos sin fechas. Pulsar **Limpiar filtros**. | La compra se encuentra directamente por tipo, con la fecha de factura diferenciada. El reemplazo aparece en su propia fecha. Limpiar vuelve a la primera página general. Auditar con cualquier filtro conserva el mismo resultado. |

<a id="m17"></a>
### M17 · Presentaciones y vencimiento

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Presentación de café de 170 g, con CPP y saldo conocidos. | Comprar una, registrar una merma de envase cerrado y contar dos envases y 35 g sueltos. Declarar vencimientos sucesivos con saldo positivo y con saldo cero. | Compra y merma mueven 170 g cada una. El Kardex guarda nombre y factor, la merma y el conteo conservan el CPP y el conteo guarda 375 g, desglose y delta. Con saldo se conserva la fecha más próxima. Con saldo cero se adopta la nueva. El radar informa fechas y carece de selector de lotes. |

<a id="m35"></a>
### M35 · Órdenes de compra

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| INV-011. Negocio sintético v21 con insumo en gramos sin stock, presentación Caja de 12 g y administrador autorizado. | En Insumos abrir Órdenes de compra a proveedores con el teclado. Comprobar la carga, la lista vacía y el reintento tras un fallo de consulta. Crear una orden de 10 cajas a Bs 24 por caja y emitir internamente. | El borrador y la emisión conservan stock, CPP, caja y compras en cero. La orden muestra 10 cajas pendientes y 120 g nominales. |
| Orden emitida de 10 cajas. | Recibir 4 por Bs 96, intentar recibir 7, después recibir 6 por Bs 216. Simular pérdida de respuesta después de confirmar la segunda entrega, recargar la misma pestaña y reintentar. | El exceso se rechaza con 6 pendientes. La orden final muestra 10 recibidas, cero pendientes, dos compras de 48 y 72 g, stock 120 g y CPP Bs 2,60. Se destaca Bs 216 frente a Bs 144 acordados. El reintento recupera la misma compra. |
| Otra orden emitida de 10 cajas. | Recibir 4 con contenido real total de 45,5 g por Bs 91; cancelar el saldo con motivo. Revisar a 390 px y recorrer los controles con Tab y Enter. | Se destaca el cambio de contenido. Quedan 4 recibidas, 6 canceladas y cero pendientes, con la compra preservada. Los controles son accesibles y el panel permite leer los saldos y operar a ancho estrecho. |

<a id="m36"></a>
### M36 · Historial de precios por proveedor

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| INV-012. Negocio sintético v21, administrador, insumo en kilos y orden emitida por 3 kg con NIT y precio acordado de Bs 8 por kg. | En **Insumos**, consulta el historial con Tab y Enter. En un navegador de prueba, deja la consulta en vuelo, interrumpe su respuesta y reintenta al recuperar la conexión. | Se distinguen carga, error y reintento. Tras recuperar la lectura se muestra una serie vacía mientras la orden no tenga recepciones. |
| Misma orden. | Recibe 2 kg por Bs 20 y 1 kg por Bs 12, esta última con factura sintética. Consulta por proveedor y por fecha. Abre **Comprobante de compra** con Enter y luego **Ver orden**. | Bs 10/kg y Bs 12/kg. La segunda compra muestra +2 Bs/kg y +20 %. La primera indica que carece de antecedente comparable. La factura conserva su fecha y el detalle de orden muestra Bs 8/kg acordados. |
| Dos compras registradas y pantalla de 390 px. | Intenta corregir la primera desde Kardex. Luego corrige la segunda a Bs 14, vuelve a consultar el historial y abre el mismo comprobante. Con otro insumo, registra una compra a costo cero y una positiva del mismo proveedor. | La primera corrección se rechaza. Persisten dos observaciones para el insumo original y la segunda llega a versión 2, Bs 14/kg y +40 %. La factura de origen se conserva. Con antecedente cero aparece la diferencia absoluta, con el motivo de la ausencia de porcentaje. El panel se puede leer y recorrer con el teclado. |

<a id="m37"></a>
### M37 · Fotografías de compras y comprobantes

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| INV-013. Dos negocios sintéticos con v22 y compras del mismo ID local. Administrador en cada negocio, imagen JPEG o PNG sintética y pantalla de 390 px. | Registra 2 unidades por Bs 20 con factura sintética sin fecha. Despliega Kardex y abre **Fotos de la compra** con Enter en la fila del ID que indica la confirmación. Revisa carga y estado vacío. Repite con una consulta interrumpida y pulsa **Reintentar consulta**. | Se anuncia la carga, se muestra el error al interrumpirla y el reintento recupera la lista vacía. El diálogo cabe en la pantalla. Tab recorre los controles y Escape vuelve al botón de origen. |
| Compra ya guardada. | Pulsa **Tomar foto** en un móvil de prueba o **Seleccionar foto** en escritorio. Revisa la vista previa y confirma **Guardar foto**. Interrumpe la respuesta de la carga y reenvía la misma foto con **Reintentar foto**. | La vista previa aparece antes de la confirmación. El reintento deja un vínculo y una compra. Al volver a abrir desde Kardex, aparece el JPEG. El número de factura y el pendiente por falta de fecha se conservan. |
| Foto visible en el primer negocio. | Intenta subir un falso PNG y una imagen de más de 5 MiB. Abre el enlace de la foto desde la sesión del segundo negocio, en su propio host y con el mismo ID de compra. Corrige luego la primera compra desde el Kardex del negocio original. | Se rechazan el falso formato, el exceso y la lectura ajena. La foto previa sigue visible. La compra corregida conserva acceso a la imagen de la compra original. |

<a id="m38"></a>
### M38 · Inventario físico desde el celular

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| INV-014. Negocio sintético con v23, administrador o propietario y pantalla de 360 px. Un insumo con 20 unidades, otro con saldo positivo, uno con 10 g y bolsas de 4,625 g, y otro para omitir. | En **Insumos**, abrir **Inventario físico desde el celular** con Enter. Comprobar carga, ausencia de sesión, fallo de consulta y reintento. Iniciar, buscar, capturar 18 y volver a abrir la vista tras recargar. Guardar cero explícito en el segundo y dos bolsas más 0,125 g en el tercero. Dejar el último sin contar. | Se conserva el avance guardado. La revisión muestra −2 unidades, cero explícito, 9,375 g con diferencia −0,625 g y un insumo sin contar. El saldo previo sigue vigente. Tab y Enter permiten operar y la vista cabe sin desplazamiento lateral. |
| Conteo revisado y venta de prueba disponible en otro terminal. | Vender una unidad del primer insumo y, desde la revisión anterior, intentar confirmar con motivo. Actualizar la revisión y acordar con el responsable si se recuenta o se omite el insumo. Si se recuenta, guardar una nueva cantidad y volver a revisar. | La confirmación anterior se rechaza, el saldo queda en 19 y el Kardex contiene la venta. El recuento muestra 19 al corte de la línea, borra la captura anterior y bloquea la confirmación hasta completar u omitir la línea. |
| Revisión lista para confirmar. | Pulsar dos veces **Confirmar y aplicar ajustes** e interrumpir la respuesta después de guardar en el servidor. Recuperar la conexión y elegir **Reintentar la misma operación**. Abrir Kardex y localizar los ID indicados. | Hay un ajuste por diferencia aplicada. Cada ajuste conserva fecha, responsable, motivo y desglose de la captura. El insumo omitido conserva su saldo. El reintento recupera los mismos ID. |

<a id="m39"></a>
### M39 · Producción de insumos intermedios

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| INV-015. Negocio sintético v24, administrador, 2.000 g de azúcar por Bs 36, 750 ml de agua por Bs 3 y 200 ml de jarabe por Bs 4. Pantalla de 360 px. | En **Insumos**, abrir **Preparar elaboración** con Enter. Elegir jarabe, interrumpir la consulta y reintentar. Con Tab definir una tanda de 1.000 ml con 500 g de azúcar y 751 ml de agua. Guardar y revisar con 800 ml reales. | Se ven carga, error, reintento y fórmula vacía. Falta 1 ml de agua y la confirmación está deshabilitada. El diálogo cabe sin desplazamiento lateral. Saldos y Kardex se conservan. |
| Fórmula anterior. | Editar el agua a 750 ml, guardar y revisar primero con cero y luego con 800 ml. Confirmar e interrumpir la respuesta después de guardar, como en el escenario AT. Pulsar **Reintentar confirmación**. | Se rechaza cero. Con 800 ml se registran Bs 12, Bs 0,015/ml y merma de 200 ml. Quedan 1.000 ml con CPP de Bs 0,016/ml. El reintento devuelve la misma entrada y dos salidas. |
| Bebida con receta de 50 ml de jarabe y turno abierto. | Desplegar Kardex, consultar **Ver lote** desde una salida y auditar. Vender una bebida. Comprobar los saldos y volver a consultar el lote tras editar la fórmula. | El Kardex concilia +800 ml, −500 g y −750 ml. La venta consume solo 50 ml por Bs 0,80. Quedan 950 ml, 1.500 g y 0 ml respectivamente. El lote conserva versión, cantidades, costos, fecha, responsable y movimientos originales. |
| INV-015. Dos pestañas del mismo negocio de prueba, 200 ml de jarabe y 750 ml de agua. Fórmula de prueba con 750 ml de agua y salida de 700 ml. | Revisar en las dos pestañas. Confirmar en una, perder la respuesta, recargar esa pestaña y abrir **Preparar elaboración**. Intentar confirmar desde la segunda pestaña. | Se recupera la clave original. La segunda revisión informa que faltan 750 ml de agua y bloquea otra confirmación. Hay un lote con dos movimientos y el saldo de jarabe es 900 ml. |

<a id="m40"></a>
### M40 · Simulador de rentabilidad

Para verificar servicios, usa una receta de Bs 3,50 a la venta en Bs 10. Registra Bs 1.800 fijos y deja Luz pendiente con Bs 180, 200 y 220 en los tres meses anteriores. Con 1.000 unidades previstas y margen objetivo de 45 %, compara el margen bruto de 65 % con el margen de 45 % tras servicios. Deben aparecer Bs 2 por unidad, costo total Bs 5,50, precio sugerido Bs 10 y equilibrio en 308 unidades. Con 1.000 unidades vendidas en el mes al mismo precio y costo, verifica las mismas cifras en ambos Excel. Los Bs 200 estimados de Luz quedan fuera del resultado operativo hasta registrar la factura.

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| INV-016. Negocio sintético, administrador, receta de 125 g de harina a Bs 0,048 por gramo y PVP Bs 10. Sustituto de la misma unidad a Bs 0,06 por gramo. Pantalla de 360 px. | Entrar en **Catálogo → Simulador de rentabilidad** con Tab y Enter. Seleccionar receta, variar CPP a Bs 0,06, luego rendimiento a 2,5 y cantidad a 100,125 g. Revisar ambas columnas. | Base Bs 6 de costo, Bs 4 de ganancia, 40 % de margen y 66,67 % de recargo. Alternativa Bs 7,50, Bs 2,50, 25 % y 33,33 % con rendimiento 1. Con rendimiento 2,5 y 125 g cuesta Bs 3. Con 100,125 g, CPP Bs 0,06 y rendimiento 1, cuesta Bs 6,0075. La base permanece igual. |
| Misma receta, un insumo sin CPP registrado y otro con CPP cero. | Poner rendimiento cero, corregirlo a uno, sustituir por el insumo sin costo y completarlo o elegir el sustituto. Poner PVP cero. Seleccionar el insumo de CPP cero. | Se informa el error y la corrección recupera los resultados. El precio cero muestra margen indefinido. El costo ausente impide valorar. El CPP cero muestra advertencia y el recargo queda indefinido si el CMV es cero. |
| Catálogo sin recetas, luego una receta registrada en otro acceso de prueba. | Abrir el simulador vacío. Interrumpir la actualización del catálogo, observar carga y error, recuperar conexión y reintentar la actualización. | Se distinguen carga, ausencia de recetas y fallo de consulta. Tras recuperar la conexión puede seleccionarse la receta creada. |
| Receta original y escenario modificado. | Restablecer con Enter. Modificar nuevamente, salir, reabrir, cambiar a Artículos y volver al simulador. Recargar. Comparar receta, compras, insumos y precio real. Vender una unidad sin descuento ni modificadores en el negocio de prueba. | El foco vuelve al selector al salir, el escenario se descarta y la pantalla de 360 px permite operar sin desbordar el simulador. Los registros reales son idénticos antes de vender. El detalle de la venta congela Bs 6 de costo y Bs 10 de precio. |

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
| Mototaxi activo y sesión abierta antes del corte de red. | Completa el envío y corta la red antes de cobrar. Reconecta, verifica los datos y confirma una vez. | No hay venta durante el corte. El envío confirmado conserva sus datos y un solo pago. |

<a id="m21"></a>
### M21 · Jerarquía de roles

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| AUTH-004. Propietario, administrador y perfil técnico del negocio de prueba. | Revisar navegación del propietario y abrir configuración contable, fiscal y de delivery. Revisar el selector de roles, el directorio y los formularios de baja y cambio de clave. | La barra muestra «Propietario(a)» y el propietario dispone de esas opciones. El perfil técnico queda fuera del directorio y de las opciones de alta. La jerarquía protege su cuenta contra la baja y el cambio de clave por roles comerciales. |

<a id="m24"></a>
### M24 · Cortes de conexión en la nube

Usa un perfil y un negocio de prueba. Contrasta con los [casos de Chromium](../../tests/e2e/conexion.spec.js).

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| RED-001. Turno abierto, café de Bs 25 en el cobro. | Corta la red. Prueba Escape, atajos, cobro y arqueo. Reconecta y observa antes de pulsar Confirmar. | La pantalla se bloquea. No se registra, imprime ni reenvía una venta. Al confirmar con conexión aparece un solo pago de Bs 25. |
| RED-002. Perfil de prueba con un pendiente anterior. | Conserva la referencia y abre la nueva versión. Reconecta y revisa los movimientos del turno. | El pendiente permanece en el perfil. No hay envío, captura ni reintento desde la nueva versión. |
| RED-003. Interrumpe la respuesta de una venta ya registrada en el servidor de prueba. | Recupera la conexión, comprueba la venta y usa **Reintentar con la misma clave** sin pedir otro pago. | Se recupera el movimiento original. Un pago y un solo descuento de inventario. |
| RED-004. Abre el mismo catálogo en dos terminales de prueba. | Agota la última unidad en una y trata de cobrarla en la otra. Cambia el precio y prueba otro carrito anterior. | El servidor impide el déficit y rechaza importes que no coinciden con el catálogo. |

<a id="m30"></a>
### M30 · Mesas por zona

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| MESA-001. Negocio de prueba v17 sin mesas, administrador con turno abierto, pantalla de 360 px. | Abrir **Mesas** con Enter. Interrumpir la consulta, restablecer la conexión y reintentar. Añadir el número 4 en Patio y Sala. Cambiar de zona y volver con Escape. | Se distinguen carga, fallo y lista vacía. Cada zona muestra su propia mesa libre. El foco regresa al botón y el diálogo cabe a lo ancho. |
| Dos cajeros del negocio en turnos distintos, fondo de Bs 100 cada uno. Café de Bs 25 con opción Grande de Bs 1,50 y diez unidades. | Preparar Patio 4 para dos personas en ambas terminales y guardar a la vez. Recargar, retomar y cambiar la cantidad a dos. Cancelar el cobro y probar el cierre. | Una cuenta. El otro cajero ve ocupación sin importe. Se recupera Grande y al editar se muestran Bs 53. La mesa sigue ocupada, sin venta, pago ni consumo. Se rechaza el cierre del titular. |
| Misma cuenta y producto distinto en el carrito de mostrador. | Confirmar con Bs 60. En un ensayo de respuesta perdida tras el envío, usar **Recuperar resultado** en el diálogo original. Actualizar la otra terminal. Comprobar historial, pagos y existencias. Retirar el producto de mostrador y cerrar el turno. | Mesa libre, carrito intacto hasta retirarlo, un ingreso y un pago de Bs 53, cambio de Bs 7, ocho unidades y efectivo esperado de Bs 153. |

<a id="m31"></a>
### M31 · Traslado de mesas

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| MESA-002. Negocio de prueba v17, turno abierto, Patio 4 con dos cafés de Bs 25 y opción Grande de Bs 1,50 por unidad, un jugo de Bs 20 y Patio 7 libre. | Abrir **Mesas**, seleccionar Patio 4 y pulsar **Trasladar mesa**. Elegir Patio 7, revisar las dos líneas y el saldo, introducir el motivo y confirmar. | Patio 4 libre. Patio 7 ocupada con la misma cuenta, turno, dos líneas, opción y saldo de Bs 73. Un evento con el motivo. Ventas, pagos y existencias conservan sus valores. |
| Mismo origen, destino libre cuando se abre el formulario y segunda sesión del negocio. | Antes de confirmar, ocupar Patio 7 desde la segunda sesión. Confirmar desde la primera y revisar ambas mesas. Liberar Patio 7 mediante otro traslado y volver a intentarlo. | El rechazo actualiza el plano y Patio 4 conserva la cuenta íntegra. Al volver a confirmarlo con Patio 7 libre, queda un solo traslado de la cuenta original. |
| Pantalla de 360 px. Origen guardado, sin otra mesa libre. | Entrar con teclado, interrumpir la consulta y volver a intentarla. Habilitar un destino libre, actualizar y navegar por destino, motivo y confirmación con Tab. Cancelar con Escape. En otro intento, simular la pérdida de la respuesta después del registro y pulsar **Recuperar traslado**. | Carga, error y falta de destinos distinguibles. Controles visibles y accesibles por teclado. Escape devuelve el foco al detalle al cancelar antes del envío. La recuperación muestra la ubicación actual y conserva un evento por traslado. |

<a id="m32"></a>
### M32 · División de cuentas

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| MESA-003. Negocio sintético v18 con facturación y proveedor fiscal deshabilitados. Fondo de Bs 100, diez cafés de Bs 25, Patio 4 y 7 libres. Cajero y administración con sesiones y turnos propios. | Guardar cuatro cafés en Patio 4. Preparar desde administración un traslado a Patio 7 sin confirmar. En caja, pulsar **Dividir cuenta**, elegir tres personas y **Previsualizar reparto**. Cobrar la primera con Bs 40. Cancelar el cobro de la segunda. Confirmar el traslado preparado y probar el cierre del cajero. | Partes de Bs 33,33, 33,33 y 33,34. Cambio de Bs 6,67. Una venta, neto pendiente de Bs 66,67 y 2,6667 unidades libres. Traslado y cierre rechazados. Patio 7 libre. Al retomar Patio 4 se ven los pagos y solo se ofrecen las partes libres. |
| Misma cuenta en ambas terminales. | Preparar la segunda parte en ambas. En caja cobrar mixto con Bs 13,33 en efectivo, Bs 15 recibidos y Bs 20 en QR. Simular la pérdida de la respuesta tras registrar la venta. Confirmar desde administración. En caja pulsar **Recuperar resultado**. Cobrar la última por QR y cerrar el turno. | Conflicto en administración. Recuperación de la misma venta, cambio de Bs 1,67. Tres recibos por Bs 100, cuatro pagos, seis cafés disponibles y mesa libre. Arqueo con Bs 146,66 en efectivo y Bs 53,34 en QR. |
| Cuenta nueva de un café. Pantalla de 360 px. | Abrir la división con Enter, interrumpir la consulta y reintentar. Elegir reparto por cantidad. Aplicar Bs 0,03 con motivo. Asignar 0,25 y 1. Tras el rechazo corregir a 0,25 y 0,75. Revisar con Tab, cancelar con Escape y completar ambos cobros. | Se distinguen carga, error y ausencia de pagos. Sin desbordamiento horizontal. El exceso no genera venta. Escape devuelve el foco al título. Importes de Bs 6,24 y Bs 18,73, con descuentos de Bs 0,01 y Bs 0,02 y consumo de una unidad. |

<a id="m33"></a>
### M33 · Cobro exclusivo de la venta y privacidad del empleado

Usa un negocio sintético, fondo de Bs 100 y dos sesiones de prueba, cajero y propietario.

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| VENTA-010. Turno abierto, pantalla de 360 px. | Cobra Bs 40 con un billete de Bs 50. Revisa el original y la copia. | Se devuelven Bs 10. El POS no ofrece campos de propina y el ticket solo contiene los importes comerciales. |
| Mismo turno. | Cobra Bs 30 en mixto con Bs 15 en efectivo y Bs 15 en QR. Declara Bs 155 en efectivo y Bs 15 en QR. | Ambas diferencias quedan en cero. La vista de Arqueos no muestra propinas, beneficiarios ni controles de reparto. |
| Historial de prueba con un recibo anterior que incluyó efectivo personal. | Consulta movimientos, recibo, Excel y CSV. Consulta también un cierre guardado antes del cambio. | Se conserva el total de los productos, se omiten el billete y vuelto que revelarían el importe personal y permanece intacto el arqueo cerrado. |

<a id="m34"></a>
### M34 · Pedidos para recoger en el local

| Preparación | Pasos | Resultado esperado |
| --- | --- | --- |
| RETIRO-001. Negocio de prueba v20, turno abierto, dos cafés de Bs 25 con opción Grande de Bs 1,50 y diez unidades de insumo. Pantalla de 360 px. | Abrir **Pedidos para recoger** con Enter, interrumpir la consulta y reintentar. Reservar los dos cafés el 29/02/2096 de 23:20 a 23:50. Reprogramar al 01/03/2096 de 00:05 a 00:30. Buscar por referencia desde la agenda anterior. | Carga, error y vacío diferenciados. Estimado Bs 53. La agenda cambia de día según hora boliviana. Stock y caja conservan sus saldos. La lista omite datos personales. |
| Pedido listo, otra sesión puede modificar el catálogo. | Cambiar el café a Bs 26 antes de confirmar el cobro. Actualizar tras el rechazo. Agotar el insumo y volver a actualizar. Reponer las unidades y revisar ambas cotizaciones. Aceptar el cambio y cobrar Bs 35 en efectivo, Bs 20 en QR y recibir Bs 40. | Se rechaza la cotización anterior. El pedido sigue listo. El faltante bloquea el cobro. El nuevo total Bs 55 requiere aceptación. Vuelto Bs 5. |
| Mismo pedido, pérdida de respuesta tras confirmar la operación. | Recargar la misma pestaña, pulsar **Recuperar operación de retiro** y **Recuperar resultado**. Consultar los registros. Reservar otro pedido y cancelarlo con motivo. Volver con Escape. | Una venta por Bs 55, dos pagos, dos unidades de consumo y un movimiento de Kardex. Estado retirado y pago pagado. La cancelación registra actor y motivo sin venta. El foco vuelve al botón y el diálogo cabe a lo ancho. |

<a id="m26"></a>
### M26 · Ventas en espera

Usa un negocio de prueba, un turno con Bs 100 de fondo y un perfil de navegador dedicado. Conserva los datos del sitio entre pasos. Los importes y saldos de la tabla son resultados esperados.

| Caso | Acciones | Resultado esperado |
| --- | --- | --- |
| ESP-001 · A, B y C | En A agrega tres cafés con canela (Bs 25 más Bs 1 por unidad) y uno sin canela, con descuento de Bs 2. Cierra el modal de cobro y guarda A. Cobra B, un jugo de Bs 20, en efectivo. Recarga. Agrega C, un sándwich de Bs 30. Al recuperar A usa **Guardar actual y continuar** para C. Cambia el café a Bs 27 y simula que solo hay dos cafés disponibles antes de aceptar A. Restablece la disponibilidad a diez, verifica de nuevo y acepta. Completa el motivo del descuento y cobra A en efectivo. Cancela una vez el descarte de C, después confírmalo. Declara Bs 229 al cerrar. | A pasa de Bs 101 estimados a Bs 109 vigentes y queda bloqueado mientras falta stock. El motivo se introduce de nuevo. Los dos pagos son Bs 20 y Bs 109. Solo se consumen un jugo y cuatro cafés. Los saldos desde 1, 10 y 10 unidades son 0 jugos, 6 cafés y 10 sándwiches. C queda sin movimiento, pago ni consumo. El cierre queda sin diferencia. |
| ESP-002 · Ámbito y corrupción | Guarda un borrador y abre dos pestañas en el mismo perfil. Recupera desde una y comprueba el estado en la otra. Cambia al segundo cajero y abre un turno de prueba. Repite en otro negocio. En un perfil de pruebas dedicado, incluye una fila de espera del turno con cantidad cero junto a una válida. Intenta cerrar tras resolver la válida. | Solo el titular en su apertura puede recuperar el borrador y una sola pestaña lo controla. La fila corrupta queda oculta y preservada. El cierre se detiene con un aviso sobre el almacenamiento. Después de un cierre válido y una reapertura autorizada, los borradores de la apertura anterior quedan fuera de la lista. |
| ESP-003 · Fallos y cobro incierto | Simula falta de cuota al guardar A. En ventas distintas, pierde la respuesta antes y después del registro. En otro borrador corta la red antes de confirmar. | El fallo al pausar conserva carrito y descuento. El corte bloquea el cobro. La revisión conserva la clave original y bloquea el cierre mientras falta evidencia. El movimiento confirmado solo tiene un pago y un consumo. |

**Registro de la fase 05.** Se revisó el recorrido y se añadió cobertura al
[archivo de regresión](../../tests/e2e/ventas-en-espera.spec.js). Pendientes la corrida
en Chromium y los ensayos manuales de la tabla. El resultado unitario histórico
de la fase 02 se consigna en la [matriz de cobertura](MATRIZ_COBERTURA.md#ventas-en-espera).

<a id="m25"></a>
### M25 · Recibos térmicos en navegador y en papel

El [recorrido de tickets](../../tests/e2e/tickets-termicos.spec.js#L33)
comprueba el original y las copias en Chromium. La aceptación en rollos de
58 y 80 mm por impresora, navegador y controlador sigue pendiente en TICKET-004.
Las etiquetas en tinta se ensayan desde el catálogo según [M12](#m12).

Usa un negocio y un turno de prueba, sin servicios fiscales externos. Prepara ventas sintéticas distintas y pon en otra fila del historial una referencia fácil de reconocer. Para comprobar privacidad, usa marcadores diferentes para comprador, documento, teléfono, dirección, costo y motivo del descuento en los datos de prueba que los admitan. Registra el movimiento confirmado de cada venta.

| Caso | Preparación | Qué debe aparecer en 58 y 80 mm |
| --- | --- | --- |
| A · Efectivo exacto | Una línea de Bs 25,00, cobrada en línea con Bs 25,00 recibidos. Abre **Imprimir** en **Último Ticket** antes del primer intento. | Una sola línea, efectivo y recibido Bs 25,00, cambio Bs 0,00. El primer intento va sin la marca **COPIA**. Desde el historial lleva esa marca. |
| B · Mixto con descuento y conceptos largos | 36 productos distintos, una unidad por línea y subtotal de Bs 10,00 por línea con el adicional incluido. Usa «Ají de maní con piñón y limón» en 34 líneas, «Ají y piñón» seguido de 12 repeticiones de «Ñandú» con adicional Bs 0,04 en la penúltima y «Última opción con limón» en la última. En la penúltima usa precio base Bs 9,96. Registra bruto Bs 360,00, descuento Bs 2,50 con motivo sintético, efectivo aplicado Bs 157,50, QR Bs 200,00 y recibido Bs 160,00. Selecciona **Reimprimir**. | **COPIA**, 36 líneas en orden, modificadores legibles, descuento −Bs 2,50 una vez, total Bs 357,50 y cambio Bs 2,50. Busca el último modificador y comprueba que los importes, acentos y la ñ se conservan al paginar. |
| C · QR | Una línea de Bs 20,00, con un modificador de Bs 0,00 que contenga tildes y ñ, cobrada íntegramente por QR. Abre **Reimprimir**. Para el histórico sin número de recibo ni ID de producto, usa el caso de presentación [unitario](../../tests/unit/ticket-termico.test.js#L81) para obtener datos equivalentes de prueba. | **COPIA** y QR Bs 20,00, sin efectivo, recibido ni cambio. QR es una etiqueta de pago. En el histórico se ven el movimiento y el respaldo «Línea #…». La fecha de origen se muestra en hora de La Paz, incluso si la sincronización es posterior. |

1. En **Papel**, selecciona 58 mm y pulsa **Imprimir ahora**. Elige **Guardar como PDF** en el diálogo. Selecciona el ancho de hoja que corresponda y 100 % de escala, con encabezados y pies desactivados. Registra tamaño y márgenes del diálogo. Para comparar con el ensayo aislado, usa alto de 200 mm y márgenes de página cero si la vista del navegador lo permite. Reabre desde el historial para repetir en 80 mm. Para volver a observar un primer original en el otro perfil, usa una venta sintética nueva del caso A.
2. Recorre todas las páginas del PDF. Coteja movimiento, fecha, cantidades, subtotales, pagos y total. Verifica que haya contenido en cada página y que la última incluya el final del ticket. Busca los marcadores privados y la referencia de la otra venta. Deben quedar fuera junto con el selector de papel, botones, avisos, navegación y filas del historial. Revisa que cifras y palabras largas quepan en el ancho y que ningún salto pierda líneas ni separe un modificador de su concepto cuando el conjunto cabe en una hoja.
3. En otra venta A, cancela el primer diálogo. Usa **Preparar copia** y verifica la marca y el mismo movimiento. Si la vista sigue esperando el diálogo, usa **Cerrar vista previa** y recupera **Reimprimir** en el historial. Repite tras elegir otra venta y confirma que solo se prepara la fila seleccionada. Coteja que imprimir, cancelar y reimprimir conservan la cantidad de movimientos, pagos y consumos de cada venta.
4. Con el cobro abierto, corta la red antes de confirmar. Comprueba que no se imprime ni se genera un movimiento. Reconecta y confirma la venta. El original y la copia corresponden al único movimiento confirmado.
5. Prueba la copia con cajero titular y venta propia, y con administrador o propietario del mismo negocio. Comprueba el rechazo con otro cajero, otro negocio o el perfil técnico. Repite con aporte, egreso, venta anulada y turno cerrado. Para comprobar la segunda lectura, deja una vista abierta, anula la venta de prueba desde otra sesión autorizada y pulsa **Imprimir ahora** en la primera. El diálogo no debe abrirse. Los [casos de integración](../../tests/integration/postgres-tickets.test.js#L157) y [el recorrido E2E](../../tests/e2e/tickets-termicos.spec.js#L156) detallan los límites de acceso y la revalidación.

#### Ficha de piloto por equipo

Completa una fila por combinación de estación, impresora, navegador y perfil. Cuando el operador solicite la prueba y facilite acceso, elige la impresora en el diálogo, selecciona el tamaño del rollo y envía una sola copia sintética por intento. Empieza con la copia B para ver importes, modificadores y saltos. Anota las opciones usadas, mide ancho de rollo, ancho útil y márgenes reales a izquierda y derecha, y comprueba legibilidad, números completos, continuidad del papel, espacio de arrastre y corte final. Comprueba A y C con una copia de cada caso cuando el operador autorice esos intentos. Registra fecha, casos y referencia a la copia de prueba, y marca **Validado**, **Con incidencia** o **Pendiente**. Si falta equipo o acceso, deja **Pendiente** y continúa las ventas. Una copia se puede recuperar mientras la venta y el turno sigan vigentes.

| Equipo, estación y conexión | SO, navegador y versión | Controlador y versión | Perfil, rollo medido y ancho útil | Márgenes y escala | Legibilidad, saltos y corte | Fecha, evidencia y resultado |
| --- | --- | --- | --- | --- | --- | --- |
| Por identificar | Por registrar | Por registrar | 58 mm nominal. Ancho útil por medir | Por medir en papel | Por comprobar | Pendiente de equipo y copia física |
| Por identificar | Por registrar | Por registrar | 80 mm nominal. Ancho útil por medir | Por medir en papel | Por comprobar | Pendiente de equipo y copia física |

El contenido del POS reserva 5 mm por lado en 58 mm y 4 mm por lado en 80 mm, con 48 y 72 mm útiles de diseño, respectivamente. La hoja y los márgenes del controlador se seleccionan en el diálogo. La vista previa PDF comprueba el contenido y la paginación del navegador. La ficha en papel acredita la combinación concreta de terminal y controlador.

<a id="m42"></a>
### M42 · Centro de notificaciones administrativas

Usa dos negocios sintéticos con el esquema v26 y sesiones administrativas independientes. Los datos reproducibles y el productor de prueba están en [avisos.spec.js](../../tests/e2e/avisos.spec.js).

1. Abre Avisos desde el encabezado administrativo a 320 px. Usa Tab y Enter para entrar, recorrer los filtros y abrir el detalle. Escape debe cerrar la bandeja y devolver el foco al indicador. Comprueba que puedas leer el contenido sin desplazarte horizontalmente.
2. En una bandeja vacía, emite dos veces el mismo episodio desde el productor de prueba. Actualiza y comprueba que aparezca un aviso. Abre el detalle y verifica que conserve el pendiente. Márcalo como leído y verifica que la otra sesión siga mostrando un pendiente.
3. Emite otro episodio y filtra por origen y prioridad. Marca los visibles como leídos desde la segunda sesión y comprueba que solo cambien las lecturas de esa sesión. Resuelve el episodio original desde el productor y comprueba que desaparezca de activos. En Resueltos debe mostrar su fecha de resolución.
4. Interrumpe una petición de la bandeja para observar carga, error y Reintentar. Desactiva un insumo entre la consulta y la lectura. El servidor debe rechazar esa lectura. Al reintentar, el filtro debe excluir el aviso. Reactiva el insumo y actualiza para volver a verlo.
5. Cambia de sesión y de negocio con la bandeja abierta. Comprueba que desaparezcan el detalle, los filtros y el contador anterior. Confirma que ningún contador muestre datos de los insumos o de las ventas.

<a id="m43"></a>
### M43 · Avisos automáticos de reposición

Usa un negocio sintético con v26. Los recorridos reproducibles están en [reposicion.spec.js](../../tests/e2e/reposicion.spec.js).

1. Prepara una reventa 1:1 con un único insumo, existencia 8 y mínimo 5. Abre Avisos con teclado a 320 px. La bandeja queda vacía si el negocio carece de otros avisos activos.
2. Cobra 3 unidades en el POS y actualiza. Verifica un aviso activo en 5. Abre su detalle con Enter y comprueba nombre, existencia 5, unidad, mínimo 5 y causa de venta. El diálogo debe poder leerse sin desplazamiento horizontal.
3. Registra una merma de 1 y corrige una compra anterior reduciéndola en 1. Verifica los saldos 4 y 3 con el mismo episodio. Repite la corrección original y comprueba que se rechace y conserve el saldo y el aviso.
4. Compra 6 unidades. En 9 se vacía el filtro Activos y en Resueltos se conserva la fecha de cierre. Recarga el catálogo del POS y cobra 7 para llegar a 2. Comprueba un aviso activo distinto, con el anterior resuelto. Actualiza dos veces y verifica que ambos ID se conserven. Anula el segundo cobro y comprueba que el saldo vuelva a 9 y el segundo aviso se resuelva. Escape devuelve el foco al indicador.
5. En otro negocio del fixture, prepara 50 insumos al mínimo y un déficit histórico de −2 kg con mínimo 0. Retén e interrumpe la segunda página de reconciliación para comprobar carga y mensaje de error. Usa Reintentar con el teclado. Deben quedar 51 avisos activos, con los mismos 50 ID de la primera página confirmada. El detalle del déficit debe mostrar el signo y la causa de revisión del inventario. Simula que el saldo subió a 1 kg sin publicar un evento y actualiza para comprobar su resolución.

<a id="m44"></a>
### M44 · Avisos internos de vencimiento

Usa un negocio sintético con v26. Las pruebas de [PostgreSQL](../../tests/integration/postgres-vencimientos.test.js) fijan el reloj del servidor y el [recorrido en Chromium](../../tests/e2e/vencimientos.spec.js) prueba la bandeja.

1. Prepara insumos con saldo y fecha informativa para ayer, hoy, en 30 y en 31 días, además de uno sin fecha y uno agotado. Con la opción de vencimiento desactivada, abre Avisos a 320 px por teclado y filtra por Vencimiento. La lista queda vacía.
2. Activa la opción y actualiza. Debe haber tres avisos. Comprueba los estados Vencido, Hoy y Próximo y sus fechas. Abre un detalle con Enter y revisa la existencia actual y su unidad. Verifica que el diálogo se pueda leer sin desplazamiento horizontal y que Escape devuelva el foco al indicador.
3. Repite la revisión y compara los ID. En el siguiente día boliviano, sin operaciones de inventario, comprueba que Hoy pase a Vencido, que el insumo que estaba a 31 días entre en la ventana y que se conserven el saldo y el Kardex. Los episodios reemplazados quedan en Resueltos.
4. Retira una fecha, agota otra existencia y desactiva la opción. Actualiza después de cada cambio y comprueba que los episodios correspondientes salgan de Activos. Al reactivar la opción, un insumo nuevamente elegible recibe un episodio nuevo.
5. Con 51 insumos elegibles, retén la segunda página para observar la carga. Envía un cursor del día anterior para comprobar el reinicio y corta la continuación después de ese reinicio. La bandeja debe ofrecer Reintentar. Actívalo con Enter y comprueba 51 avisos, con los 50 ID de la primera página confirmada.

<a id="m45"></a>
### M45 · Avisos de anulaciones y descuentos inusuales

Usa negocios sintéticos con el esquema vigente y el [recorrido de anomalías](../../tests/e2e/anomalias.spec.js). BO comprueba umbrales, detalle y separación del negocio BP, mientras que BQ comprueba fallos y revisión. El [caso de activación](../../tests/e2e/anomalias.spec.js#L97) usa un negocio aparte y el procesador con reloj controlado, con el panel cerrado. Los tres casos pasaron en la regresión local. La activación y los umbrales en cada negocio siguen pendientes de decisión.

1. Con dos anulaciones y tres ventas comparables, abre Avisos con Tab y Enter a 320 px. La lista queda vacía. Añade la tercera anulación y la cuarta venta comparable. Actualiza y verifica dos avisos. Agrega la cuarta anulación y recalcula. Los mismos ID y la evidencia de apertura se conservan.
2. Abre ambos detalles por teclado. Revisa el periodo, el valor observado, el umbral y la base. En la muestra de Bs 10,00, el descuento de Bs 1,99 queda fuera y los de Bs 2,00 y Bs 2,01 aparecen. Despliega las operaciones y comprueba los ID separados de vendedor, ejecutor y aprobador. Consulta el historial en Arqueos desde el enlace y comprueba el movimiento anulado. Escape debe devolver el foco al indicador al cerrar la bandeja.
3. Retén e interrumpe una consulta del centro. Comprueba carga, error y Reintentar. Envía un motivo de dos caracteres y verifica el rechazo. Interrumpe el guardado de un motivo válido, comprueba que se conserve en el campo y vuelve a pulsar **Resolver aviso**.
4. Comprueba el descenso del contador activo. En Resueltos deben aparecer la evidencia de apertura, el motivo, el revisor y la fecha de resolución. Recalcula la hora y verifica que no se abra otro aviso. Cambia al segundo negocio y revisa su propia muestra, aunque tenga un ID local de aviso coincidente.
5. Abre el mismo aviso activo con dos revisores. Resuélvelo con el primero e intenta guardarlo desde el segundo con un motivo distinto. La bandeja debe informar que ya se resolvió. Al abrir Resueltos se conserva el motivo del primer revisor.
6. En el escenario de activación, abre **Avisos → Reglas de avisos horarios** a 360 px con teclado. Comprueba ambas casillas apagadas y los valores sugeridos de 3, 20 % y 4. Marca ambas, interrumpe la petición de guardado y reintenta. Espera la confirmación y cierra el panel.
7. Prepara tres anulaciones y cuatro ventas comparables, una al 20 %, en la última hora cerrada. Ejecuta dos ciclos de `procesarAnomaliasPendientes` con el reloj fijo en ese cierre. Antes de iniciar sesión deben existir dos avisos. Abre la bandeja, verifica que ambos indiquen el origen automático y revisa las operaciones. Resuelve la señal de anulaciones con un motivo y comprueba el revisor y la evidencia en Resueltos. Sigue el enlace a Arqueos y localiza el movimiento.
8. En el [escenario PostgreSQL](../../tests/integration/postgres-anomalias.test.js), compara tres y cuatro ventas y descuentos de Bs 19,99 y Bs 20 sobre Bs 100. Verifica que dos procesos en espera por la misma hora dejen una sola evidencia por origen y negocio. Fuerza un fallo en el avance, comprueba que el otro negocio continúe y que al reintentar se complete la hora pendiente. Reinicia y verifica que el aviso resuelto permanezca cerrado.

<a id="m46"></a>
### M46 · Reporte diario con reloj y transporte simulados

El [caso BR](../../tests/e2e/diario.spec.js#L34) verifica el resumen de texto
del día anterior con el panel cerrado. La [integración](../../tests/integration/postgres-diario.test.js#L98)
verifica dos procesos, reinicio y arranque tardío. En el transporte local se
observó aceptación, rechazo y reintento exclusivo del rechazado. Para el
correo HTML con Excel por turno usa [M10](#m10), [M20](#m20) y [M23](#m23).
La llegada del diario al buzón y el programador efectivo en destino quedan
pendientes de comprobación.

1. En el negocio sintético BR, prepara una venta histórica de Bs 30 con Bs 12 en efectivo y Bs 18 por QR en el día cerrado `2026-01-01`. Prepara dos destinatarios activos y verificados y uno pendiente. Abre **Configuración → Servidor SMTP y Notificaciones → Reporte diario por correo** como propietario.
2. Consulta `2025-12-31` para ver cero y ningún reporte generado. Introduce `2099-12-31` para comprobar el rechazo y vuelve al `2026-01-01`. Comprueba carga y ausencia de datos previos mientras esperas. Interrumpe la consulta y recupera la vista con **Reintentar consulta**. Coteja un ticket, un turno y los tres importes con el cobro. A 360 px usa Tab y Enter para consultar y el teclado para activar el diario. Comprueba que puedas desplazarte dentro de la tabla de importes.
3. Comprueba que se sugiere `07:00` de Bolivia con el diario desactivado. Actívalo a esa hora y sal del panel. En el ensayo aislado, inicia el programador con reloj simulado a las `06:59` y comprueba que aún no genera. A las `07:00` acepta el primer buzón y rechaza el segundo en el transporte local. Vuelve al panel y consulta el `2026-01-01`. Comprueba la vista previa de Bs 30, la versión 1, un aceptado y un fallo seguro. Al invocar el procesador directamente a los 29 segundos aún no hay reintento. A los 30 segundos solo se repite el buzón rechazado con el mismo `Message-ID`, y tras consultar de nuevo su contador pasa a dos.
4. Agrega una venta histórica de Bs 5 por QR al mismo día. Consulta el día original, abre el resumen generado y coteja Bs 35 en la vista previa y Bs 30 en la versión inicial. Ejecuta la revisión explícita con el mismo reloj de ensayo, vuelve a consultar y verifica **Corrección v2** y el historial de ambas versiones. Desactiva la programación y comprueba que el trabajo queda inactivo.

Reproducción en las bases desechables del fixture y Chromium local.

```bash
npm run test:e2e -- --grep 'BR ·' --retries=0
```

Desde la raíz, con el entorno de servidor ya dispuesto para el registro y las bases del ensayo, **`--comprobar`** lee la fecha, programación, vencimiento, destinatarios y versión. Sirve para comprobar qué haría el trabajo sin reservar envíos, contactar SMTP ni activar un programador. `negocio-prueba` y la fecha son ejemplos.

```bash
node scripts/reporte-diario.js --comprobar
node scripts/reporte-diario.js --comprobar negocio-prueba 2026-01-01
```

Antes de operar, [identifica el programador activo](../ARQUITECTURA.md#programación-del-reporte-diario). Con el modo externo autorizado se puede invocar `--ejecutar` cada minuto. El modo interno comprueba al iniciar y cada cinco minutos, con un corte adicional a las 23:59. El trabajo atiende ayer según la hora de cada negocio y recupera sus reintentos pendientes, incluidos los de días anteriores. Para recuperar un día omitido o revisar una corrección, indica negocio y fecha cerrada con `--revisar`. Ambos comandos de escritura pueden enviar correo real y requieren un entorno autorizado. En el ensayo automatizado se usa el mismo procesador con reloj y transporte inyectados.

```bash
node scripts/reporte-diario.js --ejecutar
node scripts/reporte-diario.js --ejecutar negocio-prueba
node scripts/reporte-diario.js --revisar negocio-prueba 2026-01-01
```

<a id="m47"></a>
### M47 · Titular de AdmiCash y separación del POS

Usar exclusivamente un control desechable, dos comercios sintéticos con el mismo ID local y un titular pendiente preparado según [Seguridad](../SEGURIDAD.md#preparación-privada). Desactivar capturas y trazas. En el laboratorio de Playwright usar el puerto asignado a `panel.localhost`. Repetir en escritorio y a 375 px con Tab, Mayús+Tab y Enter.

| ID | Acciones | Resultado esperado |
| --- | --- | --- |
| PANEL-001 | Entrar por la raíz, activar la invitación, confirmar el autenticador, guardar las reservas y volver a ingresar con un código temporal nuevo. Recuperar después con contraseña y reserva desde un navegador limpio. | El ingreso aparece sin datos ni peticiones del POS. Solo se accede con segundo factor. Recuperar exige inscribir otra clave, guardar el lote nuevo e ingresar desde cero. |
| PANEL-002 | Comparar el resumen y la segunda página con el inventario de control. Buscar por subdominio y estado, probar un filtro vacío, abrir ficha y su auditoría. Probar UUID inválido, reintentar y limpiar. | Los totales incluyen todas las páginas del filtro. Se distinguen carga, vacío y error. La ficha muestra versión, preparación y evidencia disponible de copia. La auditoría filtra por destino y usa la hora de La Paz. |
| PANEL-001 | Con una ficha abierta en dos pestañas, cerrar todas desde Seguridad. Volver atrás, recargar el enlace profundo y probar con una sesión de comercio. Repetir con Salir y comprobar el acceso ordinario a ambos POS. | Desaparece la ficha en ambas pestañas. El enlace exige ingreso. HTML y acciones rechazadas carecen de datos centrales. Una petición de origen hermano se rechaza. Cada comercio conserva su propia sesión. |

<a id="m48"></a>
### M48 · Planes preliminares y continuidad del negocio

Usa un control desechable con migración de planes v2, dos negocios sintéticos y un titular con `sesion`, `negocios.leer`, `planes.leer`, `planes.versionar` y `planes.asignar`. Abre un turno con fondo de Bs 100 y cobra Bs 25 en efectivo en el primero. El [recorrido automatizado](../../tests/e2e/planes.spec.js) prepara el laboratorio con `npm run test:e2e -- planes.spec.js`.

| Acciones | Resultado esperado |
| --- | --- |
| Abre la ficha y **Gestionar planes** con teclado a 360 px. Interrumpe la consulta y pulsa **Reintentar consulta de planes**. | Se distinguen carga, error y ausencia de asignación. Se comparan Básico, Estándar y Premium como propuestas sin precio inicial. La página cabe en el ancho disponible. |
| Asigna Premium v1. Crea Premium v2 con consulta general y un importe de ensayo. Edita sus condiciones y guarda Premium v3. | Las tres versiones siguen en el catálogo interno. Sigue asignada Premium v1 y Comparación admite caja y canal. |
| Revisa el cambio a Básico y verifica negocio, fecha y consecuencias. Mantén la vista previa abierta y visible. Desde otro navegador confirma Estándar. Intenta confirmar la vista previa anterior, revisa otra vez y confirma la reducción. | La revisión anterior se rechaza. El cambio a Básico exige otra confirmación y el historial conserva Premium y Estándar con sus fechas. |
| Desde Inteligencia Comercial y mediante la acción de comparación, prueba consulta general y filtrada con cada asignación. Consulta el segundo negocio. Cierra el turno del primer negocio. | Premium admite filtros, Estándar admite solo totales, Básico bloquea la consulta. El otro negocio conserva el acceso anterior. El cierre concilia Bs 125 sin diferencia y el pago histórico de Bs 25 sigue registrado. |

<a id="m49"></a>
### M49 · Vigencia comercial y recuperación de una venta

Usa un control temporal con plataforma v3 y dos negocios de ensayo. El titular necesita `sesion`, `negocios.leer`, `suscripciones.leer` y `suscripciones.gestionar`. El [recorrido de Chromium](../../tests/e2e/suscripciones.spec.js) se ejecuta con `npm run test:e2e -- suscripciones.spec.js`. Los cortes con reloj fijo se comprueban en [PostgreSQL](../../tests/integration/postgres-suscripciones.test.js).

| Acciones | Resultado esperado |
| --- | --- |
| A 360 px abre **Negocios → Ficha → Suscripciones y vencimientos** con Enter. Interrumpe la consulta y reintenta. Registra el alta del 31 de enero de 2024 con reloj de laboratorio. | Hay carga, error, recuperación e historial vacío antes del alta. El primer periodo vence al comenzar el 29 de febrero en La Paz. |
| Comprueba a las 23:59 del 28 y a las 00:01 del 29. En un negocio suspendido renueva dos veces la misma operación. Programa una cancelación, intenta renovar en esa fecha y después reactiva. | Pasa de vigente a gracia. La renovación única lleva el vencimiento al 31 de marzo y conserva la suspensión. El conflicto exige revisar la ficha. Se indican fecha efectiva, motivo del estado y próxima decisión. No se registra ningún pago. |
| En el otro negocio abre con Bs 100 y prepara una venta de Bs 25. Corta la red y cruza el fin de gracia. Consulta **Ventas y Resumen** con administrador y propietario. Reconecta, confirma el cobro y cierra. | Solo se muestran la vigencia propia y sus límites. Se impide abrir un turno nuevo y consultar Comparación. Un único cobro confirmado en el turno abierto deja Bs 125 de efectivo esperado. |
| Revisa el resumen del titular y despliega el listado completo. Compara contra el control, incluyendo un negocio migrando y más de diez fechas. | Los estados comerciales suman el inventario. El total con próximo vencimiento incluye fechas fuera de las diez visibles. La disponibilidad técnica se muestra aparte. |

<a id="m50"></a>
### M50 · Prueba gratuita y conversión

Usa un control temporal con plataforma v3 y la extensión de pruebas, dos negocios sintéticos y los permisos de M49. El titular debe poder consultar el plan asignado para revisar la conversión. El [recorrido de Chromium](../../tests/e2e/prueba.spec.js) se ejecuta con `npm run test:e2e -- prueba.spec.js`. Los cortes exactos y la competencia se comprueban con [PostgreSQL](../../tests/integration/postgres-prueba.test.js).

| Acciones | Resultado esperado |
| --- | --- |
| A 360 px abre **Negocios → Ficha → Periodos de prueba gratuitos** por teclado. Interrumpe la consulta y reintenta. Concede un día a un negocio elegible. Pierde la respuesta tras confirmarse y recarga. | Se observan carga, error, recuperación y estado vacío. El historial recupera una sola concesión y muestra fecha final y un día restante. El resumen cuenta una prueba. |
| Ingresa a Resumen como propietario. Renueva la sesión y cambia al administrador. Intenta una concesión directa desde la sesión local. | El aviso informa condiciones, corte y días restantes. No tiene gestión central. Los intentos de prolongación se rechazan y el plazo sigue igual. |
| Revisa la conversión y cambia la revisión de asignación antes de confirmarla. Reintenta tras revisar la ficha. | La revisión obsoleta se rechaza. La conversión válida inicia un mes con el plan asignado, conserva los datos y pasa de una prueba a un vigente. |
| Consulta una prueba vencida y simula el instante exacto del corte y una expiración tardía tras convertir el otro negocio. | La prueba vencida no se prolonga ni convierte. El plan convertido permanece vigente. El historial conserva la fecha de concesión y la conversión. |

Contrasta **Suscripciones y vencimientos** y **Mi suscripción** en Ventas y
Resumen con la ficha de pruebas. Durante la vigencia deben mostrar «En prueba»,
el corte a las 00:00 de La Paz y los días restantes. Al vencer deben indicar
el alta ordinaria, con solicitud reservada al propietario del negocio y sin
gracia de pago. La prueba vencida conserva el turno abierto. Contrasta los
[avisos de pago en Chromium](../../tests/e2e/suscripciones.spec.js#L139) y el
[corte con reloj controlado](../../tests/unit/presentacion-suscripciones.test.js).
Los casos focalizados de ambos archivos de navegador pasaron en laboratorio.
Usa controles desechables del fixture para separar los inventarios de M49
y M50. La activación comercial y la conversión en destino siguen pendientes.

<a id="m51"></a>
### M51 · Plazas de usuarios y terminales

Usa dos negocios sintéticos con los mismos IDs locales y bases operativas v30,
como en el ensayo vigente. El mínimo histórico de cupos es operativa v28 y
catálogo de plataforma v2. El laboratorio puede usar control v3. El titular
necesita los permisos de consulta y asignación de M48. Ejecuta
[el recorrido de Chromium](../../tests/e2e/cupos.spec.js) con
`npm run test:e2e -- cupos.spec.js` y contrasta [las carreras del servidor](../../tests/integration/postgres-cupos.test.js)
con `npm run test:postgres`. Evita capturas de credenciales o códigos.

| Acciones | Resultado esperado |
| --- | --- |
| A 360 px abre **Negocios → Ficha → Consultar cupos** con Tab y Enter. Consulta sin asignación. En el control de ensayo marca el negocio como migrando, actualiza, restablece activo y reintenta. | Hay carga, consumo sin límite, fallo sin cifras antiguas y recuperación con fecha de La Paz. La respuesta solo contiene los dos agregados y el instante. La auditoría distingue consulta y rechazo. |
| Asigna Básico al primero y Premium al segundo. En el primero deja propietario y administrador activos. En dos pestañas de administración crea a la vez dos cajeros distintos. Intenta reactivar otro, da de baja al ganador y reintenta la reactivación. Recarga. | De 2 de 3 pasa a 3 de 3 con una sola alta. Se rechaza la reactivación hasta liberar una plaza. Tras reactivar se conserva el usuario original y el segundo negocio permanece intacto. |
| Abre un turno y confirma una venta de control con el cajero de A. Da de baja al cajero y luego reactívalo desde la sesión autorizada. Comprueba la consulta de sesión y la acción de cobro con la sesión original en ambos momentos. Pulsa **Salir** e ingresa de nuevo en la misma terminal. | Durante la baja y tras reactivar, la consulta devuelve usuario nulo y el cobro devuelve 401 de aplicación, sin escrituras. El ingreso nuevo recupera el único turno abierto en la terminal vinculada. B conserva su acceso, turno y saldos. |
| Emite dos códigos, actualiza, vincula una terminal e intenta vincular otra. Revoca la primera, recarga y canjea el segundo código todavía vigente. | Los códigos por sí solos dejan 0 de 1. Solo la primera terminal entra. Al revocarla se libera la plaza y el segundo canje alcanza 1 de 1. |
| Con Estándar alcanza cuatro usuarios y dos terminales. Baja a Básico y recarga ambas vistas. Cambia al segundo negocio en el panel. | Se mantienen 4 de 3 y 2 de 1. Para otra alta de cada categoría hay que liberar dos plazas de esa categoría. El segundo mantiene sus límites de 30 y 10. Ninguna consulta global de cupos incluye PIN, códigos, nombres ni identificadores de dispositivos. |

<a id="m52"></a>

### M52 · Cobros manuales y conciliación del titular

Usa el control desechable del panel con la extensión de cobros y dos negocios sintéticos con suscripción. Concede al titular `cobros.leer` y `cobros.gestionar` para el ensayo. Recorre **Resumen mensual de cobros** y **Ficha del negocio → Cobros manuales** a 375 px y en escritorio.

| Cobertura | Pasos | Resultado esperado |
| --- | --- | --- |
| PLAN-005 | Renueva la suscripción por separado. Consulta febrero de 2024 antes de pactar. Pacta 100 BOB con el primer negocio. Registra 40 BOB efectivos en febrero y 60 BOB en marzo contra el pacto de febrero. | Antes del pacto figura «Pendiente de definir» y el neto recibido es 0,00 BOB. Febrero muestra 100,00 BOB pactados, 40,00 BOB recibidos y saldo actual 0,00 BOB. Marzo muestra 60,00 BOB recibidos. El enlace de marzo abre el abono en el periodo de febrero. |
| PLAN-005 | Después de pactar los 100 BOB, asigna una versión de plan con tarifa de 180 BOB. En otro periodo registra un pacto de 100 BOB, abonos de 40 y 60 BOB y rectifica el primero, todo con fechas efectivas del mismo mes. | La tarifa conserva el pacto de febrero en 100,00 BOB. El otro mes pasa de 0,00 a 100,00 BOB netos y queda en 60,00 BOB después de rectificar. |
| PLAN-005 | Rectifica los 40 BOB con fecha efectiva en abril y motivo de duplicado. Pacta 25,01 USD y abona 5,01 USD con el segundo negocio. Alterna entre meses, monedas y negocios. | Abril muestra −40,00 BOB recibidos. La rectificación enlaza con el abono original, que conserva su importe. Quedan 40,00 BOB de saldo en el primer negocio y 20,00 USD en el segundo. Las revisiones y los vencimientos de las suscripciones se conservan. |
| PLAN-005 | Confirma con doble clic. Interrumpe la respuesta después del registro, deja vencer los cinco minutos del doble factor y pulsa **Reintentar el mismo movimiento**. Verifica las credenciales y el código nuevo y vuelve a confirmar. | Queda un movimiento con la misma referencia. El intento con verificación antigua se rechaza. Los intentos aceptados y rechazados comparten la correlación del movimiento en auditoría. Los eventos carecen de referencia, credenciales y código. |
| PLAN-005 · PANEL-001 | Abre el resumen con una sesión de comercio. Repite con el titular autorizado y consulta **Ver auditoría del negocio**. | El comercio sigue en su propio ámbito. El titular puede abrir los movimientos que respaldan los importes y rastrear las decisiones en auditoría. |

Si una recarga interrumpe la confirmación, busca la referencia en el historial del periodo antes de iniciar otro registro. En el formulario de confirmación abierto, el reintento conserva la operación original durante la nueva verificación.

<a id="m53"></a>
### M53 · Alta de negocio y recuperación

En un clúster desechable con los permisos de [alta de negocios](../REGLAS_NEGOCIO.md#alta-de-negocios-en-laboratorio), ejecuta `npm run test:e2e -- alta.spec.js`. El [recorrido de Chromium](../../tests/e2e/alta.spec.js) prepara el control v3, la extensión de altas y una base vacía del mismo lote. Usa el procesador de laboratorio y dobles de recursos externos. Para contrastar pago, prueba, permisos y aislamiento ejecuta `npm run test:postgres`.

| Pasos en el panel a 360 px | Resultado esperado para PANEL-003 |
| --- | --- |
| Elige Básico versión 1 y pago mensual. Corta la conexión antes de enviar la confirmación. Recupera la red, pulsa **Reintentar consulta** y confirma al comprobar que la solicitud sigue ausente. | Se muestran tres usuarios y una terminal. La segunda confirmación conserva la referencia y registra una sola solicitud sin vigencia. |
| Consulta el alta de un negocio anterior. En **Negocios → Crear negocio**, corta la consulta de planes y reintenta con Enter. Revisa el subdominio ` PANEL `. | La ficha anterior indica que no hay solicitud. Se distinguen la carga, el error y la recuperación. El nombre reservado se rechaza antes de confirmar. |
| Corrige a ` ALTA-SUR-E2E `, elige Estándar versión 1 y siete días de prueba. Revisa, confirma con doble clic, pierde la respuesta tras el registro y recarga. | Dirección con subdominio `alta-sur-e2e`, diez usuarios, tres terminales y plazo desde la activación. Hay una referencia y una reserva suspendida. |
| Ejecuta el procesador con la avería de migración del ensayo. Recarga, corrige el destino de esquema en la misma base, pulsa **Reanudar preparación** y vuelve a ejecutar el procesador. Actualiza y abre **Ver ficha → Consultar alta**. | Aparece un motivo saneado con la referencia. Se conserva el avance anterior. Tras dos intentos hay una asignación y `schema_version = 30` en el registro del negocio en control. La misma solicitud espera al primer propietario, sin vigencia, acceso al POS ni clave visible. |

La [integración PostgreSQL](../../tests/integration/postgres-alta.test.js#L286)
coteja el historial operativo completo de v1 a v30.

<a id="m54"></a>
### M54 · Asistente de configuración inicial

Con un clúster desechable y una invitación del primer propietario, ejecuta `npm run test:e2e -- asistente.spec.js`. El [escenario de Chromium](../../tests/e2e/asistente.spec.js) contrasta [PANEL-004](MATRIZ_COBERTURA.md#panel-central-de-admicash) con una base de prueba preparada para la incorporación. Para el rechazo de pasos fuera de orden, los cupos, la muestra en catálogo vacío y la vigencia de prueba, usa `npm run test:postgres`.

| Pasos en el negocio a 360 px | Resultado esperado |
| --- | --- |
| Canjea la invitación, confirma el nombre con teclado y cierra el navegador. En otro perfil entra en `/activar` con la cuenta elegida. Interrumpe la consulta de progreso y reintenta. | Se reanuda en **Configuración operativa**. Hay indicador de carga, aviso de error y recuperación. La sesión restringida deja bloqueado el acceso ordinario. |
| Confirma los ajustes, crea una estación, intenta crear un cajero con una credencial inválida y corrígela. Vincula el navegador que usará la caja y pierde la respuesta del emparejamiento ya confirmado. | El rechazo conserva el paso. Se recupera una sola terminal a partir de su recibo. Cada alta respeta el cupo y el catálogo existente se conserva. |
| Revisa los datos y simula un corte antes del commit central. Reintenta. Si el control ya activó el negocio y falla el cierre local, entra en `/admin/configuracion?incorporacion=1` con la cuenta del primer propietario y vuelve a confirmar. | La configuración sigue pendiente durante la avería. Después se muestra el resumen, una sola vigencia y **Ir al punto de venta**. Se conservan la estación, el usuario y la terminal originales. |
| Entra como cajero en el navegador vinculado y abre un turno. En otro negocio operativo entra a administración y consulta la ruta de recuperación. | El cajero puede abrir solo tras la activación. El negocio anterior mantiene su sesión y su configuración ordinaria. |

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
Los [casos de integración](../../tests/integration/postgres-correos-cierre.test.js#L27)
pasaron con transporte simulado y comprobaron el HTML y el Excel por arqueo.

<a id="m20"></a>
### M20 · Configuración y destinatarios

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| NOT-003. Dos negocios sintéticos, configuraciones SMTP distinguibles y destinos aprobados. | Enviar una prueba desde cada negocio. Guardar parámetros nuevos en uno y repetir ambos envíos sin reiniciar. Revisar el formulario tras recargar y comprobar el cifrado persistido mediante una consulta que devuelva solo el resultado de la comprobación. | El siguiente envío del negocio editado usa los parámetros nuevos y el otro conserva los suyos. El formulario mantiene la contraseña guardada oculta. |
| NOT-002. Dos destinatarios nuevos con buzones o alias controlados y autorizados. | Dar de alta el primero, comprobar que llega el código, probar uno erróneo y luego el válido. Para el segundo, esperar más de 15 minutos antes de introducir su código. | El correo trae cuatro cifras. El intento erróneo incrementa el contador y conserva el estado pendiente. El válido cambia a «Verificado» y habilita reportes. El vencido se rechaza. |

Los casos locales de [vigencia y contador](../../tests/integration/postgres-correos-cierre.test.js#L157)
y [recarga por negocio](../../tests/integration/postgres-correos-cierre.test.js#L228)
pasaron con dobles. Quedan pendientes los recorridos con proveedor e interfaz
y la recepción real de los códigos.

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
| Dos copias aisladas de negocios con v11 como origen histórico y respaldos de prueba. | Aplicar v12 y las pendientes hasta v30. Ensayar la recuperación de cada copia siguiendo [Contabilidad D](../CONTABILIDAD_D_V12.md#antes-de-aplicar-la-v12) y los controles del [procedimiento de respaldos](../RESPALDOS_S3.md#ensayo-aislado-de-restauración). Comparar prefijo, versión, SHA-256, historial, conteos y datos representativos. | Se valida versión y objeto de cada negocio. La restauración recupera su versión y sus datos esperados sin intercambiar negocios. Se registra el alcance del despliegue pendiente por base. |

La [prueba local de cola y recuperación](../../tests/integration/postgres-correos-cierre.test.js#L27)
pasó interrumpiendo un subproceso con transporte simulado. La recuperación
en un entorno externo con SMTP sigue pendiente de autorización y ejecución.

La [prueba PostgreSQL de recuperación](../../tests/integration/postgres-restore.test.js)
verificó en laboratorio dos negocios sintéticos de v11 a v30 con los mismos
identificadores locales y distintos importes y saldos.
Se compararon los datos de cada origen con su copia y se comprobó
la continuidad del otro negocio. El archivo y las herramientas PostgreSQL
fueron reales. El almacenamiento se simuló. Se comprobó el rechazo de pagos
descuadrados y de fallos de lectura del otro negocio en cada fase. El
[ensayo complementario](../RESPALDOS_S3.md#evidencia-de-laboratorio)
recuperó también archivos sintéticos v9 y v10, variantes de sedes en v30
y el registro central en una base aparte.

En AWS dev se confirmaron dos bases activas en v29. El 23 de diciembre de
2026 la revisión 18 comprobó el SHA-256 de la copia de `cafeteria` y cuatro
lecturas de `tresaromas` durante la carga. El primer ensayo rechazó la
validación posterior de v29 y retiró la temporal. Con dos copias posteriores
a la migración v29 se completaron ambos sentidos con salida 0, cuatro
lecturas solapadas en cada uno y retirada de ambas temporales. Consulta la
[evidencia de AWS dev](../RESPALDOS_S3.md#evidencia-de-aws-dev).
En laboratorio se recuperaron en ambos sentidos
copias sintéticas v29 y v30 con los alias actuales. Para cada sentido,
indica con `--probe` el otro negocio y verifica la imagen y sus permisos
siguiendo el [procedimiento de recuperación](../RESPALDOS_S3.md#ensayo-aislado-de-restauración).

El [ensayo local de reapertura](../PRUEBAS.md#reapertura-desde-una-copia)
verificó el bloqueo de la copia antigua y, tras conciliar el precio, el ingreso
en Chromium, turno, cobro y descuento de inventario en la copia. El registro central se ensayó por separado con
una y ocho tablas. La regresión v29 a v30 coteja las filas de ambos negocios
antes y después y recupera también un archivo anterior tras migrar.

Para [aceptar cada negocio en destino](../RESPALDOS_S3.md#aceptación-por-negocio),
registra por separado la recuperación de A con B disponible y la de B con A
disponible. Adjunta responsable, evidencia de cifrado y retención, integridad,
inventario al corte, movimientos históricos sin desglose, extensiones, tiempos y pérdida frente a los objetivos,
lecturas solapadas, limpieza y reversión. En AWS dev faltan la conciliación
independiente al corte, la aceptación frente a los objetivos y la
[recuperación central](../RESPALDOS_S3.md#recuperación-independiente-de-control_plane).

## Capacidades reservadas

Los criterios de reactivación de [temas y apps de comida](../FUNCIONES_OCULTAS_Y_RESERVADAS.md)
pertenecen al trabajo de reactivación. La ocultación vigente de las apps se
revisa en [M19](#m19). Los casos de homologación de pagos mixtos fiscales, líneas
con modificadores y notas de crédito o débito se rigen por
[Contabilidad D](../CONTABILIDAD_D_V12.md#validación-pendiente-para-cerrar-la-tarjeta).

## Identidad visual

<a id="m55"></a>
### M55 · Marca por negocio

Usa dos negocios sintéticos con cuentas de propietario, administrador y cajero.
Emplea un logo HTTPS de un alojamiento de ensayo autorizado. Repite el recorrido
en escritorio y a 360 px con Tab y Enter.

| Acciones | Resultado esperado |
| --- | --- |
| Abre **Configuración → Identidad visual del negocio** por teclado. Con la marca inicial, edita el logo y selecciona dos colores claros. Pulsa **Previsualizar** y recarga el portal en otra pestaña. | La vista presenta el icono en ausencia de logo, los colores del borrador y la advertencia de contraste. El portal conserva los ajustes guardados. |
| Intenta guardar una dirección HTTP y corrígela por el logo HTTPS de ensayo. Interrumpe la carga de la imagen y vuelve a previsualizar al restablecer la conexión. | El servidor rechaza HTTP sin guardar los colores. La vista muestra carga, icono alternativo y recuperación. El logo válido aparece tras cargar. |
| Guarda dos marcas distintas, una por comercio. Alterna pestañas y recarga portal, administración y POS. Prueba efectuar el cambio con administrador y sin sesión. | Cada comercio mantiene sus colores. El texto de las acciones es legible y los avisos de error y éxito conservan sus estilos. Se rechazan las escrituras fuera del rol. |
| Pulsa **Restablecer valores** en el primero. Comprueba el borrador y guarda. Interrumpe y reintenta la carga del portal de prueba. Abre el panel central, si está habilitado. | El primero recupera el icono y los dos colores predeterminados. El segundo conserva su marca. El portal mantiene disponibles sus enlaces al mostrar un error de carga. El panel muestra AdmiCash y se mantiene fuera de las consultas de marca. |

## Centro de soporte técnico

<a id="m56"></a>
### M56 · Seguimiento del negocio y bandeja del titular

Para [SOP-001](MATRIZ_COBERTURA.md#panel-central-de-admicash), prepara dos
negocios sintéticos con el mismo ID local de propietario y un panel de
pruebas con la extensión instalada en control. Usa una sesión central con
`negocios.leer`, `soporte.leer`, `soporte.gestionar` y `soporte.interno`.
Recorre ambos hosts a 360 px con Tab y Enter.

| Acciones | Resultado esperado |
| --- | --- |
| Abre **Centro de soporte técnico** en el menú de cada negocio. Consulta la lista vacía y crea un caso en cada uno. Pega el enlace del caso de A en el host de B y vuelve a la lista de B. | El servidor devuelve 404 para el caso ajeno y la respuesta carece de sus datos. B recupera su propia lista. |
| En **Soporte técnico** del panel, abre el caso de A, asígnatelo y añade una nota interna. Actualiza la conversación de A y abre Avisos. | La nota aparece en actividad interna. La respuesta de red, el total de eventos visibles, la fecha pública y los avisos de A conservan los datos anteriores a la nota. |
| Publica una respuesta visible con texto entre signos angulares. Interrumpe la recepción tras confirmar la escritura y usa **Reintentar envío**. Interrumpe también una lectura y usa el reintento de conversación. | El borrador se conserva para el reenvío y la red devuelve la confirmación repetida. La conversación recuperada tiene una sola respuesta y muestra el texto literal. |
| Abre el caso en dos pestañas del negocio. Ciérralo a la vez desde una de ellas y desde el panel. Reabre desde el panel y actualiza la otra pestaña. | Una escritura confirma el cierre y la otra devuelve 409. El cierre único conserva el autor ganador. La reapertura conserva responsable, mensajes y autoría. |

Con autorización y un clúster desechable, ejecuta `npm run test:e2e -- soporte.spec.js`
para reproducir el recorrido de red y `npm run test:postgres` para comprobar
permisos, vistas y vigencia en el servidor.

## Sucursales y recuperación

<a id="m57"></a>
### M57 · Sesión de origen, conciliación y saldos

Para [SEDE-001](MATRIZ_COBERTURA.md#sucursales), usa solo perfiles y negocios sintéticos. Ensaya a 360 px con Tab, Espacio y Enter. Anota qué respuestas se simularon. Si el acceso por sede no está disponible, deja esa parte pendiente. Mantén intactos los permisos de las rutas generales.

| Acciones | Resultado esperado |
| --- | --- |
| En dos negocios de local único con IDs coincidentes, abre con Bs 100 y diez cafés. Guarda un borrador de jugo. Cambia de sede o de terminal en el entorno de ensayo. Vuelve al origen y vende un café de Bs 25. | Cada negocio conserva su borrador, aislado por origen. Cada cobro genera un movimiento, un pago y un consumo. Quedan nueve cafés y Bs 125 de efectivo esperado por turno. |
| En un ensayo aparte, prepara Principal y Sur de A, y Principal de B con los mismos IDs locales. Entra en `/admin/sucursales` como propietario. Asigna un responsable a Sur, abre allí un turno e intenta operar como ese responsable en Principal o dar de baja Sur. | La selección administrativa deja visible la sede activa. Se rechazan el cambio de sede del titular y la baja con turno abierto. El administrador de Sur solo consulta su local. |
| Contrasta el historial acreditado de Principal con Bs 30, efectivo 10 y QR 20, y ocho unidades a Bs 2. Sur empieza en cero. Concede permiso de consolidación propio en ambas sedes, reingresa, selecciona ambas y consulta. Retira el permiso en Sur y repite. | El consolidado autorizado muestra Bs 30 y ocho unidades por Bs 16. Tras la retirada se rechaza la consulta conjunta. La operación de B por Bs 70 queda fuera de A. |
| En un turno de prueba de Principal conserva una solicitud antigua de Bs 15. Intenta enviarla como venta anterior a la actualización. Repite tras reabrir el turno original. | Se rechaza sin crear movimientos, pagos ni consumos. El cambio de sede y la reapertura no habilitan la sincronización. |

La prueba física del cambio de sede exige el ingreso y canje por sede. El laboratorio de acciones usa cabeceras simuladas. El navegador de desarrollo conserva la restricción de acceso del paso 2.

## Ensayo completo del panel

<a id="m58"></a>
### M58 · Del alta a la apertura y al soporte

Para [PANEL-005](MATRIZ_COBERTURA.md#panel-central-de-admicash), ejecutar el
[recorrido](../../tests/e2e/recorrido-plataforma.spec.js) en un lote nuevo.
Se necesita autorización expresa para las suites y la limpieza de sus bases.
Usar una copia sin entornos operativos, Chromium instalado y `POSTGRES_TEST_URL`
de un [clúster desechable por socket privado](../PRUEBAS.md#pruebas-de-sesión-en-wsl)
con usuario explícito y permiso de creación de bases. Aislar las salidas de red.
Mantener apagados SMTP, integraciones externas, capturas, vídeo y trazas.

```bash
POS_E2E_RECORRIDO=1 npm run test:e2e -- --retries=0 recorrido-plataforma.spec.js
```

El indicador se aplica solo a ese comando. La regresión general omite M58
porque comparte titular e inventario. Next fija el mapa de conexiones al
arrancar. El ensayo aparta la base vacía de usuarios de `otro-negocio` en
el lote temporal, libera su registro y crea una base sin tablas en esa misma
dirección. Al terminar elimina la creada, devuelve el nombre a la anterior
y el fixture descarta el lote. Si se interrumpe, comprobar el inventario
del clúster privado antes de repetir en otro lote. No reutilizar el control.

Usar el puerto asignado por el fixture y perfiles separados para el titular
en `panel.localhost`, el propietario y la terminal de A en `otro-negocio.localhost`
y el propietario de B en `segunda-cafeteria.localhost`. Anotar revisión, fecha,
resultado por paso y recuentos sin cookies, claves, códigos ni mensajes.

| Paso local | Comprobación esperada |
| --- | --- |
| 1. Entrar en B y tomar la referencia de control y de su base. Inscribir al titular según [M47](#m47) e ingresar con contraseña y TOTP nuevo. | B está activo. Su configuración 1 identifica al segundo negocio. La sesión del titular procede del ingreso de dos pasos. |
| 2. Crear A con Básico v1 mensual, tres usuarios y una terminal. Ejecutar el [procesador local](../ALTAS_PLATAFORMA.md) para la misma operación. | Una asignación de revisión 1, esquema operativo v30 registrado en control v3, suspendido y sin vigencia. La auditoría muestra `altas.procesar` para el destino y la referencia del alta. El procesador simula provisión y custodia. El titular autoriza una invitación al buzón local privado. |
| 3. Canjear en A, confirmar nombre y modalidad, crear estación y cajero, vincular el navegador y omitir la muestra. Completar la activación, elegir **Ir al punto de venta** y abrir con Bs 20. | Antes del cierre, la sesión de incorporación recibe 404 en la API de caja. Después hay una vigencia ligada al alta. El propietario configura su caja y el cajero habilitado abre un solo turno en la terminal vinculada. |
| 4. Validar las sesiones en sus hosts y cruzarlas. Presentar la sesión central al POS y la de B al panel. | Las sesiones propias siguen válidas. Las ajenas no autentican. El panel exige ingreso y oculta su navegación. |
| 5. Con el turno abierto, desplazar solo el calendario sintético inicial de A al 31 de enero de 2024, con corte el 29 de febrero. Actualizar la vigencia. Reactivar y renovar. Perder la respuesta de renovación ya confirmada y elegir **Reintentar el mismo cambio**. | Tras los tres días de gracia, figura vencida y bloquea nuevas aperturas. El turno sigue abierto. La reactivación inicia un mes y la renovación añade otro. Quedan exactamente tres revisiones con las mismas referencias y fechas que antes del reintento. Ver los límites horarios en [M49](#m49). |
| 6. Crear un caso como propietario de A, asignarlo al titular, guardar una nota interna y responder. Consultar el mismo caso desde B y la auditoría de A desde el panel. | Dos eventos públicos y dos internos. La respuesta de A excluye nota e identidad interna. B recibe 404 sin contenido de A. La fila y el detalle muestran `soporte.panel.responder` con actor, destino, correlación e ID del evento. El rechazo histórico sintético conserva su referencia y muestra «otra» y «otro». La auditoría excluye el texto desconocido, asunto, descripción, nota y respuesta. |
| 7. Comparar con el inicio y volver a consultar B con su sesión. | A y B tienen configuración 1 con nombres y bases diferentes. B conserva estado, plan, versión, asignaciones, vigencias, casos, usuarios, configuración, cajas y movimientos comprobados. |

### Alcance adicional

El recorrido principal usa pago mensual sin cobro y una sede. Las siguientes
comprobaciones se revisan aparte si se incluyen en la entrega. Exigir la
decisión comercial y la evidencia del destino antes de habilitarlas.

| Módulo fuera de M58 | Evidencia del laboratorio | Pendiente o motivo para mantenerlo fuera |
| --- | --- | --- |
| Prueba gratuita · PLAN-003 | [M50](#m50), corte, aviso y conversión verificados con reloj controlado y Chromium en laboratorio | Confirmar condiciones comerciales y probar conversión en destino. |
| Cobros manuales · PLAN-005 | [M52](#m52), conciliación y rectificación en Chromium en 16.10 | Verificar permisos, dispositivo y HTTPS. Una renovación no registra un pago. |
| Marca · MARCA-001 | [M55](#m55), contraste y separación con imágenes simuladas en 18.01 | Comprobar alojamiento HTTPS, CORS y equipos autorizados. |
| Multisede · SEDE-001 | [M57](#m57), saldos y permisos en PostgreSQL, Chromium de sede única con respuestas simuladas en 18.07 | Pendientes ingreso, selección firmada, canje, caja, origen de tickets nuevos y terminales físicas. Mantener sin habilitar. |

### Matriz de preparación para publicar

**Decisión de 18.08 — mantener el panel apagado.** Todas las filas de destino
están pendientes. El responsable propuesto debe adjuntar fecha, revisión,
entorno, resultado, referencia privada de evidencia y comprobación de la
reversión. Confirmar la persona a cargo antes de cada verificación. Cada
bloqueo impide habilitar el alcance indicado. Un resultado en localhost,
un doble o una fecha de última copia no cierran ninguna fila de destino.

| Control y responsable propuesto | Referencia local | Evidencia exigida en destino | Bloqueo | Reversión o contención |
| --- | --- | --- | --- | --- |
| Reserva de `panel` · Administración de plataforma | [M53](#m53), PANEL-003 | Inventario de slugs y alias normalizados sin colisión, rechazo de alta y de acceso POS en ese host incluso apagado. | Colisión o resolución como negocio. | Mantener reservado, cerrar la ruta y conciliar el registro sin reasignar clientes. |
| DNS y acceso · Redes | [Ingreso previsto](../AWS-DEV.md#cuando-haya-dominio) | Registro y ruta aprobados para el panel y dos comercios de ensayo. Verificar precedencia frente al comodín, Host preservado y acceso directo al origen bloqueado. | Host sustituido, ruta alternativa abierta o resolución cruzada. | Restaurar la regla previa del panel con denegación explícita frente al comodín. Conservar rutas POS. |
| HTTPS y origen · Seguridad de aplicaciones | [M11](#m11), [M47](#m47), AUTH-007 | Certificado y cadena válidos, único protocolo HTTPS reenviado, origen exacto de `PANEL_ORIGEN`, sustitución de `X-Panel-Ingress`, rechazo de origen hermano y CSRF inválido. Cookie `__Host-admicash_panel` Secure, HttpOnly, Strict, sin Domain y respuesta privada sin caché. | Falla una negativa, el ingreso o la separación de cookies. | Cerrar el ingreso central, revocar sesiones afectadas y volver a las reglas validadas. |
| Titular y recuperación · Titular y custodio | [Identidad y pérdida de dispositivo](../SEGURIDAD.md#identidad-del-dueño-de-admicash), PANEL-001 | Verificación privada, claves separadas y custodiadas fuera de copias, reloj sincronizado, TOTP nuevo, reservas de uso único, reinscripción y revocación de sesiones comprobadas. Procedimiento de pérdida total autorizado. | Sin recuperación comprobada o sin control del custodio. | Bloquear el mismo titular, revocar accesos y abrir incidente privado. Conservar UUID e historial. |
| Alta y privilegios · Operaciones y seguridad | [Límites del procesador](../ALTAS_PLATAFORMA.md), M53 | Contrato persistente y ejecutor real independiente. Probar permisos efectivos de SQL y del proveedor, denegar a la web DDL, creación de bases y roles, lanzamiento de tareas y acceso a secretos privilegiados. Separar migrador, aplicación y custodio, revisar `DEVELOPER_PASSWORD`. Confirmar propiedad y reintento por UUID tras corte. | Solo hay adaptadores de ensayo o permisos excesivos. | Detener nuevas tomas, mantener suspendida la reserva y conciliar los mismos recursos antes de reanudar. |
| Migraciones · Administración de bases | [Arquitectura](../ARQUITECTURA_MULTI_TENANT.md), MIG-001 a 003 | Inventario de control y de cada operativa, incluidas suspendidas y altas sin base. Probar instalación, actualización, fallo y reintento en copias aisladas. Conciliar versiones, extensiones autorizadas, datos, permisos y resolución por negocio. | La evidencia de control v3 y operativa v30 corresponde al laboratorio. Sigue pendiente la ruta productiva. | Parar el lote, revertir la transacción fallida, aislar el destino y volver a la versión compatible. Preservar historial. |
| Copia y restauración de `control_plane` · Responsable de continuidad | [Registro](../ARQUITECTURA_MULTI_TENANT.md#registro-de-control), PANEL-002 | Copia propia cifrada, versionada y verificada, retención y acceso probados. Restauración aislada sin tráfico, cotejo de titulares, inventario, planes, altas, casos y auditoría. Conciliar el punto de corte con las operativas y medir pérdida y tiempo frente a objetivos acordados. | Verificado en laboratorio. Falta ensayar el [procedimiento central](../RESPALDOS_S3.md#recuperación-independiente-de-control_plane) en destino. La copia por negocio no incluye control. | Mantener panel y altas cerrados, conservar origen y versiones, aislar la copia y evitar reutilizar sesiones antiguas. |
| Copia y restauración por negocio · Administración de bases | [Restauración de desarrollo](../RESPALDOS_S3.md#ensayo-aislado-de-restauración), BKP-001, [M23](#m23) | Por base, versión exacta, integridad, cifrado, retención y recuperación en destino independiente. Validar historial vigente, usuarios, cajas y saldos. Registrar disponibilidad de B antes, durante y después de recuperar A y medir tiempos y pérdida. | v29 y v30 verificadas en laboratorio. En AWS dev se recuperaron las copias v29 de ambos negocios con continuidad y limpieza. Falta comprobar en destino el cotejo del corte, la reapertura en 15 minutos, la pérdida máxima de 5 minutos y el control central. | Interrumpir el cambio de conexión, aislar la copia y conservar la base y el respaldo originales. |
| Invitación, caja y continuidad · Operaciones y propietario | [M54](#m54), [M49](#m49), [M51](#m51), M58 | Canal privado aprobado, acuse, rebote, caducidad, revocación, canje único y terminal física. Repetir aislamiento A/B, cupos, turno y renovación con condiciones aprobadas. Verificar invalidación de sesión anterior al reactivar cajero. | Entrega simulada, términos sin aprobar o sesión antigua reutilizable. | Suspender nuevas altas o reactivaciones afectadas. Consultar recibos antes de reintentar y preservar turnos y pendientes. |
| Soporte y auditoría · Responsable de soporte | [M56](#m56), SOP-001 | Verificar permisos, nota privada, denegaciones, correlaciones y auditoría sin texto sensible. Aprobar retención, casos inactivos, copias y eliminación o anonimización tras el plazo de consulta. | Exposición, historial incompleto, operación rotulada «otra» sin identificar o política pendiente. | Retirar permisos de soporte y cerrar su acceso. Preservar expedientes y eventos. |
| Alertas · Guardia de operaciones | [Fallos y recuperación](../ALTAS_PLATAFORMA.md#contrato-persistido-y-recuperación) | Probar umbrales y recepción por guardia para ingreso, errores, MFA, altas estancadas, auditoría, conexiones, fallos y antigüedad de copias. Anotar acuse, escalamiento y resolución sin datos privados. | Falta detección o respuesta ensayada. | Detener apertura, aislar el componente y restablecer la supervisión anterior. |
| Capacidad y costo · Titular y finanzas | [Presupuesto de conexiones](../ARQUITECTURA_MULTI_TENANT.md#presupuesto-de-conexiones), [rubros de desarrollo](../AWS-DEV.md#costos-aproximados) | Confirmar proyecto, región seleccionada, plan y límite de gasto. Aprobar estimado mensual y por alta con cómputo, red, bases, secretos, copias, registros y alertas. Verificar margen de conexiones y avisos de presupuesto. | Margen insuficiente, límite desconocido o falta de aprobación económica. | Frenar altas y expansión. Mantener POS, copias y registros necesarios. |
| Apagado independiente · Responsable de publicación | [M47](#m47), TENANT-001, PANEL-001 | Con dos POS operando, cerrar solo la ruta central, aplicar `PANEL_HABILITADO=false` en todas las réplicas, comprobar raíz, enlace profundo, acciones y sesión previa denegados. Verificar continuidad de ambas cajas, datos y auditoría. Ensayar vuelta controlada. | El apagado afecta al POS o queda una vía central abierta. | Mantener denegación en el ingreso y versión compatible con el panel apagado. No apagar el servicio compartido ni retirar el esquema. Reabrir solo con nueva autorización. |

La decisión final corresponde al titular con los responsables de cada fila.
Registrar por separado el resultado local, los módulos excluidos y el acta de
destino. Cualquier prueba ausente queda pendiente. Este procedimiento no
autoriza cambios de infraestructura, envíos, restauraciones ni publicación.
