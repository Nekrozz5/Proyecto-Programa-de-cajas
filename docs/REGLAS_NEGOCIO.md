# Reglas de negocio del POS

## Roles, configuración y turnos

- **Roles y Permisos:**
  - `user` (Cajero): Opera turnos de caja, ventas (efectivo/QR/mixto), egresos e ingresos de cambio con motivo obligatorio.
  - `admin` (Administrador): Gestiona catálogo (unitario/receta/combo/libre), compras con CPP, cajeros (`activo = 0`), configuración contable, anulaciones de ventas y reportes financieros.
  - `propietario`: Administra y audita el negocio; además puede configurar el negocio, proveedor fiscal, SMTP, destinatarios, delivery y cuentas de administradores. En interfaz figura como "Propietario(a)".
  - La configuración general, tanto en la acción como en las escrituras de la API, admite solo `propietario` y `developer`; la configuración contable admite también `admin` y la lectura de configuración sigue disponible para el POS.
  - `developer` (Oculto): Perfil técnico reservado para diagnóstico, mantenimiento y migraciones de datos. El aprovisionamiento genera una credencial propia por negocio y la muestra una sola vez.
- **Configuración Singleton (`configuracion_negocio`):** Registro único (`id = 1`) que gobierna nombre del local, régimen fiscal y banderas funcionales vigentes.
- **Cajas Físicas vs. Turnos Operativos:**
  - Separación entre estación física (`cajas_fisicas`) y turno de trabajo (`cajas`).
  - Mínimo 1 caja física activa requerida. No desactivar una caja física con turno abierto. Baja lógica (`activa = 0`). Soporte de turnos multicaja simultáneos.
- **Movimientos del turno:** registra ventas y movimientos de efectivo en turnos abiertos. Las porciones registradas como pagos y los importes de ingresos y egresos de efectivo son positivos.

## Ventas en espera

- **Poner en espera** guarda un borrador sin cobrar. El POS vacía el carrito cuando termina el guardado. El borrador no genera venta, pago, recibo, factura ni movimiento de inventario. Tampoco reserva existencias ni integra el arqueo.
- El navegador conserva en IndexedDB las referencias a productos y opciones, las cantidades, los precios de referencia, el descuento propuesto y los datos de identificación y control del borrador. El alias opcional se conserva en el almacenamiento local del sitio. El motivo del descuento, los datos del cliente y el formulario de pago se vuelven a introducir cuando corresponda.
- Para listar, guardar o recuperar se requiere conexión, el mismo origen y perfil del navegador, y el mismo negocio, terminal emparejada, cajero, estación y apertura de turno verificados. Se admiten hasta diez borradores activos en ese ámbito, contando los cobros en revisión. Las pestañas comparten los datos del sitio y solo una puede controlar el borrador recuperado.
- **Recuperar** revisa catálogo, precio, opciones, disponibilidad y descuento vigentes. El cajero debe aceptar la revisión antes de seguir. Si tiene otro carrito, puede cancelar o guardarlo antes de recuperar. Si vuelve a poner en espera un borrador recuperado, la última copia guardada conserva el mismo identificador.
- **Descartar** requiere confirmación individual del titular y retira el contenido del borrador. Para el cierre se resuelven o descartan los borradores de esa apertura. Un cobro incierto o datos locales del turno que no se pueden verificar bloquean el cierre. Si se reabre el turno, los borradores de la apertura anterior quedan fuera de la lista.
- Al iniciar el cobro de un borrador recuperado se vincula una clave de venta al intento. Si falta confirmación, la clave queda en revisión hasta conciliar el movimiento original o el ticket local correspondiente. Los intentos en revisión no admiten otra edición, descarte ni otro cobro.

