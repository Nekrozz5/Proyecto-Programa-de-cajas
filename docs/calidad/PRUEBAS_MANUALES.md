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
| Catálogo con varias categorías y resultados de búsqueda. | Activar varias categorías, usar el buscador y confirmar una venta. | Listado y contadores se actualizan al filtrar. El [catálogo](../../app/caja/_components/CatalogoProductos.js) mantiene el estado local y ofrece controles explícitos para limpiarlo. |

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

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Turno de prueba, ancho de 360 px y carga demorada. | Pulsar Ctrl+Mayús+3 durante la carga y con el carrito vacío. Llegar a «Atajos de venta» con Tab y desactivarlos con Espacio. Probar Ctrl+Mayús+1 y reactivar la opción. | Durante la carga aparece el indicador. El carrito vacío impide abrir el cobro. La ayuda cabe en pantalla y al desactivar la opción los controles ordinarios siguen disponibles. |
| Un producto de prueba y atajos activos. | Buscar con Ctrl+Mayús+1, escribir, elegir con Enter y enfocar el carrito con Ctrl+Mayús+2 fuera de los campos. Introducir cantidad 0, probar Ctrl+Mayús+3 con el campo enfocado, luego validar con Enter. Corregir a 1 y reintentar. Probar las combinaciones desde el PIN y mientras un IME compone texto. | Los campos conservan el foco y su entrada. La cantidad inválida muestra el aviso y bloquea la apertura. La corrección permite abrir el cobro. |
| Carrito válido y foco fuera de campos de edición. | Mantener pulsado Ctrl+Mayús+3. Recorrer el cobro con Tab y Shift+Tab. Mantener Escape y comprobar el foco y la cantidad. Abrir otra capa con sus controles y probar Ctrl+Mayús+3. Ir al historial, volver, abrir con el atajo y confirmar una vez desde el botón. | Solo aparece un cobro, Escape devuelve el foco al origen y la cantidad queda intacta. Las otras capas mantienen sus controles. En el historial no se abre el cobro con el atajo. Al volver, el botón se acciona una sola vez y se emite un ticket. |
| Un producto con opciones. | Abrir el selector desde la tarjeta con Enter, probar Ctrl+Mayús+3 y pulsar Escape. | El selector conserva prioridad hasta cancelar. Escape devuelve el foco a la tarjeta y el carrito mantiene sus cantidades. |
| Captura de barras integrada en una revisión posterior. | Mantener activa la captura, enviar una etiqueta con ceros iniciales y sufijo Enter. Probar cada combinación con el campo de captura enfocado o con la captura global activa. Repetir con la opción «Atajos de venta» apagada. | La captura recibe toda la secuencia y el terminador. Se agrega una unidad por lectura válida y el menú de cobro permanece cerrado. |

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
### M33 · Propinas voluntarias y custodia por turno

Usa un negocio sintético v19 con fondo de Bs 100, recibos internos y tres personas activas. Abre el POS como cajero y Arqueos como administrador en sesiones separadas. Simula las entregas, sin transferencias reales.

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| VENTA-010. Turno nuevo, 360 px de ancho. | Con Tab y Enter abre **Ver propinas**. Interrumpe la consulta y reintenta. Prepara una venta de Bs 40. Prueba Bs 0,001 y después Bs 5. Cambia de medio tras confirmar y cancela con Escape. | Se ven carga, error y turno vacío. Los controles son accesibles sin desplazamiento horizontal. Se rechaza la fracción y se exige volver a confirmar. Al abrir de nuevo la propina está en cero. |
| Mismo carrito. | Confirma Bs 5 de propina en efectivo, recibe Bs 50 y simula pérdida de la respuesta tras el registro. Usa **Recuperar resultado**. Actualiza el turno. | Una venta de Bs 40, una propina de Bs 5 con receptor, total Bs 45 y vuelto Bs 5. Solo Bs 40 en pagos comerciales. |
| Propina pendiente. | Selecciona a las tres personas en orden inverso. Confirma el pago y pierde la respuesta después de registrar. Pulsa **Reintentar operación**. Intenta anular la venta antes de compensar. Luego compensa con motivo. | Un pago con cuotas de Bs 1,67, 1,67 y 1,66 por ID ascendente. Anulación rechazada. La compensación conserva la liquidación, agrega tres cuotas negativas y restituye Bs 5 a custodia. |
| Venta compensada vigente. | Cobra Bs 30 en efectivo sin propina y Bs 30 en mixto a medias con Bs 3,25 de propina QR. Cierra con Bs 190 y Bs 18,25 QR. Liquida ambas propinas después del cierre y actualiza. | Tres ventas por Bs 100, dos propinas y diferencias cero. Custodia al cierre de Bs 5 y Bs 3,25 QR. Custodia actual cero. El arqueo guardado se conserva. |
| Turno reabierto por administración. | Compensa la liquidación de Bs 5 con motivo y anula la primera venta con motivo válido. Actualiza y vuelve a cerrar. | La propina anulada conserva su historial. Quedan Bs 60 de productos, Bs 145 esperados en efectivo y Bs 15 en QR. |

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

