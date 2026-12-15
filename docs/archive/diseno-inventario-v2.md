# Diseño de inventario v2

> Registro histórico de diseño. Las migraciones 8 y 9 implementaron el saldo físico en `insumos`, las presentaciones y la retirada de lotes/directos. Las fases y pendientes de este documento reflejan la propuesta original, no el estado actual del código. Consulta [Esquema de funcionamiento](../ESQUEMA_FUNCIONAMIENTO.md).

**Registro de diseño histórico:** la nota de propuesta que sigue describe el
estado anterior a las migraciones 8 y 9. El esquema vigente usa `insumos` como
único saldo físico y vencimiento informativo, como resumen el [README](../../README.md)
y la [arquitectura](../ARQUITECTURA.md). Las migraciones operativas son comunes a
todos los negocios y se ejecutan en cada base aislada.

**Estado:** propuesta; no se ejecutaron cambios de código, esquema ni datos. **Premisa confirmada:** todavía no hay clientes ni datos reales que conservar; los tenants actuales, incluido `cafeteria`, contienen pruebas. El objetivo es llegar al primer cliente con un solo saldo físico, en `insumos`. Toda descripción del estado vigente se apoya en `ruta::función`; el SQL y las operaciones v2 son propuestas.

## 1. Diagnóstico y alcance

| Problema | Estado comprobado y decisión |
| --- | --- |
| Dos saldos | `server/repositories/catalogo.repo.js::crearProductoConInsumos` crea `directo` con `productos.stock` y `unitario` como receta 1:1; `server/repositories/ventas.repo.js::registrarVentaCompleta` descuenta por ramas distintas. C elimina el saldo directo. |
| Compra sin presentación | `server/repositories/inventario.repo.js::registrarCompraInsumo` recibe cantidad base sin factor de envase; `app/admin/_components/TabKardex.js::handleCompraCPP` envía esa cantidad. C añade presentaciones y snapshot del factor real. |
| Lotes incompletos | `server/repositories/ventas.repo.js::registrarVentaCompleta` descuenta lotes, `server/repositories/ventas.repo.js::restituirLote` restituye al primero activo, y `server/repositories/analiticas.repo.js::obtenerRadarVencimientos` lee lotes e insumos. Se adopta fecha informativa en `insumos.fecha_vencimiento`. |
| Corrección de compras | `server/repositories/inventario.repo.js::registrarCompraInsumo` calcula CPP; `server/repositories/inventario.repo.js::actualizarInsumo` mezcla ajustes de saldo y costo. V2 separa conteo, ajuste de costo y corrección de compra. |

## 2. Opciones de modelo

**Opción A — dos saldos.** Mantener `productos.stock` y `insumos.stock_actual`, con operaciones compartidas pero dos escritores y dos ramas de Kardex. Requiere adaptar ambas compras, ventas, anulaciones, reportes y verificadores. Referencias: `server/repositories/inventario.repo.js::registrarCompraProductoDirecto`, `server/repositories/inventario.repo.js::registrarCompraInsumo`, `server/repositories/ventas.repo.js::anularMovimientoConPermiso`, `server/repositories/reportes.repo.js::obtenerDatosReporteExcel`.

**Opción B — artículo de stock nuevo.** Crear `articulos_stock` y `movimientos_stock`, y cambiar referencias de productos, recetas, modificadores, ventas y reportes. Es una identidad física adicional que exige más reasignaciones que C. Referencias de las relaciones vigentes: `database/migraciones-tenant.js::ejecutarMigracionesEnPool`, `server/repositories/catalogo.repo.js::crearProductoConInsumos`, `server/repositories/ventas.repo.js::registrarVentaCompleta`.

