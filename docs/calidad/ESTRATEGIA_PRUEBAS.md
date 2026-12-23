# Estrategia de pruebas del POS

Usa la [matriz](MATRIZ_COBERTURA.md) para elegir las reglas afectadas y
[Pruebas](../PRUEBAS.md) para preparar el entorno y ejecutar los comandos.

| Nivel | Qué se verifica | Evidencia y límites |
| --- | --- | --- |
| Unitaria | Dominio de consumo, prorrateo, construcción fiscal, validaciones, configuración, clasificación de errores y contratos de adaptadores con dobles. | Aserciones sobre entradas, resultados, errores y llamadas salientes esperadas. Un doble de PostgreSQL, HTTP o S3 acredita el contrato local que recorre el caso. |
| Integración PostgreSQL | Repositorios, transacciones, restricciones, aislamientos, concurrencia, migraciones, historial, reportes y colas persistentes. | Aserciones sobre filas, conteos, estados, rollbacks y resultados de sesiones independientes. Los fixtures usan bases temporales en un clúster exclusivo de pruebas. En fiscalidad y correo el servicio externo se sustituye por un doble. |
| Simulación | Ciclo comercial encadenado desde preparación, compras y ventas hasta anulación, arqueo, cierre, Kardex y Excel. | Cada caso registra su ID y valida resultados concretos en PostgreSQL, incluidos los importes finales en centavos. El informe lista los casos omitidos. Los casos obligatorios fallidos u omitidos hacen fallar el comando. El recorrido de repositorios carece de navegador. |
| E2E | Recorridos de usuario con servidor Next, bases temporales y Chromium. Incluye emparejamiento, cobro, arqueo, anulaciones, permisos, exportaciones, presentaciones y recuperación de la conexión. | Aserciones de interfaz, respuestas HTTP y, en los recorridos comerciales, persistencia con consultas de lectura. El fixture comercial usa recibos internos. Playwright limita la suite a un trabajador y en CI admite hasta dos reintentos por defecto. |
| Manual o externa | Comportamiento visible que aún carece de automatización, apertura de archivos, SMTP real, Factura.bo, SIAT piloto, proxy HTTPS, restauración y operación desplegada. | Registra negocio y entorno de prueba, revisión, regla, datos sintéticos, pasos y resultado comprobable. Los [casos manuales](PRUEBAS_MANUALES.md) separan los requisitos por entorno. |

## Inventario contrastado

El descubrimiento efectivo parte de `tests/unit`, `tests/integration` y
`tests/e2e`, según el [runner unitario](../../scripts/test-runner.js),
el [runner PostgreSQL](../../scripts/test-postgres.js) y
[Playwright](../../playwright.config.js). La revisión 3.13.3 con conexión
obligatoria contiene **51** archivos unitarios, **64** de integración y
**57** de Chromium. El recorrido de plataforma M58 requiere activación
separada. La matriz cita los casos que respaldan cada regla. Los archivos
de preparación y los procesos auxiliares quedan fuera del recuento.

