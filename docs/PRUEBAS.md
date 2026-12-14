# Checklist de Pruebas Funcionales y de Concurrencia

Lista de verificación manual para validar arranque, seguridad, control de caja, stock atómico, arqueo ciego, recetas, modificadores, combos, régimen fiscal, pagos mixtos, Kardex único de insumos, anulaciones, multicaja, reportes y notificaciones.

La migración v12 y el adaptador Factura.bo están en el checkout; su simulación local no acredita emisión fiscal real. Consulta [Contabilidad D v12](CONTABILIDAD_D_V12.md) para las verificaciones pendientes con SIAT piloto. Las pruebas con proveedor requieren una clave propia de cada colaborador según [Colaboración](COLABORACION.md).

## Facturación externa v12: casos pendientes de cierre

- [ ] Sin credencial propia o con proveedor deshabilitado, la venta conserva su solicitud `pendiente` y no envía tráfico a Factura.bo.
- [ ] En sandbox `mock` local, la solicitud queda `simulada` y el movimiento no recibe CUF ni número fiscal confirmado.
- [ ] Con una cuenta conectada al SIAT piloto, comprobar coincidencia del NIT, importe, ámbito, número, CUF y estado antes de marcar `emitida`.
- [ ] Probar timeout, 409, rechazo y reintento sin duplicar facturas; conciliar los estados `incierta` y `rechazada`.
- [ ] Verificar anulación fiscal y la separación respecto de la anulación interna; cerrar homologación de notas antes de habilitarlas.
- [ ] Aplicar v12 y restaurar respaldos en dos bases aisladas; luego verificar el alcance para cada negocio existente y nuevo.

## Suite automatizada sobre PostgreSQL

Configura `POSTGRES_TEST_URL` en `.env.local` con una base de mantenimiento
separada, por ejemplo `postgres`, y un rol con permiso `CREATEDB`. Las pruebas
crean y eliminan bases propias. `npm run test:postgres` falla antes de ejecutar
la suite si `POSTGRES_TEST_URL` falta, está vacía o contiene solo espacios.
Para E2E, instala Chromium con
`npx playwright install chromium`.

```bash
npm run test:all
```

El comando ejecuta `test:postgres` (migraciones, aprovisionamiento, identidad,
operación, reportes y aislamiento), `simular` (flujo comercial y auditoría) y
`test:e2e` (navegador y autenticación de dispositivos POS).
La v10 contable se prueba en dos bases operativas temporales. Es una corrección
general del POS: cada negocio existente debe recibir la misma migración y los
negocios nuevos deben recibirla al aprovisionarse.

## Verificaciones de calidad en GitHub Actions

El workflow [Quality](../.github/workflows/quality.yml) corre en pull requests,
pushes a `main` y ejecuciones manuales. Publica cuatro checks independientes.

| Check | Comando |
| --- | --- |
| Build | `npm run build` |
| PostgreSQL | `npm run test:postgres` |
| Simulación | `npm run simular` |
| E2E Chromium | `npm run test:e2e` |

Cada job de pruebas recibe su propio servicio PostgreSQL 16 desechable en el
runner. `POSTGRES_TEST_URL` apunta a la base de mantenimiento `postgres` en
`127.0.0.1`, con un puerto asignado al job y credenciales exclusivas del
contenedor de CI. Las suites crean bases temporales a partir de esa conexión.
E2E instala Chromium y sus dependencias antes de iniciar el fixture. Consulta el
resultado de cada check y su log para ver el resultado del comando o el fallo
de preparación. Los cuatro checks se pueden exigir en la protección de `main`.

---

## 1. Arranque y Migraciones
- [ ] Aprovisiona un tenant de pruebas, inicia `npm run dev` y abre su subdominio.
- [ ] Repite el aprovisionamiento y verifica que `schema_migrations` conserva una fila por versión. La migración 9 elimina las estructuras de inventario directo y lotes; aplícala solo sobre tenants de prueba ya recreados o resembrados.
- [ ] En dos bases operativas de prueba, comprueba que la v10 queda aplicada una sola vez en cada una, que `control_tenants.schema_version` coincide y que los registros de un negocio no aparecen en el otro. [Casos de v10](CONTABILIDAD_B_V10.md).