**Opción C sin legado — insumo como único stock físico.** Producto libre sigue libre; receta, combo y reventa consumen insumos. Cada reventa es un producto comercial de tipo `receta` con una fila `recetas` de cantidad 1 en la unidad base de su insumo. `productos.id`, precio, categoría y relaciones comerciales siguen siendo identidad de venta. `server/repositories/catalogo.repo.js::crearProductoConInsumos` ya implementa el patrón `unitario` 1:1; `server/repositories/catalogo.repo.js::obtenerProductos` y `server/repositories/ventas.repo.js::registrarVentaCompleta` ya expanden recetas y combos. No se convierten tickets ni saldos de prueba para preservar su historia.

**Alta de reventa en `TabCatalogo`.** El usuario elige «Reventa (stock por insumo)», escribe nombre, precio y categoría y ve un bloque obligatorio «Artículo físico». Allí elige un insumo existente mediante búsqueda, o «Crear insumo» y completa nombre, unidad base, stock inicial, costo por unidad, mínimo y fecha informativa opcional. La selección de un insumo existente muestra su unidad, saldo y CPP; no crea otro saldo ni altera el insumo al guardar el producto. El bloque «Presentación de compra» permite escoger una presentación existente del insumo o crear nombre y cantidad positiva en unidad base; la compra usa luego ese factor, editable por operación. La vista previa dice «1 producto vendido consume 1 [unidad base] de [insumo]». Validar unidad discreta cuando la reventa se vende por piezas; impedir alta sin insumo, presentación válida y receta 1:1. Si se crea insumo y producto juntos, guardar todo en una transacción; el saldo inicial y CPP se registran una sola vez en `movimientos_insumos`. Para un producto de reventa ya creado, editar el insumo vinculado requiere una operación explícita que valide stock y ventas; el alta normal nunca cambia ese vínculo. Estado actual de UI y escritura: `app/admin/_components/TabCatalogo.js::handleCrearProducto`, `app/admin/_components/TabCatalogo.js::TabCatalogo`, `server/repositories/catalogo.repo.js::crearProductoConInsumos`.

**Combos y anulación.** `combo_componentes.componente_producto_id` sigue apuntando al producto comercial; se expanden recetas 1:1 y se agregan requisitos repetidos antes del descuento. `server/repositories/ventas.repo.js::anularMovimientoConPermiso` ya bloquea el ticket con `FOR NO KEY UPDATE` y rechaza `estado = 'anulado'`; se conservan ambos controles. Se quitan sus dos ramas de restitución directa y `restituirLote`; queda una sola restitución física mediante `consumo_venta` de `movimientos_insumos`, con cantidad y costo originales, incluyendo componentes de combo y modificadores. Se mantiene la restitución comercial del cupo del combo. Antes de aceptar venta/anulación nueva, todo consumo debe registrar `movimiento_id`; si falta registro de consumo, se rechaza la anulación para reparar el defecto, sin reconstruir desde la receta actual. Referencias: `server/repositories/ventas.repo.js::registrarVentaCompleta`, `server/repositories/ventas.repo.js::anularMovimientoConPermiso`.

## 3. Presentaciones, vencimiento y conteo

| Decisión de lotes | Diseño para C | Costo incluido en la fase 1 de §7 |
| --- | --- | --- |
| Lotes trazables | Exigir lote en cada movimiento físico y salida, y restituir exactamente el lote consumido; `server/repositories/ventas.repo.js::registrarVentaCompleta` y `server/repositories/ventas.repo.js::restituirLote` requieren correspondencia que hoy no guardan. | Más alcance; no elegido. |
| Vencimiento informativo | `insumos.stock_actual` es el único saldo. `insumos.fecha_vencimiento` guarda la fecha más próxima declarada en la última compra que informe fechas; si no informa ninguna, se conserva la anterior. La compra de insumos acepta fecha opcional y la edición manual exige motivo. El radar lee solo insumos. `server/repositories/inventario.repo.js::registrarCompraInsumo` y `server/repositories/analiticas.repo.js::obtenerRadarVencimientos` requieren adaptación. | Elegido; se pierde selección de lote y FEFO real. |

