# Deuda técnica conocida

Las comprobaciones citadas aquí describen la evidencia registrada para cada
problema. La cobertura que se puede ejecutar en el checkout está en [Pruebas](PRUEBAS.md).

## Aritmética monetaria con Number

- **Cobro.** El cliente y el servidor liquidan subtotal, descuento, neto,
  pagos y vuelto en centavos. Las porciones informadas deben coincidir con
  el cálculo. La validación rechaza el neto cero antes de la escritura.
  PostgreSQL conserva `movimientos_pagos_monto_ck`, que exige `monto > 0`.
  La gratuidad y la edición de cantidades fraccionarias por teclado
  siguen fuera del cobro ordinario. [Caso con líneas fraccionarias](../tests/integration/postgres-operacion.test.js#L348)
- **Arqueo.** Apertura, cierre, aporte y egreso conservan el texto digitado
  hasta la validación monetaria. La [prueba de navegador](../tests/e2e/arqueo-ciego.spec.js#L21)
  comprueba el rechazo de fracciones significativas de centavo. En históricos
  incompletos el resumen usa la cabecera como respaldo y el cierre toma los
  pagos registrados. Queda por decidir qué fuente prevalece por medio y cómo
  conciliar pagos parciales o ausentes. Una corrección histórica requiere
  aprobación contable y una fuente verificable.

## Residuo del prorrateo

- **Defecto corregido.** Asignar el residuo a la última línea podía darle un
  descuento negativo. Dos centavos sobre líneas de 2, 2, 2 y 1 centavos se
  distribuían como 1, 1, 1 y −1. El turno y Excel comparten ahora el reparto
  por restos mayores con desempate por `detalle_id` ascendente, que asigna
  1, 1, 0 y 0 en ese caso. [Pruebas del reparto](../tests/unit/costos-prorrateo.test.js)
- **Cobertura residual.** Los tickets inconsistentes conservan sus cabeceras
  y se excluyen del desglose por producto. Resumen Contable del Excel mide
  por separado la cobertura de pagos y detalle cuando encuentra una brecha.
  Queda por decidir cómo tratar el margen de los productos excluidos. Los
  adjuntos antiguos sin esa medición requieren evidencia adicional para
  certificar su cobertura.
  [Históricos sintéticos](../tests/integration/postgres-reportes.test.js#L646) ·
  [Regla de informes históricos](REGLAS_NEGOCIO.md#pagos-importes-y-anulaciones)

## Escala monetaria y cantidad

- **Validación de aplicación.** Inventario y consumo aplican cuatro decimales
  a cantidades y factores, seis al CPP y cuatro al costo unitario congelado
  de producto. Las rutas exactas exigen un entero escalado seguro y una vuelta
  exacta a la representación pública. El CMV se liquida por ticket y su
  reparto conserva ese total en Excel y el turno. Hay conversiones previas
  a `Number` en el parser general, en la disponibilidad estimada del catálogo
  y en otras lecturas de reportes. Los valores fuera de escala pueden
  impedir una operación y los decimales perdidos antes de validar son
  irrecuperables. [Reglas de inventario y reportes](REGLAS_NEGOCIO.md#inventario-y-catálogo)
- **Almacenamiento.** PostgreSQL conserva `DOUBLE PRECISION` para la cantidad
  de venta, el saldo de insumo y el saldo resultante del Kardex. Precio, costo
  y subtotal del detalle y CPP del insumo usan `NUMERIC` sin escala fija.
  `movimientos_insumos.stock_antes` es `NUMERIC(18,4)` y admite signo.
  Queda pendiente evaluar restricciones de escala en el esquema y su
  compatibilidad con registros existentes. [Migraciones del tenant](../database/migraciones-tenant.js)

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