## 2. Seguridad y Sesión
- [ ] Inicia sesión con una clave correcta y luego con una incorrecta. Después de 5 fallos seguidos debe bloquear temporalmente por rate limiting.
- [ ] La cuenta `developer` no debe aparecer en la lista desplegable de usuarios, pero sí poder entrar escribiéndola manualmente.
- [ ] Como cajero (`user`), intenta acceder a `/admin` escribiendo la URL directamente: debe redirigir o denegar el acceso.
- [ ] Con las herramientas del navegador (`F12 → Network`), reenvía una petición manipulando `usuarioId` o `adminId` en el cuerpo. El servidor debe validar exclusivamente la cookie HttpOnly de sesión, impidiendo la suplantación de identidad.
- [ ] Cambiar la propia contraseña debe exigir obligatoriamente la clave actual.
- [ ] Intentar registrar una contraseña de menos de 8 caracteres para un usuario administrador debe ser rechazado.

## 3. Caja y Validaciones
- [ ] Abre una caja en una estación física e intenta abrirla nuevamente en la misma estación: debe rechazarlo.
- [ ] Egreso sin motivo, con monto `0` o negativo: debe ser rechazado.
- [ ] Venta con cantidad `0` o negativa: debe ser rechazada.
- [ ] Cierra la caja y luego intenta vender o registrar un egreso en ella: debe rechazarlo.
- [ ] Con la caja cerrada, entra como cajero y abre un nuevo turno: debe permitirlo y asignar un número de turno correlativo.

## 4. Stock y Concurrencia
- [ ] Registra una compra de un artículo de reventa por su presentación (p. ej. una caja de 24 unidades) y confirma que el saldo del insumo aumente en unidades base.
- [ ] Intenta vender más unidades de las disponibles: debe rechazarse por falta de stock.
- [ ] Vende el mismo artículo en dos líneas del carrito y confirma que la validación agrupe el consumo antes del descuento.
- [ ] Venta de dos productos donde el segundo no tiene stock suficiente: la transacción debe hacer rollback completo y no descontar el primero.
- [ ] Intenta vender la última unidad disponible desde dos pestañas: solo una venta debe completarse por el descuento atómico del insumo.

## 5. Efectivo, Cambio y Arqueo Ciego
- [ ] Venta de `25 Bs` recibiendo `50 Bs`: el cálculo reactivo debe indicar un cambio de `25 Bs`.
- [ ] Registrar un `ingreso_efectivo` (inyección de cambio/sencillo de `50 Bs`): debe incrementar el efectivo esperado en el cajón físico, sin sumar a las ventas ni a las ganancias operativas.
- [ ] Con fondo inicial de `100 Bs`, una venta en efectivo de `30 Bs`, otra por QR de `20 Bs`, un egreso de `10 Bs` y una inyección de cambio de `50 Bs`:
  - `Efectivo esperado = 100 + 30 + 50 − 10 = 170`
  - `QR esperado = 20`
- [ ] Al cerrar caja, el cajero realiza el conteo a ciegas (no ve el cálculo del sistema). Si ingresa `168`, el arqueo debe registrar una diferencia de `−2` (faltante).

## 6. Insumos, Recetas y Costo Promedio Ponderado
- [ ] Crea un insumo en kilogramos y asigna una receta en gramos a un producto; realiza una venta y comprueba el descuento exacto de la masa del insumo.
- [ ] Costo Promedio Ponderado (NIC 2): registra una compra de `10 kg` a `10 Bs/kg` y luego otra compra de `10 kg` a `20 Bs/kg`. El costo unitario del insumo debe quedar en `15 Bs/kg` y el costo calculado de las recetas vinculadas debe actualizarse en cascada.
- [ ] Intenta vender una cantidad que exceda la disponibilidad del insumo limitante: la venta debe ser rechazada sin alterar el inventario.
- [ ] Crea una reventa: debe quedar vinculada a un insumo mediante una receta 1:1; no debe existir una modalidad de producto con stock propio.