**Compra y merma.** `presentaciones_stock` pertenece a un `insumo_id`, con nombre y `cantidad_base > 0`. Compra y merma aceptan cantidad de envases y cantidad base total real; guardan `presentacion_id`, nombre y factor efectivo en el movimiento. Una bolsa nominal de 500 g que trae 480 g registra 480 g y factor snapshot 480, sin cambiar la presentación maestra. En varias bolsas con contenido distinto, el factor efectivo es base total/envases. Se valida base positiva y precisión de cuatro decimales; el CPP usa base real y monto total. La merma descuenta con condición atómica `stock_actual >= cantidad_base`. Referencias vigentes: `server/repositories/inventario.repo.js::registrarCompraInsumo`, `server/repositories/inventario.repo.js::registrarMermaInsumo`.

**Conteo.** Registrar envases cerrados **enteros** y sueltos en unidad base; ejemplo: 2 × 170 g + 35 g = 375 g. El ajuste guarda desglose, factor snapshot, delta firmado y saldo resultante. Motivo obligatorio; no duplicar unidades. Un conteo sin delta necesita acta aparte si se requiere constancia. `server/repositories/inventario.repo.js::actualizarInsumo` se separa en ajuste de saldo y ajuste de costo motivado.

**Esquema propuesto para C** (diseño, no SQL aplicado):

```sql
CREATE TABLE presentaciones_stock (
  id BIGSERIAL PRIMARY KEY,
  insumo_id BIGINT NOT NULL REFERENCES insumos(id),
  nombre TEXT NOT NULL,
  cantidad_base NUMERIC(18,4) NOT NULL CHECK (cantidad_base > 0),
  activo INTEGER NOT NULL DEFAULT 1,
  UNIQUE (insumo_id, nombre)
);
CREATE INDEX presentaciones_stock_insumo_idx ON presentaciones_stock(insumo_id);
ALTER TABLE movimientos_insumos
  ADD COLUMN presentacion_id BIGINT REFERENCES presentaciones_stock(id),
  ADD COLUMN cantidad_presentaciones NUMERIC(18,4),
  ADD COLUMN factor_base_snapshot NUMERIC(18,4),
  ADD COLUMN nombre_presentacion_snapshot TEXT,
  ADD COLUMN movimiento_origen_id BIGINT REFERENCES movimientos_insumos(id),
  ADD COLUMN stock_antes NUMERIC(18,4),
  ADD COLUMN cpp_antes NUMERIC(18,6),
  ADD COLUMN conteo_envases_cerrados INTEGER,
  ADD COLUMN conteo_sueltos_base NUMERIC(18,4),
  ADD COLUMN conteo_factor_base_snapshot NUMERIC(18,4);
```

`stock_antes` y `cpp_antes` son obligatorios para nuevas filas `compra` y `inventario_inicial` posteriores a la nueva versión (mediante validación o restricción condicionada al tipo y versión). `inventario_inicial` registra `stock_antes = 0`, `cpp_antes = 0` si crea el saldo; si el alta permite saldo cero, decide de forma uniforme si emite inicio cero. Para filas de prueba anteriores se permite NULL hasta resembrar; ninguna corrección usa una compra sin esos campos. El resto de tipos los deja NULL. Una compra de reemplazo también los llena con la **misma base previa de la compra lógica corregida**, aunque se inserte después de ventas. El vínculo `movimiento_origen_id` apunta al origen corregido y el reverso enlaza origen/reemplazo sin inventar un CPP por vecino. Referencia de estructura vigente: `database/migraciones-tenant.js::ejecutarMigracionesEnPool`.

## 4. Operaciones nuevas y CPP

