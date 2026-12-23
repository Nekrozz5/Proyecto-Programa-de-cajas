# Contabilidad D — integración fiscal v12

## Estado (13 de diciembre de 2026)

La base local `cafeteria` (`negocio_001`) se reconstruyó con v12 y una clave de Factura.bo que `GET /v1/cuenta` identifica como `entorno=mock` y `es_prueba=true`. La venta local de comprobación quedó en `solicitudes_fiscales.estado=simulada`; no se registró como factura fiscal en `movimientos`. Esto **no habilita producción ni sustituye la prueba conectada al SIAT piloto**. Sin el primer NIT, los otros negocios deben mantener `proveedor_fiscal_habilitado=false` y seguir con recibos internos.

Cuando exista el primer NIT, retomar en este orden:

1. Confirmar que el negocio pertenece al Régimen General y tiene modalidad de facturación en línea autorizada o asignada. Asociar ese NIT con Factura.bo y obtener del proveedor una clave **propia de ese negocio** para un ambiente conectado al SIAT piloto. No poner la clave en Trello, Git ni en el chat.
2. Confirmar con Factura.bo el contrato real de `GET /v1/cuenta` y de emisión/consulta: NIT emisor, sucursal, punto de venta, fecha, CUF, número, monto, IVA y comprobante. Solicitar respuesta escrita sobre la identificación excepcional; el `mock` no sirve para ese cierre.
3. Completar homologación de actividad, productos y medios de pago; terminar notas de crédito/débito y compatibilidad de rollback. Aplicar y verificar la v12 primero en dos copias aisladas, con respaldo y recuperación, y solo después planificar el despliegue a todos los tenants existentes y nuevos.
4. Probar en SIAT piloto CI, NIT, excepción admitida, rechazo de sustitutos improcedentes, importe mayor a Bs1.000 sin identificación, timeout/reintento, anulación y nota. Conservar las evidencias de respuesta y conciliación. Recién entonces habilitar producción para ese tenant.

## Activación

