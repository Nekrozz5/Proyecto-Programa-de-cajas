# PedidosYa en el POS

**En pausa hasta revisar las respuestas al cuestionario.** El servidor bloquea nuevas ventas de PedidosYa. El flujo descrito a continuación es una propuesta pendiente de validación.

**Regla confirmada para el negocio piloto.** Siempre cobra PedidosYa o su repartidor, incluso cuando el cliente paga fuera de la aplicación. El cajero solo confirma la entrega. El canal sigue oculto y el resto del flujo está en revisión.

**Pendiente de verificar.** Qué código e importes ve el local al recibir el pedido y qué precios publica en la plataforma. Las listas semanales permiten contrastar importes, pero carecen de los productos y cantidades necesarios para reconstruir las recetas consumidas.

## 1. Qué ve el cajero

1. **Al aceptar en PedidosYa**, abrir el pedido en el POS con la sucursal del turno, la referencia visible, productos, extras y cantidades. Guardarlo en preparación permite atender otras ventas. El borrador no suma ventas ni descuenta stock.
2. **Al entregar al repartidor**, pulsar **Confirmar entrega**. Registrar una sola venta con pago de plataforma, sin pedir efectivo recibido, cambio ni referencia QR. Descontar una sola vez la receta y los envases configurados. Ante un reintento, recuperar la misma confirmación.
3. **Al cerrar el turno**, separar cantidad e importe de ventas de PedidosYa de lo esperado en efectivo y QR. Si quedan pedidos en preparación, mostrarlos para entregarlos al siguiente turno o resolverlos con motivo. Registrar la venta en el turno de entrega y conservar quién la inició.

El servidor debe aplicar la regla de cobro del negocio aunque el cliente envíe otro medio de pago. Si el Excel indica que cobró el local, mostrar una excepción a administración y dejar ese cruce pendiente. El archivo no modifica el arqueo.

### Referencia visible y número del Excel