`corregirCompra({insumoId, compraId, cantidadNueva, costoNuevo, motivo, usuarioId})` corrige un error interno de digitación sin modificar la factura real. Bloquea insumo y compra en una transacción. Acepta la última compra lógica que tuvo efecto de costo, **incluida una fila que ya es reemplazo**; rechaza otra compra o ajuste de costo posterior. Ventas y mermas con CPP constante son admisibles. Para corregir un reemplazo, la cadena anterior queda enlazada y la nueva pareja reemplazo/reverso apunta a ese reemplazo; la vista lógica elige la punta vigente de la cadena. No se editan filas de Kardex ni snapshots de venta. `server/repositories/inventario.repo.js::registrarCompraInsumo` y `server/repositories/inventario.repo.js::verificarIntegridadKardexInsumos` necesitan esta operación.

**Reconstrucción.** Leer `stock_antes` y `cpp_antes` de la **compra objetivo**, nunca el movimiento anterior por ID: entre compra y corrección puede haber ventas con CPP erróneo. Calcular `cpp_nuevo = (stock_antes × cpp_antes + costo_nuevo) / (stock_antes + cantidad_nueva)`, redondeado a seis decimales. Validar cantidad nueva y denominador positivos; `saldo_final = stock_actual + cantidad_nueva − cantidad_original >= 0`. Si baja la cantidad, exigir `stock_actual >= cantidad_original − cantidad_nueva` y actualizar con condición atómica. Cantidad cero es anulación de entrada separada. Las ventas intermedias mantienen `detalle_movimientos.costo_unitario` y su costo de Kardex; registrar la variación de valoración restante sin reescribir CMV pasado. Referencias del cálculo y snapshots vigentes: `server/repositories/inventario.repo.js::registrarCompraInsumo`, `server/repositories/ventas.repo.js::registrarVentaCompleta`.

**Prueba 1, Bs 4500 → 45.** Base: 100 g × Bs 0.25 = Bs 25; compra de 170 g registrada por Bs 4500 produce CPP erróneo `4525/270 = 16.759259`. La corrección lee `stock_antes = 100`, `cpp_antes = 0.25` de la compra, y obtiene `(100×0.25 + 45)/(100+170) = 70/270 = 0.259259` Bs/g. Denominador 270 > 0; si no cambia cantidad, el saldo final sigue 270 g. Referencia de fórmula vigente: `server/repositories/inventario.repo.js::registrarCompraInsumo`.

**Prueba 2, corregir el reemplazo.** Tras la primera corrección se venden 20 g: saldo actual 250 g y costo de esa venta congelado a 0.259259/g. Al corregir el reemplazo de Bs 45 a Bs 50, la fila objetivo conserva `stock_antes = 100`, `cpp_antes = 0.25`, `cantidad = 170`. CPP definitivo `(100×0.25 + 50)/(100+170) = 75/270 = 0.277778` Bs/g. Denominador 270 > 0; `250 + 170 − 170 = 250 >= 0`, y la condición de descuento no exige unidades adicionales porque la diferencia de cantidad es cero. El costo de los 20 g vendidos no cambia. Con disminución de cantidad, se prueba aparte el límite exacto de 250 g y el rechazo por un incremento de consumo superior.

**Asientos y CPP definitivo.** Insertar primero compra de reemplazo (+cantidad nueva) con `stock_resultante` secuencial y CPP **provisional** marcado por vínculo al origen; después `reverso_compra` (−cantidad original) con `stock_resultante` final y `costo_promedio_resultante = cpp_nuevo`. Ambas filas son de una transacción; nunca se expone la primera sin la segunda. El insumo toma el CPP de la fila reverso. La regla de lectura es: si una compra tiene un reverso enlazado, su CPP provisional no es saldo definitivo; el CPP de cierre de esa corrección es el del reverso correspondiente. Una compra corregida de nuevo se resuelve siguiendo la cadena hasta el último reverso confirmado. `obtenerKardexDetallado` y Excel muestran la pareja como una corrección lógica y el CPP de cierre; el verificador suma +nuevo y −original con signo, valida saldos secuenciales de ambas filas y compara `insumos.costo_por_unidad` con el último CPP **de cierre**, nunca con el reemplazo provisional. Pruebas obligatorias en reportes y verificador: una pareja, dos parejas encadenadas y una venta entre ellas; en los tres casos se ve un solo CPP definitivo y no se duplica compra fiscal. Referencias vigentes: `server/repositories/inventario.repo.js::obtenerKardexDetallado`, `server/repositories/inventario.repo.js::verificarIntegridadKardexInsumos`, `server/repositories/reportes.repo.js::obtenerDatosReporteExcel`.

