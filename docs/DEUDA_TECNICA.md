# Deuda técnica conocida

Las comprobaciones citadas aquí describen la evidencia registrada para cada
problema. La cobertura que se puede ejecutar en el checkout está en [Pruebas](PRUEBAS.md).

## Aritmética monetaria con Number

- **Problema e impacto.** El cierre de caja, el total neto, el vuelto y el
  prorrateo pasan por aritmética de punto flotante en JavaScript. Un error de
  redondeo podría afectar la conciliación entre venta, pagos y reportes.
- **Evidencia y estado.** El comportamiento sigue en
  [cajas](../server/repositories/cajas.repo.js),
  [ventas](../server/repositories/ventas.repo.js) y
  [prorrateo](../server/domain/costos.js). El registro anterior documenta
  cero discrepancias en 1,1 millones de casos generados de cierre, neto y
  vuelto con entradas de dos decimales.
- **Decisión pendiente.** Evaluar una representación monetaria precisa y
  especificar el redondeo y la compatibilidad de los datos históricos.

## Residuo del prorrateo

- **Problema e impacto.** El residuo se asigna a la última línea. Esto puede
  producir un descuento negativo en esa línea aunque el total del ticket cuadre.
- **Evidencia y estado.** Se registraron 5 casos entre 100 000 tickets
  generados con líneas desde un centavo y descuentos de hasta el 100 % del
  bruto. Un descuento de 2 centavos sobre líneas de 2, 2, 2 y 1 centavos da
  descuentos de 1, 1, 1 y −1 centavos. La
  [prueba de caracterización](../tests/unit/costos-prorrateo.test.js) conserva
  ese caso. El límite del cajero se documenta en [Reglas de negocio](REGLAS_NEGOCIO.md#pagos-importes-y-anulaciones).
- **Decisión pendiente.** Definir cómo distribuir los centavos manteniendo el
  total de la venta y evitando descuentos negativos por línea.

## Escala monetaria y cantidad

- **Problema e impacto.** El detalle de venta combina precios, costos y
  subtotales `NUMERIC` sin escala fija con cantidades `DOUBLE PRECISION`. La
  precisión de entrada y la de almacenamiento pueden diferir.
- **Evidencia y estado.** El esquema está en las
  [migraciones del tenant](../database/migraciones-tenant.js). La función
  `agruparItemsVenta` acepta cantidades positivas fraccionarias y redondea el
  agrupado a cuatro decimales. [Dominio de consumo](../server/domain/consumo.js)
- **Decisión pendiente.** Fijar escalas de importe y cantidad y definir la
  compatibilidad con datos y reportes existentes.

## PIN mínimo de cajero

- **Problema e impacto.** Un mínimo de cuatro dígitos reduce las combinaciones
  disponibles frente a una longitud mayor.
- **Evidencia y estado.** `validarPoliticaPin` exige cuatro o más dígitos a
  cajeros. El ingreso aplica límites persistentes de intentos.
  [Autenticación](../server/repositories/auth.repo.js) · [Límites](SEGURIDAD.md#límites-de-inicio-de-sesión)
- **Decisión pendiente.** Mantener cuatro dígitos con bloqueo estricto por
  intentos o exigir al menos seis.

## Bases de prueba previas al cifrado SMTP

- **Problema e impacto.** Una base de prueba sembrada antes de incorporar
  el cifrado puede conservar la contraseña SMTP del fixture en claro.
- **Evidencia y estado.** El [seed de cafetería](../scripts/seed_cafeteria.js)
  cifra ese dato al sembrar. La corrección cubre nuevas cargas del fixture.
- **Acción pendiente.** Identificar las bases de prueba afectadas y recrear
  únicamente los fixtures descartables mediante el
  [procedimiento de instalación](COLABORACION.md#crear-cafeteria-manualmente).

## Variable DEVELOPER_PASSWORD heredada

- **Problema e impacto.** El aprovisionamiento admite una credencial de entorno
  heredada además de la generación por negocio. Retirar esa variable sin
  revisar los consumidores puede cambiar el comportamiento de aprovisionamiento.
- **Evidencia y estado.** El [stack de ECS](../infra/lib/ecs-stack.js) la
  inyecta, [el aprovisionamiento](../database/provisionar-tenant.js) la lee,
  [el arranque](../server/lib/secretos.js) la valida y la
  [integración de aprovisionamiento](../tests/integration/postgres-provisioning.test.js)
  cubre su uso.
- **Decisión pendiente.** Definir la retirada coordinada de la variable y la
  transición de entornos que aún dependen de ella.