## 7. Anulación de Ventas (Prueba Crítica)
- [ ] Vende un producto con receta y toma nota del stock del insumo antes y después.
- [ ] Modifica la receta o compra el insumo a un precio distinto.
- [ ] Anula la venta documentando un motivo obligatorio: el stock debe reincorporarse exactamente en la proporción congelada al momento de la venta.
- [ ] Intentar anular sin motivo documentado o intentar anular un ticket previamente anulado debe ser bloqueado.
- [ ] Comprueba que los movimientos del ticket anulado no se computen en arqueos, totales de venta, ganancias ni gráficos.

## 8. Multicaja y Estaciones Físicas (`cajas_fisicas`)
- [ ] En `/admin`, crea una nueva estación de cobro (ej. "Caja 2 - Barra").
- [ ] Inicia sesión con dos cajeros en navegadores o perfiles distintos y abre un turno simultáneamente en la "Caja 1" y en la "Caja 2": ambas deben operar de forma independiente y en paralelo.
- [ ] En `/admin`, intenta desactivar una caja física que tiene un turno abierto en curso: el sistema debe impedirlo y mostrar una advertencia.
- [ ] Intenta desactivar la única caja física activa del establecimiento: el sistema debe bloquear la operación para garantizar que siempre exista al menos una estación disponible.

## 9. Reportes y Exportación Multiformato
- [ ] En `/admin`, ingresa a la sección de reportes y descarga el reporte en formato **Excel (`.xlsx`)**: verifica que contenga las 9 hojas contables completas con costos congelados, prorrateo de descuentos y Kardex detallado.
- [ ] En la auditoría de un turno específico, haz clic en **"Exportar PDF"**: verifica que el documento se genere correctamente con el resumen financiero, liquidación de impuestos (Débito IVA, IT, Crédito Fiscal) y tabla de movimientos.
- [ ] Descarga el reporte en formato **CSV** y confirma que se abra con la estructura de columnas esperada.
- [ ] Valida que los gráficos interactivos de Recharts en `/admin` (7 días, flujo por hora, top productos y métodos de pago) reflejen los datos reales de ventas sin incluir anulaciones.

## 10. Notificaciones Automáticas por Correo Electrónico

Ejecuta estos casos manuales desde un navegador contra un negocio de prueba en AWS, con un proveedor SMTP y buzones de prueba. Las credenciales de respaldo del contenedor (`SMTP_USER` y `SMTP_PASS`) y la clave de cifrado (`SMTP_ENCRYPTION_KEY`) deben venir de Secrets Manager o del mecanismo cloud aprobado. Usa `.env.local` solo si reproduces los casos en desarrollo local.

- [ ] **Envío de prueba.** Comprueba que el panel indique si hay credenciales y destinatarios verificados. Usa **Enviar Correo de Prueba** y confirma la recepción en el buzón de destino.
- [ ] **Cierre de caja y adjunto Excel.** Cierra un turno como cajero. Confirma que el arqueo quede guardado y que la pantalla responda sin esperar al envío SMTP. Comprueba que solo los destinatarios activos y verificados del negocio reciban el resumen HTML. Abre el adjunto `Reporte_Turno_<id>_<fecha>.xlsx` y coteja sus movimientos y totales con el turno cerrado.
- [ ] **Reenvío manual.** Desde el historial de turnos, reenvía el reporte de un turno cerrado y comprueba que el correo incluya el Excel de ese turno.
- [ ] **Credenciales inválidas.** Usa una contraseña de prueba rechazada por el proveedor. Comprueba que el envío de prueba muestre el fallo de autenticación y que un cierre se guarde aunque falle el envío. Revisa que el error y los registros no expongan la contraseña. Restaura las credenciales válidas y confirma la recepción al reenviar el reporte.
- [ ] **Tiempo de espera agotado (timeout).** Usa un servidor SMTP de prueba que acepte la conexión y retrase el saludo. Comprueba que el envío de prueba falle al agotarse el tiempo de espera y que el cierre se guarde sin esperar al correo. Revisa el error SMTP en los registros del contenedor. Restaura el servidor SMTP y verifica el reenvío del reporte.
- [ ] **Reinicio del contenedor.** Con una contraseña cifrada y destinatarios verificados guardados para el negocio, reemplaza la tarea ECS de prueba. Comprueba que la nueva tarea recibe la clave de cifrado desde el mecanismo cloud aprobado y que los destinatarios siguen verificados. Cierra otro turno y confirma que se recibe el Excel sin volver a cargar la configuración. Para un envío interrumpido durante el reemplazo, verifica que el turno siga cerrado y que el reporte pueda reenviarse desde el historial.