La [guía de entrega de PedidosYa](https://academia.pedidosya.com/lecciones/pedidos-completos-y-correctos/) pide verificar el número con el repartidor. Queda por comprobar si ese número coincide con los diez dígitos observados en las listas. Comparar una comanda y su fila semanal, con los datos personales ocultos.

Conservar como texto la referencia de la comanda, incluidos los ceros iniciales. Guardar aparte el número externo verificado. Si solo hay código corto, permitir el despacho y dejar el vínculo pendiente. No deducirlo de los últimos dígitos, la fecha ni el importe. En la muestra hubo dos pedidos del mismo día con igual neto y distinto cargo por servicio.

### Precios y promociones propuestos

Usar el catálogo y las recetas existentes. Administración puede copiar los precios de mostrador al preparar el menú de PedidosYa, ajustar varios por porcentaje y editar excepciones por producto o extra. Revisar el resultado contra el menú publicado antes de habilitarlo. Un cambio posterior en mostrador no altera los precios confirmados del canal ni las ventas anteriores.

El cajero compara el importe de productos con la comanda cuando esté disponible. Separar el precio de menú, los descuentos del local, los de plataforma y el neto. Si falta el desglose, guardar el importe observado y la diferencia para revisión. No atribuir la diferencia automáticamente al negocio ni pedir al cajero que calcule comisiones.

**Cancelaciones.** Antes de preparar, cancelar el borrador sin consumo. Si hubo preparación o entrega, documentar el destino de los insumos. Si ya se descontaron, evitar una segunda salida y reponer solo lo recuperado. Si no hubo venta y se perdió producto, registrar la merma. Vincular la compensación al pedido aun si está ausente de la lista de ventas. Un reintegro por cancelación no genera otro ticket.

## 2. Qué hace administración cada semana

En **PedidosYa → Liquidaciones**, elegir negocio y sucursal autorizados. Cargar los documentos en una vista previa privada. Para una primera versión se puede importar el Excel y transcribir los rubros de los PDF con comprobación de sumas antes de confirmar.

| Fuente | Para qué sirve | Qué hacer si falta |
| --- | --- | --- |
| Excel, hoja Lista de Pedidos | Cruzar referencias, cobrador, ventas, descuentos, base, comisión y Plus | Con ventas, dejar pendiente el detalle. Con ventas cero, admitir gastos semanales |
| Excel, hoja opcional Reintegros | Identificar cancelaciones, entrega al repartidor e importe neto | Revisar el concepto del estado. Un reintegro promocional también puede venir de la lista |
| Estado de cuenta | Establecer período, rubros con signo, total y fecha prevista de pago o vencimiento | Mantener el saldo como estimación |
| Factura emitida por PedidosYa | Respaldar y cotejar cargos de servicio con su descuento comercial | Marcar respaldo pendiente sin impedir el cruce de ventas |
| Movimiento bancario o estado posterior | Confirmar el cobro, pago o compensación | Mantener el saldo abierto |

### Cruce por pedido

- Identificar cada pedido por negocio, sucursal vinculada a la plataforma, canal y número externo. Impedir duplicados concurrentes. Una segunda carga idéntica recupera el resultado y una versión distinta exige revisión con historial. Si falta el número, sugerir candidatos por fecha e importe sin unirlos automáticamente.
- Comparar por separado bruto, descuentos por responsable, neto, envío, cobrador e importe cobrado por el local. Mostrar coincidencias, solo en POS, solo en plataforma, duplicados y diferencias en centavos. El estado vacío en una fila requiere conservar el dato como desconocido.
- Importar base comisionable, tasa e importe del servicio por pedido. La tasa observada en una muestra no determina el contrato. Usar la tasa configurada por negocio y vigencia solo para estimar. Conservar el importe informado y marcar discrepancias. Plus es un cargo aparte.
- Evitar que el cruce cree ventas, vuelva a descontar inventario, reabra turnos o emita documentos fiscales. Resolver diferencias con responsable, motivo y vínculo al original.
- Leer el formato real del libro y sus encabezados. Se observaron archivos XLSX con extensión `.xls`, fechas día/mes/año, porcentajes en texto e importes PDF con coma decimal y también con punto decimal. Rechazar archivos vacíos, encabezados desconocidos e importes ambiguos. Conservar solo documentos privados con acceso restringido al negocio correspondiente.

### Cruce del estado de cuenta

Partir de las ventas netas y sumar una sola vez cada rubro del resumen con su signo. Incluir envíos a cargo del local, servicios, cargos operativos, publicidad, reintegros, ajustes, impuestos y ventas ya cobradas por el local. Verificar el subtotal y después el total declarado. Si figura crédito u otro concepto sin ejemplo, exigir desglose antes de cerrar. El detalle explica el resumen y no se suma otra vez.

Usar centavos enteros de BOB. Separar el descuento comercial bruto del reintegro neto. Comparar la factura con los cargos respaldados y sus ajustes. Evitar descontar de nuevo la factura, el IVA ya incluido o el descuento de una promoción. Los reintegros por cancelación se revisan aparte. El importe a depositar tampoco equivale a la ganancia del negocio.

### Cobro y cierre

El panel distingue tres importes. **Ventas del turno** suma pedidos entregados. **Liquidación prevista** estima los conceptos conocidos con la tarifa vigente y señala qué cargos faltan. **Saldo pendiente** usa el total del estado confirmado menos los abonos o compensaciones aplicados. Conservar la estimación para explicar diferencias. No sumar estimación y liquidación del mismo período.

- **Saldo positivo.** Queda por cobrar hasta vincular los abonos reales. La fecha anunciada es de procesamiento. Registrar fecha, monto y referencia bancaria, conservando el pendiente en pagos parciales.
- **Saldo negativo.** Queda por pagar incluso si no hubo ventas. Vincular un pago o su compensación en otro estado. Un saldo ya cancelado no se vuelve a deducir.
- **Saldo cero.** El período puede quedar sin movimiento bancario si los conceptos cuadran.
- Mostrar por separado el estado del cruce de pedidos, el respaldo de la factura y el saldo bancario. Impedir una segunda aplicación del mismo abono. El depósito cancela una cuenta por cobrar sin incrementar las ventas del día.

## 3. Encaje con el código actual

- [Cobro](../app/caja/_components/ModalCobro.js) oculta los controles y admite referencia opcional. Proponer habilitación independiente por plataforma y negocio, validación de la referencia visible y confirmación de entrega sin selector de pago. Mantener Yango separado.
- [Ventas](../server/repositories/ventas.repo.js) conserva canal y referencia. La cabecera representa el pago de plataforma como `qr` por la [restricción del esquema](../database/migraciones-tenant.js). El detalle `movimientos_pagos` sí admite `pedidos_ya`. Revisar el vínculo entre canal y cobrador y las lecturas de cabecera antes de activar el botón.
- [Cierres](../server/repositories/cajas.repo.js) y [resumen diario](../server/repositories/diario.repo.js) ya distinguen la plataforma. Verificar también reintentos, anulaciones, devoluciones y [reportes](../server/repositories/reportes.repo.js) para evitar que un cobro de la plataforma aparezca como QR local.
- Antes del piloto, contrastar la referencia visible en cocina, la tarifa y precios pactados y el tratamiento de descuentos. Validar con comprobantes bancarios y un ejemplo de deuda arrastrada. La muestra de un negocio no fija condiciones para los demás.

## 4. Criterios del piloto

| Caso de prueba | Resultado esperado |
| --- | --- |
| Pago fuera de la aplicación cobrado por PedidosYa | Solo cuenta por cobrar, sin efectivo ni QR local |
| Archivo indica cobro local en el negocio piloto | Diferencia pendiente y arqueo intacto |
| Dos pedidos del mismo día con el mismo total y sin número verificado | Ambos quedan pendientes hasta identificar cada referencia |
| Pedido aceptado en un turno y entregado en otro | Una venta y un consumo al entregar, con trazabilidad del turno de origen |
| Promoción de plataforma con base distinta del neto | Comisión sobre la base informada y reintegro separado |
| Cancelación después de entregar | Una sola salida física y compensación identificable |
| Publicidad sin ventas | Saldo por pagar, compensable una vez |
| Reimportación, corrección o archivo incompleto | Sin duplicar pedidos, cargos ni stock. Diferencias visibles |
| Dos sucursales y mismo número externo | Cruces independientes y acceso limitado al ámbito autorizado |

Ver también el [glosario](../GLOSSARY.md) y las [funciones reservadas](FUNCIONES_OCULTAS_Y_RESERVADAS.md).
