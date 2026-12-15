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
| Cuentas propias de cajero, administrador y perfil técnico. | Revisar el selector y acceder con el nombre técnico escrito. Como cajero, abrir `/admin`. En una operación autenticada de prueba, comprobar el contrato de identidad del servidor cuando el cuerpo declara otro ID de prueba. | El perfil técnico permanece oculto en el selector y acepta sus credenciales. El cajero queda fuera del panel. La operación usa la identidad de la cookie HttpOnly y los permisos de esa sesión. |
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
| Turno abierto, venta con receta y saldos iniciales anotados. | Cambiar la receta o el CPP después de vender. Intentar anular como cajero y como administrador con motivo de menos de tres caracteres. Anular con motivo válido y repetir. Comparar historial, reporte y arqueo. | Solo la anulación autorizada se registra. Restaura el consumo original una vez, deja ejecutor, fecha y motivo, y excluye el cobro de arqueos, ventas, ganancias y gráficos. |
| Turno cerrado con venta y administrador habilitado. | Intentar anular sin reabrir. Probar reapertura con la estación ocupada y con el titular ocupado en otra estación. Liberar ambos, reabrir con motivo y revisar la auditoría. | Se rechaza la anulación en turno cerrado y las dos reaperturas incompatibles. La reapertura válida conserva arqueo previo, ejecutor y motivo, y aumenta `veces_reabierta`. |

<a id="m08"></a>
### M08 · Multicaja

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Administrador y dos cajeros en perfiles distintos. | Crear «Caja 2 - Barra» en administración. Abrir turnos simultáneos en dos estaciones y operar en ambas. Intentar desactivar una estación ocupada. Tras cerrar, reducir a una estación activa e intentar desactivarla. | Los turnos registran sus propios movimientos. Se bloquea desactivar una estación ocupada o la última activa. |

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
| Ticket de tres precios distintos, subtotal Bs 40 y cuentas de cajero y administrador. | Aplicar Bs 5 de descuento, cotejar netos en el detalle del Excel y probar Bs 6 y Bs 6,01 como cajero, y más de Bs 6 y más del bruto como administrador. | Los descuentos reparten Bs 5 y los ingresos suman Bs 35. El cajero admite Bs 6 y rechaza Bs 6,01. El administrador admite más de Bs 6 sin superar el bruto. |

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
| Propietario, administrador y perfil técnico del negocio de prueba. | Revisar navegación del propietario y abrir configuración contable, fiscal y de delivery. Revisar los formularios normales de usuarios con los roles habilitados. | La barra muestra «Propietario(a)» y el propietario dispone de esas opciones. El formulario normal no permite crear ni modificar el perfil técnico. |

<a id="m24"></a>
### M24 · Recuperación offline

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Turno y sesión abiertos, dos terminales y datos de prueba. | Cobrar sin red en una terminal. Intentar cerrar allí, cerrar desde la otra terminal, reconectar la primera y revisar tickets locales. Reabrir el turno original con autorización y reintentar el ticket sin cambiar su contenido. | El guardado local se confirma antes de vaciar el carrito. El arqueo local se bloquea y el cierre remoto deja el ticket en revisión. Tras reabrir se confirma una vez con el movimiento y el turno originales, siguiendo la [guía de recuperación](../VENTAS_OFFLINE.md#uso-y-recuperación). |

## SMTP externo

Usa buzones de prueba y un proveedor SMTP de pruebas. Para un ensayo en un
entorno desplegado, configura `SMTP_USER`, `SMTP_PASS` y
`SMTP_ENCRYPTION_KEY` mediante el mecanismo cloud aprobado. En local pueden
venir de `.env.local`.

<a id="m10"></a>
### M10 · Envío, cierre y fallos SMTP

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Destinatarios activos y verificados, inactivos y pendientes, con buzones controlados. | Revisar estado de credenciales y destinatarios. Enviar correo de prueba, cerrar un turno y reenviar su informe desde historial. Abrir el HTML y `Reporte_Turno_<id>_<fecha>.xlsx`. | Llega el correo de prueba. El arqueo se guarda y la pantalla responde antes del envío. Solo destinatarios activos y verificados del negocio reciben el reporte del turno, cuyos movimientos y totales cuadran también en el reenvío. |
| Contraseña que el proveedor de prueba rechaza. | Probar el envío, cerrar el turno, revisar el error, corregir las credenciales y reenviar. | Se informa fallo de autenticación sin divulgar contraseña. El cierre queda guardado y el reenvío llega tras corregir el acceso. |
| Servidor de prueba que demora el saludo SMTP. | Probar envío y cierre durante el retraso. Revisar los registros del contenedor y reenviar tras recuperar el servidor. | El envío de prueba termina por timeout, el registro identifica el fallo SMTP y el cierre queda guardado antes de que termine el intento. Tras la recuperación llega el reporte reenviado. |

<a id="m20"></a>
### M20 · Configuración y destinatarios

| Precondiciones | Acciones | Resultado esperado |
| --- | --- | --- |
| Dos negocios y una cuenta SMTP de prueba. | Guardar parámetros en un negocio y enviar desde ambos sin reiniciar. Revisar la máscara en la UI y el formato persistido. | La nueva configuración se usa en el siguiente envío del negocio editado. El otro conserva su configuración. La UI enmascara la contraseña y la base guarda el cifrado. |
| Un destinatario nuevo con buzón controlado. | Darlo de alta. Probar un código erróneo, verificar el contador y usar un código válido. Repetir con otro destinatario después de 15 minutos. | El correo trae cuatro cifras. El intento erróneo incrementa el contador sin activar. El válido cambia el estado a «Verificado» y habilita reportes. El vencido se rechaza. |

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
| Entorno de ensayo autorizado con SMTP y destinatarios verificados. | Reemplazar la tarea de prueba durante un envío, comprobar el turno tras el reinicio, cerrar otro y reenviar desde historial si procede. | La tarea nueva puede descifrar la configuración, conserva destinatarios, envía el nuevo Excel y permite recuperar el informe interrumpido. Ambos cierres quedan guardados. |
| Dos copias aisladas de negocios con v11 y respaldos de prueba. | Aplicar v12 y las pendientes. Ensayar la recuperación de cada copia siguiendo [Contabilidad D](../CONTABILIDAD_D_V12.md#antes-de-aplicar-la-v12) y el [procedimiento de respaldos](../RESPALDOS_S3.md#ensayo-aislado-de-restauración). Comparar prefijo, versión, SHA-256, historial, conteos y datos representativos. | Se valida versión y objeto de cada negocio. La restauración recupera su versión y sus datos esperados sin intercambiar negocios. Se registra el alcance del despliegue pendiente por base. |

## Capacidades reservadas

Los criterios de reactivación de [marca, temas y apps de comida](../FUNCIONES_OCULTAS_Y_RESERVADAS.md)
pertenecen al trabajo de reactivación. La ocultación vigente de las apps se
revisa en [M19](#m19). Los casos de homologación de pagos mixtos fiscales, líneas
con modificadores y notas de crédito o débito se rigen por
[Contabilidad D](../CONTABILIDAD_D_V12.md#validación-pendiente-para-cerrar-la-tarjeta).