Consulta los [pasos para recuperar un borrador o conciliar un cobro](VENTAS_OFFLINE.md#borradores-y-cobros-en-revisión).

## Ventas sin conexión

- Solo se encolan ventas. Cada clave identifica una venta del negocio, operador y turno originales. El servidor valida la sesión y los permisos vigentes. Reenviar un ticket confirmado recupera el movimiento sin duplicar pagos, inventario ni solicitud fiscal.
- Un cierre impide incorporar ventas nuevas a ese turno. El operador conserva el ticket para revisión y eventual reintento tras una reapertura autorizada. Si cambia el importe respecto al cobrado, la venta queda en revisión.
- El carrito, el comprobante local y la cola usan importes en Bs. Un reintento conserva la clave y los importes originales. El servidor contrasta el importe enviado con el recalculado a partir del catálogo antes de registrar una venta nueva.
- **Excepción de inventario.** Una venta offline ya cobrada puede dejar negativo el stock físico al sincronizarse. La venta en línea conserva el control de disponibilidad y los cupos de combos siguen vigentes en ambos casos. Solo `consumo_venta` descuenta unidades. El nuevo `ajuste_offline` identifica el conflicto con cantidad cero y la anulación repone el consumo una vez.

Consulta el [procedimiento de recuperación de tickets](VENTAS_OFFLINE.md#uso-y-recuperación).

## Arqueos y reaperturas

- **Arqueo Ciego e Inyecciones de Efectivo:**
  - Al cerrar turno, el cajero declara `efectivo_real` sin conocer el monto teórico.
  - Cálculo: `efectivo_esperado = monto_inicial + ventas_efectivo + inyecciones_de_cambio - egresos_efectivo`; en ventas mixtas, `ventas_efectivo` es la porción de la venta pagada en efectivo (`movimientos_pagos.monto`), no el efectivo recibido antes de entregar el vuelto. Los pagos de apps no ingresan al cajón.
  - Inyecciones de sencillo (`ingreso_efectivo`): incrementan efectivo físico esperado; no computan en ventas ni en utilidades.
  - Conciliación de QR (`qr_esperado`) desacoplada del cajón físico.
  - El cierre suma y resta centavos enteros a partir de pagos registrados en movimientos completados. El QR esperado descuenta los egresos QR. Un QR real omitido deja nulos el conteo y la diferencia. Declarar cero compara cero con el esperado. Un faltante o sobrante requiere observaciones.
  - El fondo y los conteos nuevos admiten cero. Aportes de cambio y egresos requieren importes positivos. El repositorio rechaza fracciones significativas de centavo. En históricos sin desglose, el resumen conserva el respaldo de cabecera y el cierre usa los pagos existentes. La política de conciliación para esos tickets sigue abierta.
- **Reaperturas Auditadas de Caja:**
  - `admin`, `propietario` y `developer` pueden reabrir un turno cerrado con motivo no vacío (o el motivo predeterminado si se omite), si la estación física y el operador titular no tienen otro turno abierto. La reapertura incrementa `veces_reabierta`, conserva en `historial_reaperturas` ejecutor, motivo y arqueo previo, y vuelve a abrir el turno.

## Inventario y catálogo

- **Inventario, Kardex y Costo Promedio Ponderado (NIC 2):**
  - `insumos.stock_actual` es el único saldo físico. La reventa se modela como producto de receta 1:1 con un insumo; también existen productos `libre`, recetas de varios insumos y combos.
  - Las compras de insumos recalculan el costo unitario ponderado y propagan en cascada a recetas y combos vinculados. `stock_seguridad` es el mínimo del insumo.
  - Las operaciones de inventario trabajan con hasta cuatro decimales para cantidades y factores, seis para precio unitario de compra y CPP, y dos para importes. Los envases se cuentan en enteros. Los cálculos redondean al resultado de su escala con empates alejados de cero y rechazan fracciones significativas fuera de escala en las entradas que validan.
  - El CPP pondera existencias positivas y la compra entrante. Con saldo previo cero o negativo usa el costo de entrada. El saldo físico conserva su signo y la compra congela el saldo previo en `stock_antes`.
  - El vencimiento es informativo: `insumos.fecha_vencimiento` conserva la fecha más próxima declarada al comprar con saldo, o la nueva fecha al comprar sin saldo. No hay lotes ni salida FEFO.
  - `detalle_movimientos` congela `precio_unitario` y `costo_unitario` al momento exacto de la venta.
  - El Kardex físico único registra compras, ventas, mermas y anulaciones en `movimientos_insumos`, con `stock_resultante` y `costo_promedio_resultante`.
- **Combos y Promociones:**
  - Descomposición atómica de stock: descuenta insumos de las recetas de sus componentes, incluida la reventa 1:1, agrupando ingredientes compartidos.
  - Disponibilidad en POS: mínimo entre stock físico disponible y `limite_unidades_restante`.
  - Anulaciones atómicas: restituyen stock y reingresan unidades al cupo del combo.
- **Grupos de Modificadores y Sustitución de Insumos:**
  - En un reemplazo de receta (`insumo_reemplazado_id`), retira del consumo de la línea el insumo reemplazado y agrega el sustituto. Usa la cantidad configurada en la opción cuando es positiva y, en los demás casos, la cantidad del insumo retirado. Calcula el costo de la receta con el consumo resultante y aplica los descuentos de stock en la misma transacción de venta.
  - Adicionales y variantes operativas congelan costo y precio adicional en `detalle_movimientos_modificadores`.
  - El costo unitario de producto, de componente y el delta de modificador se congelan a cuatro decimales. El combo valora los ingredientes de sus componentes. El consumo físico reúne cantidades de todo el ticket por insumo y redondea una vez a cuatro decimales. Un consumo positivo que redondea a cero se rechaza. El Kardex valora cada insumo y la anulación reutiliza la cantidad y el valor del asiento original cuando están disponibles.

## Pagos, importes y anulaciones

- **Cálculo Financiero y Prorrateo de Descuentos:**
  - Para `user` (cajero), el descuento máximo es 15 % del subtotal bruto, redondeado al centavo más cercano con empates alejados de cero. Los roles administrativos pueden superar el 15 % si dejan un neto de al menos un centavo.
  - `Ventas Totales = SUM(monto)` de ventas completadas.
  - El CMV suma los costos de tickets completados. Cada ticket suma los productos de cantidad por costo unitario congelado y redondea una vez a centavos. El detalle y la rentabilidad asignan esos centavos desde el piso de cada costo de línea, por resto descendente y `detalle_id` ascendente en empate. Dos líneas de Bs 0,004 en un ticket reciben Bs 0,01 y Bs 0,00. Si pertenecen a dos tickets, ambos costos redondean a cero.
  - `Ganancia Bruta = Ventas Totales - CMV`.
  - `Flujo Neto = Ganancia Bruta - Egresos`. El resultado operativo estimado resta solo gastos operativos. El flujo neto de caja suma los aportes a las ventas y resta egresos.
  - El turno y Excel reparten el descuento de cada ticket en centavos enteros, en proporción al subtotal bruto de cada línea. Asignan primero la parte entera de cada cuota y distribuyen los centavos pendientes por resto de mayor a menor, uno por línea. En empate tiene prioridad el `detalle_id` numérico ascendente. El descuento de cada línea queda entre cero y su subtotal. En un ticket conciliable, la suma de descuentos coincide con la cabecera y los ingresos netos suman el neto cobrado.
  - Para cuatro líneas de Bs 10, 10, 10 y 5, en orden ascendente de `detalle_id`, un descuento de Bs 0,02 deja netos de Bs 9,99, 9,99, 10,00 y 5,00. La anulación sigue visible en el detalle de Excel con su estado y queda fuera de las ventas completadas y de la rentabilidad por producto.
  - Al regenerar informes de cualquier fecha, el reparto de descuentos puede cambiar el ingreso atribuido a cada producto. La liquidación del CMV por ticket puede cambiar el costo, el margen y el flujo del turno. La lectura usa las cantidades y los costos congelados, incluido un costo cero. Si los importes o identificadores impiden conciliar el descuento, se conserva la cabecera y el CMV global del ticket, se excluyen sus líneas del desglose por producto y se registra un aviso en el servidor.
  - El carrito y el servidor agrupan por producto y opciones y liquidan cada línea al centavo, con empates alejados de cero. El servidor admite cantidades positivas de hasta cuatro decimales y la edición del carrito por teclado admite enteros. El modal requiere un motivo si hay descuento. El modal y el servidor exigen un neto positivo y, en mixto, dos porciones positivas cuya suma coincida con el neto. El vuelto se calcula sobre el efectivo. Si se declara un vuelto, debe coincidir con el calculado.
- **Anulación de ventas:** Solo `admin`, `propietario` o `developer` pueden anular una venta, con motivo de al menos tres caracteres; no se permite anular movimientos de un turno cerrado sin reabrirlo antes. La anulación restituye insumos, registra `reingreso_anulacion` en `movimientos_insumos`, repone el cupo de combos y guarda ejecutor, fecha y motivo.

## Recibos térmicos de caja

- El ticket es un **recibo interno sin valor fiscal**. La lectura usa la venta confirmada, sus líneas y sus pagos persistidos. Muestra las referencias del movimiento, la fecha de venta en hora de La Paz, identificadores de producto y modificadores guardados. Un histórico sin número de recibo se identifica por el movimiento. QR identifica el medio de pago y su importe. El recibo excluye datos de comprador, entrega, costos y campos fiscales.
- Se requiere conexión, sesión vigente y una venta completada de un turno abierto del mismo negocio. El cajero puede consultar sus propias ventas en su turno. Administrador y propietario pueden consultar ventas de turnos abiertos del negocio. El perfil técnico queda fuera. Aportes, egresos, ventas anuladas y registros que no concilian quedan sin ticket.
- En **Último Ticket**, **Imprimir** abre la vista previa de una venta nueva confirmada en línea. En el historial del turno, **Reimprimir** abre una **COPIA** con el mismo movimiento y los mismos importes. Los cobros recuperados por reintento y las ventas sincronizadas también se presentan como **COPIA**. Mientras la venta exista solo en el dispositivo, espera la confirmación sin repetir el cobro. Si está en revisión, sigue el [procedimiento de ventas sin conexión](VENTAS_OFFLINE.md#uso-y-recuperación).
- **Imprimir ahora** vuelve a consultar la venta y abre el diálogo por acción del operador. Si cambia el contenido, se muestra una vista actualizada para revisar. El intento de abrir el diálogo consume la condición de original en memoria. Tras cancelar o si el diálogo falla, usa **Preparar copia** o vuelve al historial. Si el navegador omite el aviso de fin del diálogo, usa **Cerrar vista previa** y vuelve a abrir el ticket. Consultar o imprimir no vuelve a registrar el cobro, descontar inventario ni emitir una factura.
- **Papel** ajusta el contenido a 58 u 80 mm. El tamaño de hoja, la escala, el área imprimible y el corte dependen del navegador, el controlador y el equipo. El aviso de fin de diálogo solo acredita que el diálogo terminó. Confirma la salida en papel por equipo con el [procedimiento de prueba](calidad/PRUEBAS_MANUALES.md#m25). Si el equipo falta, continúa registrando ventas y recupera el recibo como copia mientras el turno siga abierto.

## Fiscalidad

- **Snapshot Fiscal Inmutable:**
  - Cada venta/egreso congela alícuotas y montos de impuestos en `movimientos` (`regimen_tributario`, `iva_porcentaje`, `it_porcentaje`, `iva_monto`, `it_monto`).
  - Régimen `simplificado_control_interno`: alícuotas en 0; prohíbe emisión de factura.
  - Régimen `regimen_general`: cálculo de IVA Débito/Crédito e IT configurable sobre todas las ventas o solo facturadas.
- **Integridad contable y solicitudes fiscales:** El esquema común de cada negocio incorpora auditoría de anulación, cierre, reapertura, configuración y confirmación fiscal, protección de registros históricos, recibos internos y datos fiscales básicos. Las solicitudes, intentos y ajustes fiscales usan un adaptador Factura.bo. La confirmación requiere ámbito, número y CUF del emisor. Para operación y estado, consulta [Contabilidad B v10 y v11](CONTABILIDAD_B_V10.md) y [Contabilidad D v12](CONTABILIDAD_D_V12.md). La exportación RCV Compras requiere revisión y conciliación antes de su uso fiscal.

## Canales de venta y notificaciones

- **Ventas de mostrador y envíos por mototaxi**
  - El POS registra `local` para el mostrador y ofrece `mototaxi` cuando el servicio de envíos está habilitado para el negocio (`habilita_delivery`). Ambos admiten efectivo, QR y mixto.
  - Para mototaxi, el nombre del cliente, la dirección y el teléfono son campos de texto opcionales. El servidor guarda los valores informados sin espacios en los extremos. Las ventas locales guardan el canal sin datos de entrega ni referencia externa.
  - Cada cobro se concilia según su medio de pago. Anular un envío conserva su canal y sus datos en el historial, restituye inventario y excluye sus pagos del cierre.
  - `pedidos_ya` y `yango` son canales y métodos de pago reservados. Sus controles están ocultos y el modelo conserva sus pagos de plataforma separados de efectivo y QR.
- **Alertas por Correo SMTP:**
  - El reporte con Excel adjunto se envía solo a destinatarios activos y verificados del negocio. Consulta el [flujo de notificaciones de cierre](ARQUITECTURA.md#notificaciones-de-cierre).
