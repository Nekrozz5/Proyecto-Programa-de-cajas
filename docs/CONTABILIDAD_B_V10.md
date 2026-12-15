# Contabilidad B / v10 — correcciones generales para todos los negocios

## Corrección posterior v11: confirmación fiscal

La v10 publicada permanece inmutable. La v11 añade una única transición
auditada de factura pendiente a confirmada. Una venta con solicitud de factura
solo se considera emitida cuando `fiscal_ambito`, `nro_factura` y
`cuf_autorizacion` contienen valores reales distintos de vacío y `0`. El ámbito
es un identificador opaco entregado por el emisor; la aplicación no lo inventa.
Los números escritos durante el cobro son provisionales. El método
`confirmarFacturaEmitida` completa juntos los tres datos dentro de una
transacción; el trigger rechaza cambios posteriores y cualquier alteración de
importes u otros campos. La bitácora guarda `confirmacion_fiscal` con los
valores anteriores y nuevos. Los índices v11 impiden reutilizar CUF o número
en el mismo ámbito incluso después de anular la venta original.

No se hace backfill de identidades antiguas. Las facturas sin los tres datos
permanecen pendientes. El reporte separa `ventasFacturadas` de
`ventasFacturaPendiente`. La integración de la [fase D](CONTABILIDAD_D_V12.md) usa esta transición para
confirmar la identidad fiscal de una venta. Aplicar v11 en cada base registrada requiere
un respaldo previo y la misma verificación por negocio que v10.

Antes de aplicar v11, revisar si ya existen identidades completas duplicadas:

```sql
SELECT btrim(cuf_autorizacion) AS cuf, count(*)
FROM movimientos
WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura'
  AND fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
  AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
  AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0')
GROUP BY btrim(cuf_autorizacion) HAVING count(*) > 1;

SELECT btrim(fiscal_ambito) AS ambito, btrim(nro_factura) AS numero, count(*)
FROM movimientos
WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura'
  AND fiscal_ambito IS NOT NULL AND btrim(fiscal_ambito) NOT IN ('', '0')
  AND nro_factura IS NOT NULL AND btrim(nro_factura) NOT IN ('', '0')
  AND cuf_autorizacion IS NOT NULL AND btrim(cuf_autorizacion) NOT IN ('', '0')
GROUP BY btrim(fiscal_ambito), btrim(nro_factura) HAVING count(*) > 1;
```

Si aparece alguna fila, detener la migración y reconciliarla con el emisor.
La v11 no rellena identidades antiguas ni altera importes. La bitácora conserva
los datos anteriores y posteriores de cada confirmación. Ejecutar la prueba
`npm run test:postgres` y comprobar restauración en una base temporal aislada
antes de desplegarla. La prueba PostgreSQL local de v11 pasó en dos bases
temporales el 11 de diciembre de 2026, junto con los 26 archivos de pruebas
PostgreSQL; la compilación de producción de la versión 3.7.3 también pasó.
En AWS dev se restauró de forma aislada un respaldo anterior a v10 y se aplicó
v11 a las dos bases registradas, con respaldo previo `2/2` y lecturas HTTP
correctas en ambos hosts. El 12 de diciembre de 2026 se restauraron también
las dos copias v10 creadas justo antes de v11 en bases temporales aisladas:
ambas pasaron integridad SHA-256, historial exacto 1–10, objetos v10 y lecturas
simultáneas del otro negocio; las bases temporales se eliminaron. Ver
[evidencia de AWS dev](EVIDENCIA_RDS_ECS_DEV.md).

Todos los cambios de esta fase son correcciones de la base común del POS: integridad histórica, auditoría y datos fiscales básicos. **Deben estar disponibles para cualquier negocio**, existente o nuevo. No hay una activación especial por negocio ni una variante exclusiva para `cafeteria` u otro nombre.

El sistema guarda los datos de cada negocio en una base operativa separada; a esa separación técnica se le llama «tenant». Por eso la misma migración v10 se ejecuta una vez en cada base. `database/provisionar-tenant.js` usa la última migración disponible al crear o actualizar un negocio. Para los negocios existentes en AWS dev, `bash deploy/aws-dev.sh migrate --all` respalda todas las bases y migra cada registro, conserva su estado y comprueba su base y `control_tenants.schema_version`. Los nombres `cafeteria` y `verificacion-rds` identifican únicamente las dos bases de prueba verificadas en AWS dev.

La versión 10 se ejecuta por base operativa en una transacción. El esquema de `control_plane` no cambia; el procedimiento actualiza allí la versión registrada de cada negocio tras verificar su base. La tabla `schema_migrations` garantiza una sola aplicación por tenant. No ejecutar en producción sin respaldo verificable de cada base y ventana de mantenimiento.