La v12 forma parte del esquema común. El ejecutor aplica el historial común de migraciones, incluidas las [versiones históricas v13 y v14](VENTAS_OFFLINE.md#inventario-y-migraciones). Comprueba el historial de cada base operativa para conocer su versión aplicada. El indicador `proveedor_fiscal_habilitado` inicia en `false`. Los negocios sin facturación mantienen sus recibos internos y no generan solicitudes ni tráfico al proveedor.

La clave de Factura.bo se guarda exclusivamente como secreto de servidor en `FACTURABO_TENANTS_JSON`, un objeto indexado por el UUID de cada tenant. Ejemplo de estructura **sin claves reales**:

```json
{"<tenant-uuid>":{"apiKey":"<secreto-propio-del-NIT>","entorno":"sandbox","pilotoValidado":false}}
```

No compartir una clave global. El NIT devuelto por `GET /v1/cuenta` debe coincidir con `nit_negocio`. `entorno=produccion` requiere `pilotoValidado=true`; el interruptor del administrador también exige Régimen General, modalidad en línea autorizada, NIT, actividad económica, sucursal y punto de venta. Los productos deben tener código local fiscal, código SIN y unidad SIN homologados. El IVA permanece en `iva_modo=incluido`: no activar `separado` hasta verificar publicación, vigencia y anexo técnico del D.S. reglamentario de Ley 1733.

La excepción local usa `FACTURABO_SANDBOX_API_KEY` únicamente para el tenant `cafeteria`, con `FACTURABO_MOCK_LOCAL_ENABLED=1`, `TENANT_HOST_SUFFIX=localhost` y control PostgreSQL local. Una respuesta `mock` se guarda en estado `simulada`, con datos del proveedor solo en `solicitudes_fiscales`; no se confirma el CUF ni el número en `movimientos`. El producto `Servicio de prueba API sandbox (sin valor fiscal)` sirve para comprobar ese recorrido y sus códigos no constituyen homologación fiscal. La simulación no se incluye entre las facturas reales.

Para rehacer exclusivamente esa base local, el script `scripts/recrear-cafeteria-local.js --confirmar-negocio-001` exige URLs de PostgreSQL local, cuenta `mock`, respaldo previo en `backups/` y confirmación del mapeo de `cafeteria` antes de borrar `negocio_001`. Conserva la copia anterior para restauración. Las claves de acceso del seed quedan en `.env.local` ignorado por Git. No usar ese script contra bases compartidas ni de producción.

CI se envía como tipo 1 y NIT como tipo 5. El flujo no envía `0`, `S/N` ni `99001` como sustitutos. Las solicitudes con excepción permanecen pendientes: falta confirmación escrita del mapeo permitido y prueba conectada al SIAT piloto, en particular para Bs1.000 o menos. Un importe mayor sin identidad válida jamás se envía. El entorno `mock` del proveedor no valida esta regla fiscal.

## Emisión, conciliación y anulación

La venta y la solicitud fiscal nacen en una sola transacción. La llamada HTTP ocurre después del commit. Cada venta del formulario lleva una clave UUID reutilizada si el cliente repite el envío. La base serializa esa clave y retorna la venta existente. La solicitud conserva otra clave de idempotencia para el proveedor. Después de consultar la cuenta se vuelve a leer el estado de la solicitud bajo bloqueo, antes de registrar el intento. Así se detecta si otra emisión terminó mientras se esperaba la cuenta.

- Ante timeout, HTTP 409, 5xx o una respuesta ilegible, la solicitud queda `incierta`. Un rechazo explícito del proveedor fuera de esos casos queda `rechazada`.
- Para reintentar se consulta el CUF conocido o se busca la clave en el historial. Una coincidencia única con CUF permite consultar el detalle. Si la consulta falla, el CUF se conserva en la solicitud. Un historial fallido, ambiguo o sin datos suficientes para descartar una coincidencia requiere conciliación.
- Solo se repite el POST con la misma clave si la búsqueda válida no encontró coincidencias y han pasado como máximo 29 días desde `intentos_fiscales.creado_en` del primer intento de emisión. El tiempo en `pendiente` anterior al primer intento queda fuera del cálculo. `ultimo_intento` registra actividad y no reinicia la ventana. Superado el límite se exige conciliación manual antes de reemitir. Sigue siendo posible recuperar una emisión existente por consulta.
- Los subtotales y el total se comparan en centavos, sin tolerar diferencias de un centavo. La cantidad y el precio unitario mantienen su precisión admitida. Para confirmar se exige estado `EMITIDA`, CUF, número, fecha válida, importe coincidente y ámbito del emisor acorde al negocio. El NIT de la cuenta no suple el de la factura. La transición auditada de v11 escribe la identidad del movimiento junto con la confirmación de la solicitud.
- La anulación fiscal tiene su propio ajuste y clave. Si queda incierta, el reintento consulta el CUF sin repetir la anulación. El estado de la venta interna y el de la factura se modifican de forma independiente.

## Alcance de las pruebas del 15 de diciembre de 2026

Las [unitarias y la integración PostgreSQL](PRUEBAS.md#facturación-v12-sin-conexión-al-proveedor) usan dobles HTTP y documentos sintéticos. Se comprobaron las transiciones locales y el aislamiento de bases temporales, incluidos los recorridos `simulada` y `emitida`. El sandbox remoto `mock`, el SIAT piloto y producción quedaron fuera de la ejecución. Estas pruebas no acreditan cumplimiento tributario ni homologación.

## Antes de aplicar la v12

1. Respaldar cada base operativa y registrar el instante del respaldo. Verificar que `schema_migrations` termina en v11 y que `SELECT count(*) FROM movimientos WHERE tipo='ingreso' AND tipo_comprobante='factura'` coincide con el inventario esperado de solicitudes históricas. Revisar CUF y ámbito/numero duplicados, comprobantes sin identidad y facturas internas anuladas.
2. Probar migración y recuperación en dos copias aisladas de tenants distintos. Confirmar que v12 aparece exactamente una vez, que cada factura anterior de un negocio con `emite_factura=1` tiene una solicitud histórica y que los negocios sin facturación no tienen solicitudes. Confirmar acceso del rol de aplicación a las tablas y secuencias nuevas.
3. La versión de aplicación v11 publicada rechaza un historial de migración que incluya v12. **No desplegar v12 y luego volver directamente a esa versión antigua.** Publicar primero un lector de migraciones compatible con versiones futuras, o preparar rollback de aplicación a una revisión que ya comprenda v12. Para recuperar datos, restaurar exclusivamente la base afectada desde su respaldo y reconciliar movimientos posteriores antes de abrir el POS. No borrar v12 ni filas fiscales para simular rollback.
4. Migrar cada negocio registrado, incluidos los nuevos que se aprovisionen después. El script `scripts/migrate-registered-tenants.js` permite `--all`, exige respaldo posterior al instante indicado y valida versión/permisos. Su ejecución en AWS queda pendiente y está fuera de esta tarjeta.

## Validación pendiente para cerrar la tarjeta

- Obtener de Factura.bo prueba conectada al SIAT piloto y confirmación escrita para CI, falta excepcional de datos y rechazo de `0`/`99001` improcedentes. El `mock` ya aceptó valores incompatibles con las reglas fiscales, así que no sirve como evidencia.
- Confirmar en respuestas reales de emisión y consulta el ámbito del emisor, fecha, monto e IVA. Si falta el ámbito, la fecha o el monto, la solicitud queda `incierta`. Si solo faltan el IVA y su base imponible, se puede confirmar la emisión y los campos `iva_proveedor` e `iva_diferencia` quedan nulos.
- Homologar el contrato de pago mixto y las líneas con modificadores o descuentos. El pago mixto queda pendiente incluso si el total concilia. En efectivo y QR se admite un descuento adicional cuando los subtotales y el total neto concilian en centavos.
- Completar y validar notas de crédito/débito contra la factura original y el sector fiscal aplicable antes de habilitarlas en la UI. La v12 ya reserva una tabla enlazada para estos ajustes.
- Verificar con el proveedor qué claves devuelve el historial, su paginación y la vigencia real de la idempotencia. El adaptador consulta hasta 100 entradas y los 29 días son un límite conservador local.
- El 15 de diciembre de 2026 pasó `npm run build` en local. Siguen pendientes las pruebas de despliegue y restauración en copias de dos negocios. Las pruebas locales usaron bases temporales creadas desde cero.

Referencias del proveedor: [guía de Factura.bo](https://api.factura.bo/guia), [contrato OpenAPI del sandbox](https://apisandbox.factura.bo/openapi.json).