La corrección interna conserva una compra fiscal lógica: RCV toma metadatos y monto de la factura real una vez, y excluye el reverso y las compras de reemplazo como documentos nuevos. La devolución o rectificación fiscal real queda pendiente del contador. Referencia vigente: `server/repositories/reportes.repo.js::obtenerComprasFacturadasRCV`.

## 5. Preparación de bases de prueba y versiones

`database/migraciones-tenant.js::ejecutarMigracionesEnPool` enumera versiones 1–7, comprueba que `schema_migrations` coincida con el prefijo publicado y aplica versiones faltantes en orden dentro de una transacción con advisory lock; las versiones aplicadas no se editan. `database/provisionar-tenant.js::provisionarTenant` aplica esas versiones a la base operativa y actualiza `control_tenants.schema_version`. `scripts/bootstrap-tenant.js::bootstrapTenant` crea base/registro solo si faltan y llama a aprovisionamiento. `scripts/seed_cafeteria.js::sembrarCafeteria` comprueba que la versión del registro coincida con la base y carga el fixture; no recrea ni vacía la base por sí mismo.

| Vía para `cafeteria` en AWS | Efecto sobre la base de prueba desplegada | Costo estimado de implementación |
| --- | --- | --- |
| **Recrear y resembrar (recomendada)** | Tomar snapshot previo; recrear **solo la base operativa de prueba** `cafeteria`, aprovisionarla con versiones publicadas y nuevas, y ejecutar `scripts/seed_cafeteria.js::sembrarCafeteria` adaptado al nuevo modelo. Se pierden tickets, saldos y ajustes de prueba anteriores; el registro de control conserva identidad y se sincroniza su `schema_version` mediante `database/provisionar-tenant.js::provisionarTenant`. El script de semilla no hace el borrado. | **8–14 h** para adaptar fixture, recreación controlada y comprobación; incluido en §7. Tiempo de snapshot/restauración cloud: no estimable sin tamaño y método reales. |
| Conversión de directos por versión nueva | La base de prueba conserva productos y tickets de prueba; una nueva versión convertiría cada directo en insumo, receta 1:1 y saldo inicial, y exigiría ajustar anulaciones de tickets antiguos, reportes y discrepancias de lotes. Aun después hay que retirar lectores antes de borrar tablas. | **24–40 h** adicionales de conversión y verificación, con incertidumbre por contenido de la base de pruebas. |

La premisa elimina el valor de conservar historia de prueba: elegir recrear y resembrar. Antes de **cualquier** borrado de la base desplegada, exigir snapshot verificable y posibilidad de restaurarlo. El diseño no ejecuta ese procedimiento. Si una base se recrea, la versión destructiva forma parte de la secuencia publicada para bases existentes; una base nueva aplica todas las versiones en orden y la semilla solo corre tras `schema_version` actualizado. El recreado de base y registro se planifica con el operador para no dejar al tenant apuntando a una base inexistente. Referencias: `scripts/bootstrap-tenant.js::prepararRegistroTenant`, `database/provisionar-tenant.js::provisionarTenant`, `scripts/seed_cafeteria.js::sembrarCafeteria`.

## 6. Lectores y retirada destructiva

