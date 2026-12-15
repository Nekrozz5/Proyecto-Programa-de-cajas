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

## Ventas sin conexión

- Solo se encolan ventas. Cada clave identifica una venta del negocio, operador y turno originales. El servidor valida la sesión y los permisos vigentes. Reenviar un ticket confirmado recupera el movimiento sin duplicar pagos, inventario ni solicitud fiscal.
- Un cierre impide incorporar ventas nuevas a ese turno. El operador conserva el ticket para revisión y eventual reintento tras una reapertura autorizada. Si cambia el importe respecto al cobrado, la venta queda en revisión.
- **Excepción de inventario.** Una venta offline ya cobrada puede dejar negativo el stock físico al sincronizarse. La venta en línea conserva el control de disponibilidad y los cupos de combos siguen vigentes en ambos casos. Solo `consumo_venta` descuenta unidades. El nuevo `ajuste_offline` identifica el conflicto con cantidad cero y la anulación repone el consumo una vez.

Consulta el [procedimiento de recuperación de tickets](VENTAS_OFFLINE.md#uso-y-recuperación).

## Arqueos y reaperturas

- **Arqueo Ciego e Inyecciones de Efectivo:**
  - Al cerrar turno, el cajero declara `efectivo_real` sin conocer el monto teórico.
  - Cálculo: `efectivo_esperado = monto_inicial + ventas_efectivo + inyecciones_de_cambio - egresos_efectivo`; en ventas mixtas, `ventas_efectivo` es la porción de la venta pagada en efectivo (`movimientos_pagos.monto`), no el efectivo recibido antes de entregar el vuelto. Los pagos de apps no ingresan al cajón.
  - Inyecciones de sencillo (`ingreso_efectivo`): incrementan efectivo físico esperado; no computan en ventas ni en utilidades.
  - Conciliación de QR (`qr_esperado`) desacoplada del cajón físico.
- **Reaperturas Auditadas de Caja:**
  - `admin`, `propietario` y `developer` pueden reabrir un turno cerrado con motivo no vacío (o el motivo predeterminado si se omite), si la estación física y el operador titular no tienen otro turno abierto. La reapertura incrementa `veces_reabierta`, conserva en `historial_reaperturas` ejecutor, motivo y arqueo previo, y vuelve a abrir el turno.

## Inventario y catálogo

- **Inventario, Kardex y Costo Promedio Ponderado (NIC 2):**
  - `insumos.stock_actual` es el único saldo físico. La reventa se modela como producto de receta 1:1 con un insumo; también existen productos `libre`, recetas de varios insumos y combos.
  - Las compras de insumos recalculan el costo unitario ponderado y propagan en cascada a recetas y combos vinculados. `stock_seguridad` es el mínimo del insumo.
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

## Pagos, importes y anulaciones

- **Cálculo Financiero y Prorrateo de Descuentos:**
  - Para `user` (cajero), el descuento máximo es 15 % del subtotal bruto, con el máximo redondeado al centavo más cercano; los roles administrativos pueden superar ese límite sin superar el subtotal.
  - `Ventas Totales = SUM(monto)` de ventas completadas.
  - `CMV = SUM(cantidad * costo_unitario)` congelado.
  - `Ganancia Bruta = Ventas Totales - CMV`.
  - `Flujo Neto = Ganancia Bruta - Egresos`.
  - `movimientos.monto` y `movimientos.descuento_total`, `detalle_movimientos.precio_unitario` y `detalle_movimientos.costo_unitario`, y `cajas.efectivo_esperado` son `NUMERIC` en PostgreSQL; el cierre suma pagos con `SUM` en SQL y redondea en JS, mientras el prorrateo usa `Number` y `Math.round((n + Number.EPSILON) * 100) / 100` a dos decimales, con residuo en la última línea, sin centavos enteros.
  - Prorrateo de descuentos: distribuye `descuento_total` proporcionalmente entre las líneas de venta absorbiendo el residuo en la última línea, garantizando `SUM(ingresos_netos) === Ventas Totales`.
  - Pagos mixtos (`metodo_pago = 'mixto'`): desglose exacto en `movimientos_pagos`. Vuelto calculado exclusivamente sobre el efectivo.
- **Anulación de ventas:** Solo `admin`, `propietario` o `developer` pueden anular una venta, con motivo de al menos tres caracteres; no se permite anular movimientos de un turno cerrado sin reabrirlo antes. La anulación restituye insumos, registra `reingreso_anulacion` en `movimientos_insumos`, repone el cupo de combos y guarda ejecutor, fecha y motivo.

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
