# Contabilidad D — integración fiscal v12

## Pendiente hasta contar con el primer NIT

La base local `cafeteria` (`negocio_001`) se reconstruyó con v12 y una clave de Factura.bo que `GET /v1/cuenta` identifica como `entorno=mock` y `es_prueba=true`. La venta local de comprobación quedó en `solicitudes_fiscales.estado=simulada`; no se registró como factura fiscal en `movimientos`. Esto **no habilita producción ni sustituye la prueba conectada al SIAT piloto**. Sin el primer NIT, los otros negocios deben mantener `proveedor_fiscal_habilitado=false` y seguir con recibos internos.

Cuando exista el primer NIT, retomar en este orden:

1. Confirmar que el negocio pertenece al Régimen General y tiene modalidad de facturación en línea autorizada o asignada. Asociar ese NIT con Factura.bo y obtener del proveedor una clave **propia de ese negocio** para un ambiente conectado al SIAT piloto. No poner la clave en Trello, Git ni en el chat.
2. Confirmar con Factura.bo el contrato real de `GET /v1/cuenta` y de emisión/consulta: NIT emisor, sucursal, punto de venta, fecha, CUF, número, monto, IVA y comprobante. Solicitar respuesta escrita sobre la identificación excepcional; el `mock` no sirve para ese cierre.
3. Completar homologación de actividad, productos y medios de pago; terminar notas de crédito/débito y compatibilidad de rollback. Aplicar y verificar la v12 primero en dos copias aisladas, con respaldo y recuperación, y solo después planificar el despliegue a todos los tenants existentes y nuevos.
4. Probar en SIAT piloto CI, NIT, excepción admitida, rechazo de sustitutos improcedentes, importe mayor a Bs1.000 sin identificación, timeout/reintento, anulación y nota. Conservar las evidencias de respuesta y conciliación. Recién entonces habilitar producción para ese tenant.

## Estado y activación

La v12 es aditiva y se incorpora al historial común de cada base operativa. Todos los negocios existentes y nuevos reciben el esquema; `proveedor_fiscal_habilitado` inicia en `false`. Los negocios sin facturación mantienen sus recibos internos y no generan solicitudes ni tráfico al proveedor.

La clave de Factura.bo se guarda exclusivamente como secreto de servidor en `FACTURABO_TENANTS_JSON`, un objeto indexado por el UUID de cada tenant. Ejemplo de estructura **sin claves reales**:

```json
{"<tenant-uuid>":{"apiKey":"<secreto-propio-del-NIT>","entorno":"sandbox","pilotoValidado":false}}
```

No compartir una clave global. El NIT devuelto por `GET /v1/cuenta` debe coincidir con `nit_negocio`. `entorno=produccion` requiere `pilotoValidado=true`; el interruptor del administrador también exige Régimen General, modalidad en línea autorizada, NIT, actividad económica, sucursal y punto de venta. Los productos deben tener código local fiscal, código SIN y unidad SIN homologados. El IVA permanece en `iva_modo=incluido`: no activar `separado` hasta verificar publicación, vigencia y anexo técnico del D.S. reglamentario de Ley 1733.

La excepción local usa `FACTURABO_SANDBOX_API_KEY` únicamente para el tenant `cafeteria`, con `FACTURABO_MOCK_LOCAL_ENABLED=1`, `TENANT_HOST_SUFFIX=localhost` y control PostgreSQL local. Una respuesta `mock` se guarda en estado `simulada`, con datos del proveedor solo en `solicitudes_fiscales`; no se confirma el CUF ni el número en `movimientos`. El producto `Servicio de prueba API sandbox (sin valor fiscal)` sirve para comprobar ese recorrido y sus códigos no constituyen homologación fiscal. La simulación no se incluye entre las facturas reales.

Para rehacer exclusivamente esa base local, el script `scripts/recrear-cafeteria-local.js --confirmar-negocio-001` exige URLs de PostgreSQL local, cuenta `mock`, respaldo previo en `backups/` y confirmación del mapeo de `cafeteria` antes de borrar `negocio_001`. Conserva la copia anterior para restauración. Las claves de acceso del seed quedan en `.env.local` ignorado por Git. No usar ese script contra bases compartidas ni de producción.