**Orden obligatorio:** (1) nueva versión no destructiva añade presentaciones y metadatos de CPP; (2) desplegar código que no lee ni escribe `producto_lotes`, `movimientos_productos_directos`, `productos.stock` ni `productos.fecha_vencimiento`; resembrar pruebas sobre base apropiada; (3) comprobar que todos los lectores de la tabla siguiente se redujeron a insumos; (4) publicar **otra versión nueva** de `database/migraciones-tenant.js::ejecutarMigracionesEnPool` que elimina `producto_lotes`, `movimientos_productos_directos` y, **solo si la búsqueda final confirma cero lectores**, `productos.stock` y `productos.fecha_vencimiento`. La versión debe quitar antes FK, índices y restricciones dependientes; nunca modificar versiones 1–7. La aplicación posterior se prueba contra esquema sin esas columnas. No se ejecuta aquí.

| Lectores/escritores actuales comprobados | Simplificación exigida antes de eliminar |
| --- | --- |
| `server/repositories/catalogo.repo.js::crearProductoConInsumos`, `server/repositories/catalogo.repo.js::crearProducto`, `server/repositories/catalogo.repo.js::obtenerProductos`, `server/repositories/catalogo.repo.js::actualizarProducto`, `server/repositories/catalogo.repo.js::calcularDisponibilidadProducto` | Alta, edición, disponibilidad y combos usan receta/insumo; retirar lotes, stock y vencimiento de producto. |
| `server/repositories/ventas.repo.js::registrarVentaCompleta`, `server/repositories/ventas.repo.js::restituirLote`, `server/repositories/ventas.repo.js::anularMovimientoConPermiso` | Una rama de consumo y restitución en `movimientos_insumos`; quitar elección/FEFO y función de lote. |
| `server/repositories/inventario.repo.js::registrarCompraProductoDirecto`, `server/repositories/inventario.repo.js::registrarMermaProductoDirecto`, `server/repositories/inventario.repo.js::verificarIntegridadKardexDirecto`, `server/repositories/inventario.repo.js::obtenerKardexDetallado` | Retirar escritores/verificador directos; Kardex detallado consulta solo `movimientos_insumos`. |
| `server/repositories/reportes.repo.js::obtenerDatosReporteExcel`, `server/repositories/reportes.repo.js::generarReporteExcelDesdeDatos`, `server/repositories/reportes.repo.js::obtenerComprasFacturadasRCV` | Compras, mermas, inventario y Kardex cronológico pasan a **una sola rama** de insumos; generador Excel deja de crear hoja directa; RCV lee compras lógicas de insumos y egresos, sin subconsulta de Kardex directo. `server/repositories/reportes.repo.js::generarReporteCSV` conserva exportación de ventas y no necesita tabla directa. |
| `server/repositories/analiticas.repo.js::obtenerSemaforoReposicion`, `server/repositories/analiticas.repo.js::obtenerRadarVencimientos` | Semáforo y radar consultan `insumos.stock_actual` e `insumos.fecha_vencimiento`; radar deja de combinar lotes e insumos. |
| `app/caja/_components/CatalogoProductos.js::CatalogoProductos`, `app/admin/_components/TabCatalogo.js::TabCatalogo`, `app/admin/_components/TabCatalogo.js::handleCrearProducto` | Caja no ofrece selector de lote; catálogo muestra saldo, mínimo y fecha del insumo vinculado, y alta de reventa usa §2. |
| `scripts/seed_cafeteria.js::cargarDatos`, `scripts/seed_cafeteria.js::sembrarCafeteria` | Fixture crea reventa 1:1, compras/mermas de insumo y verifica saldo único; deja de consultar/actualizar lote y Kardex directo. |
| `tests/postgres-migrations.test.js::test`, `tests/postgres-reportes.test.js::test`, `tests/postgres-operacion.test.js::test`, `tests/simulador_integral.js::test` | Cambiar expectativas de tablas, fechas de Kardex directo y asserts de lotes por verificación de insumos. Los nombres de callback `test` indican pruebas registradas, no funciones exportadas. |