## 11. Blindaje Multi-Dispositivo y Operación en la Nube (AWS)
- [ ] **Cookies Adaptativas y Sincronización sin Caché:**
  - Conéctate por HTTPS en producción (AWS): la cookie de sesión debe adoptar `secure: true` automáticamente según `x-forwarded-proto` y permitir operar múltiples terminales en paralelo.
  - Comprueba que las respuestas de `/api/caja` incluyan encabezados `Cache-Control: no-store` para impedir que navegadores de distintas terminales almacenen estados de caja desactualizados.
- [ ] **Blindaje contra traducción automática:**
  - En Google Chrome, activa la traducción automática de páginas: comprueba que las directivas `notranslate` en `app/layout.js` eviten rupturas en el reconciliador del DOM de React en las pantallas de cobro y administración.

## 12. Grupos de Modificadores, Reemplazos y Complementos de Recetas (v7)
- [ ] **Configuración en Administrador (`/admin`):**
  - Crea un grupo de selección única obligatorio (ej. "Tipo de Leche") con una opción por defecto (Leche Entera) y opciones de reemplazo con recargo (ej. Leche de Almendras `+1.50 Bs`, reemplazando el insumo base).
  - Crea un grupo de selección múltiple opcional (ej. "Extras y Siropes") con opciones de adición de insumos (ej. Extra Shot Café `+3.00 Bs`, Sirope Vainilla `+2.00 Bs`) y opciones operativas (ej. "Sin Azúcar", "Tostado").
  - Asigna los grupos al producto con receta (ej. "Cappuccino Barista").
- [ ] **Venta y Selección Interactiva en Caja (`/caja`):**
  - Haz clic en el producto configurado: se debe desplegar el modal interactivo de personalización.
  - Verifica que no permita confirmar si no se ha completado la selección de grupos obligatorios.
  - Selecciona un reemplazo (Leche de Almendras) y un extra (Extra Shot): comprueba que el precio total de la línea en el carrito aumente reactivamente con los recargos correspondientes.
  - Completa el cobro y anota el stock de los insumos antes y después: verifica que el insumo base reemplazado **no** se descuente, que el insumo sustituto sí se descuente en la proporción exacta y que el insumo extra también se descuente.
- [ ] **Anulación y Rollback con Modificadores:**
  - Anula el ticket de la venta anterior: verifica que el sistema reintegre el insumo de reemplazo y el insumo extra según lo registrado en `detalle_movimientos_modificadores`, manteniendo el stock de la leche entera intacto.
- [ ] **Filtrado Multi-Categoría y Buscador en POS:**
  - En la vista de mostrador (`/caja`), prueba activar varias categorías simultáneamente o escribir en el buscador: comprueba que el listado de productos y los contadores se actualicen reactivamente y que el filtro se reinicie automáticamente tras registrar la venta.