| Comprobación de soporte | Caso y alcance |
| --- | --- |
| Runner PostgreSQL | [test-postgres.test.js](../../tests/unit/test-postgres.test.js#L8) comprueba que el subproceso activa `NODE_ENV=test` para fixtures históricos aunque el padre esté en producción. |
| Fixture PostgreSQL | [Destino inválido](../../tests/integration/postgres-migrations.test.js#L205), [limpieza tras fallo](../../tests/integration/postgres-migrations.test.js#L216) y [error durante el cierre](../../tests/integration/postgres-migrations.test.js#L233). |
| Validadores de simulación | [validaciones-simulador.test.js](../../tests/unit/validaciones-simulador.test.js#L5) detecta diferencias de un centavo, valores ausentes, pasos duplicados u omitidos, resultados incompletos y rechazos con error distinto del esperado. Estas pruebas ejercitan el comprobador. |
| Documentación | [check-docs.test.js](../../tests/unit/check-docs.test.js) comprueba enlaces GFM, encabezados, rangos de líneas, rutas de pruebas y scripts vigentes. Incluye ejemplos y referencias históricas o futuras. |
| Límites de imports | [check-imports.test.js](../../tests/unit/check-imports.test.js) verifica cruces directos e indirectos, redirección de alias, acciones públicas y clasificación de deuda previa. |

El [registro del simulador](../../tests/simulador_integral.js#L44) declara **37
pasos**. Los IDs siguientes permiten contrastar su alcance con las reglas de
la matriz. Los pasos de preparación aportan aserciones del estado inicial.

| Pasos del simulador | Reglas relacionadas |
| --- | --- |
| `usuario-dev`, `usuario-admin`, `usuario-cajero`, `login-invalido`, `login-valido` | AUTH-001, AUTH-004 |
| `configuracion`, `caja-principal`, `caja-secundaria`, `apertura`, `ultima-caja` | TENANT-002, CAJA-001, CAJA-002, FISC-001 |
| `cafe`, `leche`, `almendras`, `compra-cafe`, `receta`, `sustitucion`, `reventa`, `compra-muffin`, `reposicion-muffin`, `combo` | INV-001, INV-003, INV-004, INV-005, INV-006, INV-008 |
| `venta-efectivo`, `venta-qr`, `venta-combo`, `venta-sustitucion`, `venta-mixta`, `cantidad-negativa`, `cantidad-cero` | VENTA-001 a VENTA-005, INV-003, INV-004 |
| `aporte`, `egreso`, `anulacion`, `arqueo`, `cierre`, `venta-tras-cierre` | CAJA-001, CAJA-003, CAJA-005, VENTA-006, FISC-001 |
| `kardex`, `indices`, `claves-foraneas`, `excel-general` | INV-006, MIG-003, REP-002, VENTA-005 |

## Evidencia para cambios

1. Identifica los IDs afectados. Cambia la matriz cuando cambie una regla, el
   alcance de sus aserciones o una brecha. Conserva los IDs existentes al mover
   casos y asigna un ID del grupo correspondiente a una regla nueva.
2. Elige el nivel por el resultado observable. Por ejemplo, el reparto de
   centavos admite una unitaria, mientras que la atomicidad de la última
   unidad requiere PostgreSQL y conexiones concurrentes. El arqueo ciego
   requiere comprobar lo que recibe el cajero y lo que muestra la interfaz.
3. Registra el caso, el comando o pasos, la revisión y el resultado real.
   Distingue resultados aprobados, fallidos, omitidos por el runner y sin
   ejecutar. El [workflow Quality](../../.github/workflows/quality.yml)
   configura siete checks independientes. Consulta la corrida del commit
   evaluado para atribuirle un resultado.
4. Registra las brechas y, cuando proceda, documenta excepciones según la
   [definición de hecho](../../WORKFLOW_RULES.md). Un cambio exclusivamente
   cosmético que conserva el comportamiento puede indicar «No aplica» para
   IDs y actualización de la matriz.

Las pruebas locales del [cierre HTML con Excel](PRUEBAS_MANUALES.md#m10) y
del [diario en texto](PRUEBAS_MANUALES.md#m46) ejercitan colas y transportes
simulados. La aceptación del proveedor y la recepción requieren SMTP y buzones
autorizados. Las pruebas de [etiquetas](PRUEBAS_MANUALES.md#m12) verifican PDF,
decodificación y captura en Chromium. La lectura óptica en papel, el lector USB
y los [recibos térmicos en rollo](PRUEBAS_MANUALES.md#m25) requieren ensayos
por equipo. Las verificaciones de
Factura.bo distinguen dobles HTTP, sandbox remoto `mock` y SIAT piloto.
La validación de un despliegue y la restauración de respaldos requieren el
entorno de ensayo correspondiente. Las capacidades reservadas conservan sus
[criterios de reactivación](../FUNCIONES_OCULTAS_Y_RESERVADAS.md) y se tratan
como tales en los PR.