La búsqueda textual en `app/`, `components/`, `scripts/` y `tests/` no encontró otro lector SQL de esas dos tablas: `components/` no presentó coincidencias; `app/` y `components/` tampoco llaman a `server/actions/inventario.actions.js::comprarProductoDirectoAction` ni `server/actions/inventario.actions.js::mermaProductoDirectoAction`. Antes de eliminar columnas, repetir búsqueda de `SELECT *`, alias y accesos a objetos `p.stock`/`p.fecha_vencimiento`; la lista de arriba incluye `server/repositories/reportes.repo.js::obtenerDatosReporteExcel`, `server/repositories/catalogo.repo.js::actualizarProducto` y `app/admin/_components/TabCatalogo.js::TabCatalogo`, que impedirían borrarlas hoy. `database/migraciones-tenant.js::ejecutarMigracionesEnPool` crea tablas, restricciones e índices en versiones previas; se retiran solo en una versión nueva.

## 7. Impacto, fases y esfuerzo

Estimaciones de diseño para implementación y verificación local, basadas en funciones de §6; no son mediciones. No incluyen tiempo cloud de snapshot, despliegue ni restauración. Cada fase se ejecuta directamente en chat; modelo recomendado: variante Codex generalista `sol` con esfuerzo medio para UI/reportes y `astra` alto para concurrencia y CPP. El identificador exacto y esfuerzo activos no están expuestos por el runtime. Solo se modifica el documento en esta tarea.

| Fase C sin legado | Archivos y funciones principales | Horas | Criterio de terminado |
| --- | --- | ---: | --- |
| 1. Saldo único, lotes y fixture | `server/repositories/catalogo.repo.js::crearProductoConInsumos`, `server/repositories/catalogo.repo.js::obtenerProductos`, `server/repositories/ventas.repo.js::registrarVentaCompleta`, `server/repositories/ventas.repo.js::anularMovimientoConPermiso`, `server/repositories/analiticas.repo.js::obtenerRadarVencimientos`, `app/admin/_components/TabCatalogo.js::TabCatalogo`, `scripts/seed_cafeteria.js::cargarDatos` | **24–38** | Reventa, combo, venta/anulación y vencimiento usan insumos; fixture nuevo carga. |
| 2. Presentaciones y compras | `server/repositories/inventario.repo.js::registrarCompraInsumo`, `server/repositories/inventario.repo.js::registrarMermaInsumo`, `app/admin/_components/TabKardex.js::handleCompraCPP`, `database/migraciones-tenant.js::ejecutarMigracionesEnPool` | **16–26** | Factor real y fecha opcional producen saldo/CPP esperado. |
| 3. Conteo y corrección | `server/repositories/inventario.repo.js::actualizarInsumo`, `server/repositories/inventario.repo.js::verificarIntegridadKardexInsumos`, `database/migraciones-tenant.js::ejecutarMigracionesEnPool` | **28–44** | Ambos casos de §4 y rechazo de saldo negativo pasan. |
| 4. Lectores y borrado final | `server/repositories/inventario.repo.js::obtenerKardexDetallado`, `server/repositories/reportes.repo.js::obtenerDatosReporteExcel`, `server/repositories/reportes.repo.js::obtenerComprasFacturadasRCV`, `database/migraciones-tenant.js::ejecutarMigracionesEnPool`, pruebas de §6 | **16–28** | Reportes/RCV tienen una rama; esquema final carece de tablas y columnas retiradas. |

**C sin legado: 84–136 h** (incluye 8–14 h de adaptación de fixture y recreación controlada dentro de fases 1 y 4; no sumarlas de nuevo). Riesgo principal: una anulación incompleta o CPP provisional leído como definitivo. La calidad de la banda depende del contenido exacto de las pruebas y de reglas fiscales aún pendientes.