## 13. Combos y Promociones con Descuento Atómico de Inventario y Límites (v8)
- [ ] **Creación de Combo:** En `/admin` (pestaña Combos), crea un combo que combine una receta y una reventa 1:1 (ej. "Combo Desayuno" = Cappuccino + Croissant vinculado a un insumo). Verifica que el costo del combo se calcule dinámicamente como la suma de los costos de sus componentes.
- [ ] **Modo con Límite de Unidades:** Configura un combo con límite máximo activo de 5 unidades. Realiza ventas y confirma que el contador regresivo disminuya y que, al llegar a 0, el combo se bloquee automáticamente en el POS impidiendo sobreventas.
- [ ] **Vigencia Temporal:** Configura una promoción con fecha de inicio futura: verifica que no aparezca habilitada en el POS hasta que se alcance dicha fecha.
- [ ] **Descomposición Atómica y Anulación:** Vende un combo y comprueba que se descuenten los insumos de todos los componentes. Al anular el ticket, verifica que el stock de los insumos y el contador de unidades restantes del combo se reintegren atómicamente.

## 14. Régimen tributario y respaldo fiscal local
- [ ] **Configuración Contable:** En `/admin` (pestaña Configuración), conmuta entre control interno sin emisión fiscal y Régimen General: comprueba que el primer modo impida registrar una venta como factura fiscal.
- [ ] **Datos de venta con respaldo fiscal en Régimen General:** En `/caja`, registra el tipo y número de documento del comprador (CI sin NIT cuando corresponda) y comprueba que el movimiento conserve el snapshot fiscal. La captura local no confirma emisión ante el SIN: la API del proveedor externo sigue pendiente.
- [ ] **Inmutabilidad de Snapshot:** Cambia las tasas de IVA o IT en la configuración del negocio. Consulta las ventas anteriores y confirma que sus importes de IVA e IT históricos permanezcan intactos.
- [ ] **Integridad v10:** En dos negocios de prueba, intenta modificar un importe o borrar un pago histórico: PostgreSQL debe rechazarlo. Comprueba los eventos de anulación, cierre y reapertura en `eventos_auditoria` y que los recibos internos usen una secuencia distinta de la numeración fiscal.
- [ ] **Validación de Permisos en Backend:** Intenta registrar respaldo fiscal con un cajero que tenga deshabilitado el permiso correspondiente (`habilita_respaldo_fiscal = 0` o `puede_registrar_respaldo_fiscal = 0`): el servidor debe rechazar la transacción.

## 15. Pagos Mixtos (Efectivo + QR) y Descuentos con Prorrateo de Centavos
- [ ] **Pago Mixto Exacto:** En `/caja`, selecciona método de pago Mixto en una comanda de `30 Bs`. Ingresa `10 Bs` en efectivo y `20 Bs` por QR: verifica que la transacción se complete y que `movimientos_pagos` registre ambas filas vinculadas al mismo movimiento.
- [ ] **Cambio sobre Porción en Efectivo:** En una comanda de `30 Bs` con `10 Bs` en efectivo y `20 Bs` en QR, ingresa un billete recibido de `50 Bs`: el sistema debe calcular el cambio de `40 Bs` (`50 - 10`), sin restar la porción cubierta por QR.
- [ ] **Descuento Comercial y Prorrateo de Centavos:** Aplica un descuento de `5 Bs` a un ticket con 3 productos de precios distintos. En la base de datos o en el libro Excel (hoja *Detalle Ventas (CMV)*), verifica que el descuento se haya distribuido proporcionalmente entre las líneas y que la suma de ingresos netos coincida al centavo con el total cobrado.

## 16. Kardex único y auditoría de integridad
- [ ] **Kardex de Insumos Métricos:** Revisa el Kardex de un insumo medido en mililitros o gramos (ej. Café en grano o Leche). Confirma que los costos unitarios preserven hasta 6 decimales sin truncamientos a 0.
- [ ] **Compras de Insumos con Respaldo Fiscal:** Registra una compra de insumos con proveedor, NIT y N° Factura: confirma que aparezca en el Kardex y sume al Crédito Fiscal IVA de la hoja *Resumen Contable* de Excel y del PDF.
- [ ] **Auditoría Matemática Automática:** En la consola o ejecutando `npm run seed`, verifica que `verificarIntegridadKardexInsumos()` reporte `integridadOk: true` con 0 descuadres.