Usa dos negocios sintéticos con v26. Ejecuta la preparación y el productor del [recorrido de anomalías](../../tests/e2e/anomalias.spec.js) con mínimo de tres anulaciones, descuento mínimo del 20 % y cuatro ventas comparables. La hora de la muestra va de 06:00 a 07:00 de Bolivia.

1. Con dos anulaciones y tres ventas comparables, abre Avisos con Tab y Enter a 320 px. La lista queda vacía. Añade la tercera anulación y la cuarta venta comparable. Actualiza y verifica dos avisos. Agrega la cuarta anulación y recalcula. Los mismos ID y la evidencia de apertura se conservan.
2. Abre ambos detalles por teclado. Revisa el periodo, el valor observado, el umbral y la base. En la muestra de Bs 10,00, el descuento de Bs 1,99 queda fuera y los de Bs 2,00 y Bs 2,01 aparecen. Despliega las operaciones y comprueba los ID separados de vendedor, ejecutor y aprobador. Consulta el historial en Arqueos desde el enlace y comprueba el movimiento anulado. Escape debe devolver el foco al indicador al cerrar la bandeja.
3. Retén e interrumpe una consulta del centro. Comprueba carga, error y Reintentar. Envía un motivo de dos caracteres y verifica el rechazo. Interrumpe el guardado de un motivo válido, comprueba que se conserve en el campo y vuelve a pulsar **Resolver aviso**.
4. Comprueba el descenso del contador activo. En Resueltos deben aparecer la evidencia de apertura, el motivo, el revisor y la fecha de resolución. Recalcula la hora y verifica que no se abra otro aviso. Cambia al segundo negocio y revisa su propia muestra, aunque tenga un ID local de aviso coincidente.
5. Abre el mismo aviso activo con dos revisores. Resuélvelo con el primero e intenta guardarlo desde el segundo con un motivo distinto. La bandeja debe informar que ya se resolvió. Al abrir Resueltos se conserva el motivo del primer revisor.

<a id="m46"></a>
### M46 · Reporte diario con reloj y transporte simulados

1. En el negocio sintético BR, prepara una venta histórica de Bs 30 con Bs 12 en efectivo y Bs 18 por QR en el día cerrado `2026-01-01`. Prepara dos destinatarios activos y verificados y uno pendiente. Abre **Configuración → Servidor SMTP y Notificaciones → Reporte diario por correo** como propietario.
2. Consulta `2025-12-31` para ver cero y ningún reporte generado. Introduce `2099-12-31` para comprobar el rechazo y vuelve al `2026-01-01`. Comprueba carga y ausencia de datos previos mientras esperas. Interrumpe la consulta y recupera la vista con **Reintentar consulta**. Coteja un ticket, un turno y los tres importes con el cobro. A 360 px usa Tab y Enter para consultar y el teclado para activar el diario. Comprueba que puedas desplazarte dentro de la tabla de importes.
3. Activa el diario a las `00:01` de Bolivia. Con el reloj simulado, comprueba a las `00:00:59` que aún no genera. A las `00:01:00`, primero comprueba la programación en modo lectura y luego ejecuta el trabajo. Rechaza un buzón en el transporte simulado. El panel debe mostrar un aceptado y un fallo seguro. A los 29 segundos aún no hay reintento. A los 30 segundos solo se repite el buzón rechazado con el mismo `Message-ID`, y tras consultar de nuevo su contador pasa a dos.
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

En operación, un programador autorizado puede invocar `--ejecutar` cada minuto. El trabajo atiende ayer según la hora de cada negocio y recupera sus reintentos pendientes, incluidos los de días anteriores. Para recuperar un día omitido o revisar una corrección, indica negocio y fecha cerrada con `--revisar`. Ambos modos pueden enviar correo real y requieren un entorno autorizado. En el ensayo automatizado se usa el mismo procesador con reloj y transporte inyectados.

```bash
node scripts/reporte-diario.js --ejecutar
node scripts/reporte-diario.js --ejecutar negocio-prueba
node scripts/reporte-diario.js --revisar negocio-prueba 2026-01-01
```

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