| Opción | Horas por fase y total | Código añadido/eliminado | Riesgo y pérdida para el usuario |
| --- | --- | --- | --- |
| A | Diagnóstico 12–18; lotes 16–28; presentaciones dobles 20–30; conteo/corrección dobles 24–38; reportes 12–20 = **84–134 h** (banda anterior; no revalidada al mismo detalle). | Añade servicio común y dos caminos; elimina selector de lote. | Menor cambio inicial; persisten dos saldos y dos formas de compra. Pierde elección de lote/FEFO. |
| B | **No estimable con fiabilidad** por mapa de FK e identidad de ventas, recetas y modificadores pendiente. | Añade dos tablas nuevas y referencias; reemplaza ambos escritores y lectores. | Mayor superficie de cambio; pierde lote/FEFO y cambia identidad física. |
| C con legado (versión anterior) | Auditoría 12–18; conversión/rama directa/lotes 32–52; presentaciones 16–26; conteo/corrección 24–38; lectores 12–20 = **96–154 h**. | Añade conversión, puente y lectura histórica; retira escritores directos. | Riesgo de conciliación y anulación de ventas antiguas; conserva datos que aquí son pruebas. Pierde lote/FEFO. |
| **C sin legado** | Fases detalladas arriba: **84–136 h**. | Elimina tabla y código de lotes/directos, dos acciones, dos ramas de venta/anulación y lectores duplicados; añade presentación, corrección y UI de reventa. | Riesgo de limpieza y CPP; se pierden exclusivamente datos de prueba recreados. Pierde lote/FEFO, conserva modalidad de reventa visible. |

**Recomendación única: C sin legado.** A puede solaparse en horas, pero conserva dos saldos, dos verificadores y dos ramas de reportes que `server/repositories/ventas.repo.js::registrarVentaCompleta`, `server/repositories/inventario.repo.js::verificarIntegridadKardexDirecto` y `server/repositories/reportes.repo.js::obtenerDatosReporteExcel` ya duplican. La ausencia de datos reales elimina el costo funcional de preservar ese historial. La conversión por versión se reserva solo si se descubre un dato que sí deba conservarse; esa premisa requeriría revisar el diseño.

## 8. Criterios confirmados y pendiente

1. **H1:** lotes → vencimiento informativo en insumos; sin FEFO ni selector. Referencias actuales: `app/caja/_components/CatalogoProductos.js::CatalogoProductos`, `server/repositories/ventas.repo.js::registrarVentaCompleta`.
2. **H2:** corregir solo la última compra con efecto de costo, incluido un reemplazo; ventas intermedias conservan costo congelado. Referencias actuales: `server/repositories/inventario.repo.js::registrarCompraInsumo`, `server/repositories/ventas.repo.js::registrarVentaCompleta`.
3. **H3:** envases cerrados enteros más sueltos en unidad base. Referencia actual: `server/repositories/inventario.repo.js::actualizarInsumo`.
4. **H4:** fecha informativa más próxima declarada en la última compra; editable manualmente con motivo. Si la compra no declara fecha, conservar la anterior. Referencias actuales: `server/repositories/inventario.repo.js::registrarCompraInsumo`, `server/repositories/analiticas.repo.js::obtenerRadarVencimientos`.
5. **H5:** rectificación fiscal pendiente del contador; la corrección interna no genera otra factura ni cambia CMV pasado. Referencia actual: `server/repositories/reportes.repo.js::obtenerComprasFacturadasRCV`.

No quedan preguntas de conversión de datos reales bajo la premisa confirmada. La extensión de rendimiento por insumo se posterga: el factor de presentación describe contenido comprado, y la merma utilizable requiere movimiento explícito. Referencias del punto de enlace vigente: `server/repositories/inventario.repo.js::registrarCompraInsumo`, `server/repositories/catalogo.repo.js::asignarIngredienteReceta`.