## 17. Presentaciones y Vencimiento Informativo
- [ ] Define una presentación (p. ej. bote de café de 170 g), compra 1 presentación y confirma que el saldo aumente 170 g y el Kardex conserve el factor y nombre usados.
- [ ] Registra una merma de una presentación cerrada; confirma que el saldo disminuya en unidad base y que CPP no cambie.
- [ ] Cuenta envases cerrados enteros y sueltos; comprueba que el movimiento de ajuste guarde el desglose y el delta en unidad base.
- [ ] Declara vencimientos en compras sucesivas: con saldo previo positivo debe conservarse la fecha más próxima; con saldo previo cero debe tomar la fecha nueva. El radar informa fechas, sin selector de lote ni FEFO.

## 18. Datos de respaldo para RCV Compras
- [ ] **Registro de Compra de Mercadería con Datos RCV:** Registra una compra de insumo completando los campos fiscales de respaldo: N° Autorización / CUF, Código de Control y Tipo de Compra (ej. 1 = Compra estándar para mercado interno).
- [ ] **Persistencia en Kardex y Movimientos:** Comprueba en la base de datos o en la hoja de auditoría de compras que las columnas `nro_autorizacion_cuf`, `codigo_control` y `tipo_compra` se encuentren correctamente registradas.
- [ ] **Cálculo de Crédito Fiscal en Reportes:** Confirma que las compras con respaldo computen automáticamente el 13% de Crédito Fiscal IVA en la hoja *Resumen Contable* del libro Excel y en el reporte PDF de auditoría.

Las salidas actuales son borradores para revisión contable. La fase C debe validar campos obligatorios y conciliación antes de usar una exportación para la presentación oficial.

## 19. Delivery y Canales de Venta con Apps de Comida (v14)
- [ ] **Habilitación en Configuración del Negocio:** En `/admin/configuracion`, activa la bandera "Habilitar Apps de Comida y Delivery".
- [ ] **Venta por PedidosYa / Yango en POS:** En `/caja/pos`, realiza un cobro seleccionando el canal "PedidosYa" o "Yango": ingresa el número de pedido externo y los datos de entrega del cliente.
- [ ] **Métodos de Pago de Plataforma:** Verifica que el pago se registre en `movimientos_pagos` bajo el método correspondiente (`pedidos_ya` o `yango`) y no se compute en el arqueo físico de efectivo en el cajón.
- [ ] **Auditoría de Canales:** Revisa el historial de turnos y comprueba que las ventas por delivery reflejen claramente su canal, datos del cliente y referencia externa.

## 20. Configuración SMTP Dinámica y Verificación de Destinatarios (v15)
- [ ] **Configuración dinámica por negocio.** En `/admin/configuracion`, guarda los parámetros SMTP con una cuenta de prueba y comprueba que se apliquen al siguiente envío sin reiniciar el servidor ni afectar a otro negocio. Comprueba que el panel enmascare la contraseña y que se almacene cifrada.
- [ ] **Alta de destinatario.** Agrega una dirección y confirma que llega un código de cuatro cifras con una vigencia de 15 minutos.
- [ ] **Validación del Código Temporal:** En el modal de verificación, ingresa el código recibido. Verifica que el estado del destinatario cambie a "Verificado" y quede habilitado para recibir los reportes de turno.
- [ ] **Protección contra Intentos Inválidos:** Ingresa un código erróneo: comprueba que el sistema incremente el contador de intentos fallidos y rechace la activación.

## 21. Jerarquía de Roles y Propietario (v16-v17)
- [ ] **Identidad del Propietario:** Inicia sesión con la cuenta principal del negocio: verifica que en la barra de navegación se identifique con el rol "Propietario(a)".
- [ ] **Diferenciación de Permisos:** Comprueba que el usuario con rol `propietario` cuente con acceso total a todas las funciones contables, de configuración fiscal y activación del servicio de delivery.
- [ ] **Restricción de Perfil Developer:** Confirma que el perfil `developer` continúe protegido y no pueda ser creado ni modificado desde el formulario estándar de creación de usuarios de caja.