## Antes de migrar cada negocio existente

1. Identificar la base operativa y comprobar `SELECT max(version) FROM schema_migrations`. Si devuelve `9`, v10 está pendiente; si devuelve `10`, el procedimiento puede verificarla otra vez sin reaplicarla. Detenerse ante un historial inesperado.
2. Guardar un respaldo lógico de esa base y confirmar que puede restaurarse en una base temporal aislada.
3. Revisar importes y duplicados fiscales sin corregirlos automáticamente:

```sql
SELECT cuf_autorizacion, count(*)
FROM movimientos
WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura'
  AND NULLIF(btrim(cuf_autorizacion), '') IS NOT NULL
GROUP BY cuf_autorizacion HAVING count(*) > 1;

SELECT nro_factura, count(*)
FROM movimientos
WHERE tipo = 'ingreso' AND tipo_comprobante = 'factura'
  AND NULLIF(btrim(nro_factura), '') IS NOT NULL
GROUP BY nro_factura HAVING count(*) > 1;

SELECT count(*) AS compras_facturadas_sin_fecha_real
FROM movimientos_insumos
WHERE tipo = 'compra' AND con_factura = 1;
```

Los números repetidos pueden pertenecer a distintos ámbitos de emisión. La migración no inventa `fiscal_ambito`, fechas de factura ni NIT. El índice único de número solo actúa cuando se registra el ámbito; el índice de CUF también exige ese ámbito para no confundir números de autorización antiguos con CUF confirmados. `datos_fiscales_pendientes` identifica las compras históricas que requieren revisión.

## Validación aislada

Aplicar v10 primero a dos copias de tenants distintos. Comprobar que cada copia conserva las cantidades y sumas de `movimientos`, `movimientos_pagos`, `detalle_movimientos`, `cajas` y `movimientos_insumos`; que `schema_migrations` contiene exactamente una fila con `version = 10`; y que repetir la migración deja el mismo resultado. En una transacción que se revierta, verificar que `UPDATE movimientos SET monto = monto + 1` y `DELETE FROM movimientos_pagos` fallen. Registrar una anulación, un cierre y una reapertura desde la aplicación y consultar `eventos_auditoria` para comprobar sus estados previos, nuevos, motivos y actores.

La bitácora registra eventos posteriores a v10. Los cierres y reaperturas anteriores siguen en las columnas heredadas de `cajas`, incluidas sus limitaciones históricas. Las ventas antiguas pueden carecer de tipo de documento. Esos datos no se infieren.

El rol que aplica la migración debe poder modificar los objetos de la base correspondiente; el rol de aplicación puede tener solo permisos de datos. En AWS dev, el intento de migrar `verificacion-rds` con su rol de aplicación falló y se completó desde una tarea aislada con el propietario de las tablas. Un `REVOKE UPDATE/DELETE` sobre el propietario no sería un límite efectivo. La v10 usa triggers para rechazar cambios de importes, borrados y `TRUNCATE` de las tablas históricas. Un rol con permisos de dueño o superusuario todavía puede desactivar triggers; limitar ese acceso es una tarea de despliegue independiente.

## Recuperación

Si la transacción de migración falla, PostgreSQL revierte v10 completa; revisar la causa y conservar el respaldo. Si falla la aplicación tras migrar, mantener el tenant fuera de escritura y restaurar su respaldo v9 en una base aislada antes de redirigirlo. No ejecutar un `DOWN` destructivo sobre la base v10 con operaciones nuevas: primero exportar esas operaciones y reconciliarlas manualmente. Durante un rollback temporal de aplicación sobre v10, suspender la captura de facturas: v9 aún usa `MAX()+1`. Su anulación de movimientos sigue funcionando; el trigger conserva la descripción original y registra el evento.

## Verificación local del 10 de diciembre de 2026

`npm run test:all` terminó correctamente contra PostgreSQL local, sin AWS: 25 archivos de pruebas PostgreSQL, 36 pasos de simulación y 10 pruebas E2E. La prueba histórica `tests/postgres-contabilidad-v10.test.js` (actualmente en [tests/integration](../tests/integration/postgres-contabilidad-v10.test.js)) creó dos bases operativas temporales, comprobó v10 e idempotencia por separado, bloqueó alteraciones y borrados históricos y verificó eventos de anulación, cierre y reapertura. Además, la v10 se aplicó y verificó en las dos bases de AWS dev; [evidencia](EVIDENCIA_RDS_ECS_DEV.md). No se ha documentado una migración de producción pública.