CI se envía como tipo 1 y NIT como tipo 5. El flujo no envía `0`, `S/N` ni `99001` como sustitutos. Las solicitudes con excepción permanecen pendientes: falta confirmación escrita del mapeo permitido y prueba conectada al SIAT piloto, en particular para Bs1.000 o menos. Un importe mayor sin identidad válida jamás se envía. El entorno `mock` del proveedor no valida esta regla fiscal.

La venta y la solicitud fiscal nacen en una sola transacción. La llamada HTTP ocurre después del commit. Cada venta del formulario lleva una clave UUID reutilizada si el cliente repite el envío; la base serializa esa clave y retorna la venta existente. La solicitud conserva otra clave de idempotencia para el proveedor. Ante timeout, 409 o error 5xx queda `incierta`. Antes de reemitir se consulta el historial; se usa la misma clave solo dentro de la ventana conservadora de 29 días. Después se exige conciliación manual. La respuesta incompleta o con monto distinto no confirma la factura. El número y CUF de la venta solo se escriben mediante la transición auditada de v11, junto con el estado de la solicitud. La anulación fiscal se registra aparte de la anulación interna.

## Antes de aplicar la v12

1. Respaldar cada base operativa y registrar el instante del respaldo. Verificar que `schema_migrations` termina en v11 y que `SELECT count(*) FROM movimientos WHERE tipo='ingreso' AND tipo_comprobante='factura'` coincide con el inventario esperado de solicitudes históricas. Revisar CUF y ámbito/numero duplicados, comprobantes sin identidad y facturas internas anuladas.
2. Probar migración y recuperación en dos copias aisladas de tenants distintos. Confirmar que v12 aparece exactamente una vez, que cada factura anterior de un negocio con `emite_factura=1` tiene una solicitud histórica y que los negocios sin facturación no tienen solicitudes. Confirmar acceso del rol de aplicación a las tablas y secuencias nuevas.
3. La versión de aplicación v11 publicada rechaza un historial de migración que incluya v12. **No desplegar v12 y luego volver directamente a esa versión antigua.** Publicar primero un lector de migraciones compatible con versiones futuras, o preparar rollback de aplicación a una revisión que ya comprenda v12. Para recuperar datos, restaurar exclusivamente la base afectada desde su respaldo y reconciliar movimientos posteriores antes de abrir el POS. No borrar v12 ni filas fiscales para simular rollback.
4. Migrar cada negocio registrado, incluidos los nuevos que se aprovisionen después. El script `scripts/migrate-registered-tenants.js` permite `--all`, exige respaldo posterior al instante indicado y valida versión/permisos. Su ejecución en AWS queda pendiente y está fuera de esta tarjeta.

## Validación pendiente para cerrar la tarjeta

- Obtener de Factura.bo prueba conectada al SIAT piloto y confirmación escrita para CI, falta excepcional de datos y rechazo de `0`/`99001` improcedentes. El `mock` ya aceptó valores incompatibles con las reglas fiscales, así que no sirve como evidencia.
- Confirmar en respuestas reales de emisión y consulta el ámbito del emisor, fecha, monto e IVA. Si faltan datos, la solicitud permanece incierta y el IVA externo queda sin comparar; el administrador ve el estado y el paquete mensual lo expone.
- Homologar el contrato de pago mixto y líneas con modificadores/descuentos. Se mantienen pendientes hasta que el total enviado concilie con la venta.
- Completar y validar notas de crédito/débito contra la factura original y el sector fiscal aplicable antes de habilitarlas en la UI. La v12 ya reserva una tabla enlazada para estos ajustes.
- Ejecutar las pruebas PostgreSQL, compilación y verificación en dos tenants cuando el usuario lo solicite. Solo se reconstruyó y verificó `cafeteria` en PostgreSQL local; no se ejecutaron las suites ni la compilación.

Referencias del proveedor: [guía de Factura.bo](https://api.factura.bo/guia), [contrato OpenAPI del sandbox](https://apisandbox.factura.bo/openapi.json).
