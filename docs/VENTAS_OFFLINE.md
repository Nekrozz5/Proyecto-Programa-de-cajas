# Conexión obligatoria en el POS en la nube

## Uso y recuperación

**Sin conexión, detén la atención en el sistema.** Espera a que desaparezca el aviso o pulsa **Comprobar conexión**. Reconectar actualiza los datos de caja y no envía ventas. El POS solo confirma un cobro cuando el servidor devuelve el movimiento y la clave correspondientes.

| Situación | Qué hacer |
| --- | --- |
| Se perdió la conexión antes de confirmar | Espera a que se habilite la caja. Revisa el carrito y los importes antes de confirmar. |
| Ya pulsaste Confirmar y no sabes si se registró | Mantén abierta la pantalla. Evita pedir un segundo pago. Verifica el historial del turno desde otra sesión autorizada si es necesario. En el formulario original, **Reintentar con la misma clave** conserva los datos ya enviados. Si la primera solicitud no llegó al servidor, el reintento puede registrar la venta. |
| Se perdió la respuesta de un descuento supervisado, una mesa o un retiro | Usa **Recuperar resultado** en el diálogo original al volver la conexión. |
| Se cerró la página durante el cobro | Comprueba el movimiento, el medio de pago y el importe con Administración antes de operar otra vez. Abrir un nuevo cobro genera una clave distinta. |
| Se confirmó la venta y falta la impresión | Usa **Reimprimir** en el historial del turno. La copia no genera un pago. |

## Cambio de versión

Antes de actualizar, revisa cada terminal, navegador y perfil con la versión anterior conectada. Concilia cualquier ticket pendiente con el historial del negocio, el turno y los pagos efectivamente recibidos. Si hay diferencias, conserva el perfil y solicita revisión administrativa antes de cerrar o cambiar de versión.

La nueva versión no consulta, borra ni reenvía la cola antigua. Una terminal desactualizada que intente sincronizar recibirá un rechazo. Si el cambio ya se hizo con pendientes, conserva los datos del sitio, evita crear ventas duplicadas y solicita conciliación. Cambiar de sucursal o reabrir un turno no habilita la importación.

## Borradores y cobros en revisión

**Ventas en espera** guarda pedidos sin cobrar. Para usarlos se requiere conexión al servidor.

1. Con conexión y el turno abierto, pulsa **Poner en espera** y **Guardar en espera**. Comprueba que el carrito se vació y el contador aumentó. Si falla el guardado, conserva el carrito y reintenta desde el mismo diálogo.
2. Para continuar, abre **Ventas en espera**, elige **Recuperar**, revisa el total vigente y pulsa **Aceptar y recuperar** cuando esté disponible. Si el carrito está ocupado, puedes cancelar o usar **Guardar actual y continuar**. Si falta stock o cambió el precio, sigue la revisión en pantalla. Al cobrar, vuelve a completar el motivo del descuento y los datos de pago que correspondan.
3. Vuelve al mismo sitio, perfil, terminal emparejada, negocio, cajero, estación y apertura de turno. Una recarga conserva la última copia confirmada. Si otra pestaña controla el borrador, resuélvelo allí o espera que venza su control si se interrumpió. Las ediciones de un carrito recuperado quedan guardadas al volver a ponerlo en espera. Borrar los datos del sitio, cambiar de perfil o perder el dispositivo puede dejar los datos fuera de alcance. Conserva el perfil original para recuperar los borradores.
4. Si el cliente todavía no pagó y abandona la compra, elige **Descartar** y **Confirmar descarte**. Cancelar preserva el borrador. Antes del arqueo, resuelve los borradores de esa apertura uno por uno. Si el POS avisa de datos de espera sin verificar, conserva el almacenamiento y solicita revisión.

Si falta una confirmación, utiliza **Dejar en revisión** cuando aparezca. Conserva la clave y vuelve al mismo perfil. El POS contrasta el movimiento con el servidor. Si sigue en revisión, entrega la clave a Administración. La ausencia del movimiento en una consulta aislada no acredita un rechazo.

El vínculo `pos-espera-origen:<id>` en el almacenamiento local conserva el ámbito del borrador antes de su alta en IndexedDB. Se verifica en cada recuperación y edición. En sede única, el formato anterior sigue requiriendo la coincidencia de terminal, operador, estación, turno y apertura. Una sede numerada exige además el vínculo explícito. Ante una discrepancia, conserva ambos almacenes y solicita revisión.

## Inventario y migraciones

Las ventas nuevas requieren stock suficiente. Se conservan los registros históricos de las migraciones v13 y v14 con sus fechas, origen y ajustes de inventario. No se crea un ajuste por falta de conexión. Los tickets previos con origen local ya confirmado solo admiten copia. Esta retirada no requiere modificar el esquema de los negocios.

## Pruebas

Consulta [Pruebas del POS](PRUEBAS.md#interrupciones-de-conexión) para las instrucciones de aislamiento.

- [Chromium](../tests/e2e/conexion.spec.js) verifica cortes, servidor inaccesible con red disponible, pérdida de respuesta tras confirmar y conservación de un pendiente previo.
- [PostgreSQL](../tests/integration/postgres-conexion.test.js) verifica rechazos y cobro único con pagos, consumo y solicitud fiscal.
- [Borradores](../tests/e2e/ventas-en-espera.spec.js) verifica que se preservan los pedidos sin cobrar y que la revisión exige un movimiento.
- [Tickets históricos](../tests/integration/postgres-tickets.test.js) comprueba la copia sin alterar el movimiento original.
