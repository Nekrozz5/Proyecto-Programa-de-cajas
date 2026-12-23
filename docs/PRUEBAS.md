# Pruebas del POS

Usa esta página para preparar el entorno y ejecutar las suites. Consulta la
[matriz de cobertura](calidad/MATRIZ_COBERTURA.md) para localizar una regla y sus
aserciones, la [estrategia](calidad/ESTRATEGIA_PRUEBAS.md) para escoger el nivel de
prueba y los [procedimientos manuales](calidad/PRUEBAS_MANUALES.md) para las
comprobaciones en navegador o con servicios externos.

## Facturación v12 sin conexión al proveedor

Las pruebas usan datos sintéticos. No cargan `.env.local` con los comandos siguientes.
En Bash, desde la raíz, ejecuta la primera línea para las unitarias fiscales.
La segunda requiere `POSTGRES_TEST_URL` exportada con la base de mantenimiento
`postgres` de un clúster exclusivo de pruebas y permiso `CREATEDB`. El fixture
crea y elimina sus propias bases. Si falta la variable, los casos fiscales de
integración se omiten y el resultado queda sin verificar.

```bash
node --test tests/unit/{facturabo-adapter,construccion-factura}.test.js
node --test --test-concurrency=1 tests/integration/postgres-{emision-fiscal-v12,conciliacion-fiscal,anulacion-fiscal,confirmacion-fiscal-v11,contabilidad-v10,reportes-fase-c,reportes}.test.js
```

| Nivel | Alcance |
| --- | --- |
| Unitarias | Construcción con CI o NIT, efectivo o QR, restricciones de productos, cantidades y centavos. Adaptador, errores, claves y aborto a los 15 segundos con reloj controlado. |
| Integración PostgreSQL | Venta por repositorio, solicitud, intentos, confirmación auditada, concurrencia, ventana de 29 días, ajustes y aislamiento entre dos negocios. Incluye las regresiones v10, v11 y de reportes. |
| Dobles HTTP | `tests/fixtures/fiscal/` inyecta `fetchImpl` y bloquea el `fetch` global. Una llamada inesperada, ausente o con otra clave falla incluso si el procesador captura el error. Tanto `simulada` como `emitida` se prueban con respuestas locales. |

Los recorridos conectados se documentan en las
[pruebas manuales con proveedor fiscal](calidad/PRUEBAS_MANUALES.md#m22) y en
[Contabilidad D v12](CONTABILIDAD_D_V12.md).

## Pruebas automatizadas

Instala las dependencias con `npm ci` y usa la versión de Node.js 22 fijada en
el [Dockerfile](../Dockerfile), que también usa GitHub Actions.

| Comando | Suite y resultado esperado |
| --- | --- |
| `npm test` o `npm run test:unit` | Ejecuta las pruebas unitarias de `tests/unit/` sin PostgreSQL, Chromium ni `.env.local`. |
| `npm run test:postgres` | Ejecuta la integración de `tests/integration/` sobre bases temporales. Informa cuántos archivos pasaron o fallaron. |
| `npm run test:e2e` | Prepara un servidor Next y bases temporales, y ejecuta las pruebas de `tests/e2e/` en Chromium. |
| `npm run simular` | Ejecuta el flujo comercial y de auditoría, y genera `tests/reporte_simulacion.*`. |
| `npm run test:coverage` | Ejecuta las mismas unitarias e imprime la cobertura por archivo y el total. |
| `npm run test:all` | Ejecuta unitarias, integración PostgreSQL, simulación y E2E en ese orden. Devuelve el código del primer comando que falla y detiene la secuencia. |
| `npm run docs:check` | Comprueba enlaces locales, referencias de la matriz y scripts npm vigentes. |
| `npm run imports:check` | Comprueba los límites de imports del árbol de trabajo respecto a `HEAD`. |

Antes `npm test` era un alias del simulador. Ahora ejecuta las unitarias.
Para recorrer el flujo comercial, usa `npm run simular`. Los informes
`tests/reporte_simulacion.md` y `tests/reporte_simulacion.json` indican los
escenarios ejecutados, aprobados, fallidos y omitidos. Un escenario obligatorio
omitido, repetido o fallido hace que el proceso termine con error. El simulador
compara importes finales en centavos y conserva la precisión del stock y del CPP.
Para un rechazo esperado, el simulador comprueba también el motivo devuelto.
Una excepción con otro mensaje puede fallar aunque la operación se rechace.
Si una suite falla, ejecuta las suites siguientes por separado para conocer
su resultado. Con `npm run test:all` quedan sin ejecutar tras el primer fallo.

Los ejecutores de Node descubren recursivamente archivos `*.test.js`, ordenan
sus rutas y devuelven un error si la suite está vacía. La integración ejecuta
cada archivo en un proceso separado, de uno en uno, e informa los fallos al
terminar el recorrido. Playwright descubre los escenarios dentro de
`tests/e2e/` y devuelve un error cuando la ejecución no encuentra pruebas.

### Integración, simulación y E2E

Configura `POSTGRES_TEST_URL` con la base de mantenimiento `postgres` de un
clúster exclusivo de pruebas y un rol con permiso `CREATEDB`. Puedes exportar
la variable o definirla en `.env.local`. Indica el servidor en la URL o usa
un socket privado como en el ejemplo de WSL.
El fixture rechaza otras bases y parámetros como `database`, `dbname` y
`options`. Las pruebas crean y eliminan bases propias. `npm run test:postgres`
falla antes de ejecutar la suite si `POSTGRES_TEST_URL` falta, está vacía o
contiene solo espacios.
Para E2E, instala Chromium con
`npx playwright install chromium`.

Para verificar un árbol de trabajo en una copia temporal, incluye los archivos
nuevos de la fase y las dependencias dentro de la raíz de Next. Turbopack
puede rechazar un enlace a `node_modules` que apunte fuera de esa raíz.
Usa la URL del clúster aislado e inicia la copia sin los archivos de entorno
operativos. Los dobles HTTP fiscales y los recibos internos de Chromium
permiten comprobar los recorridos locales con datos sintéticos.

```bash
npm run test:all
```

### Ciclo comercial del POS en Chromium

Los escenarios A–I se ejecutan con el servidor temporal de `test:e2e`.
El fixture crea un negocio por escenario con sus propios operadores, estación,
productos e insumos. Cada terminal se empareja en el navegador. Las ventas,
anulaciones, movimientos de efectivo y cierres se registran desde la interfaz.
Las comprobaciones de persistencia usan conexiones de solo lectura a las bases
temporales. Los negocios arrancan con recibos internos y sin destinatarios de
correo verificados. El servidor E2E limita a tres las conexiones de cada pool
operativo para compartir el clúster desechable durante la suite completa.

Los casos A–I del ciclo comercial se identifican en la
[matriz de cobertura](calidad/MATRIZ_COBERTURA.md#caja-cobro-y-anulaciones),
incluida la [descarga de reportes](calidad/MATRIZ_COBERTURA.md#reportes-fiscalidad-y-correo).

Con `POSTGRES_TEST_URL` apuntando al clúster de pruebas, ejecuta cada escenario
en un proceso independiente y después la suite completa. Cambia la letra del
filtro para ejecutar un solo caso. `--retries=0` desactiva los reintentos,
también cuando se ejecuta en CI.

```bash
for caso in A B C D E F G H I; do
  npm run test:e2e -- --retries=0 --grep "${caso} ·" || exit 1
done
npm run test:e2e -- --retries=0
```

### Reapertura desde una copia

En el clúster desechable, usa clientes `pg_dump` y `pg_restore` de la
misma versión principal que el servidor. Para cubrir todas las pruebas de
restauración usa un socket privado en `POSTGRES_TEST_URL`. Las pruebas de
integración que lo requieren indican una omisión si el destino usa TCP.

```bash
NODE_ENV=test node --test --test-concurrency=1 tests/integration/postgres-restore.test.js
npm run test:e2e -- --retries=0 recuperacion-pos.spec.js
```

El primer comando verifica el control, los dos negocios y los cortes antes y
después de actualizar v29 a v30 con S3 simulado. Comprueba el rechazo de
sesiones y accesos en una copia previa a las bajas, el turno del otro negocio,
las diferencias de stock, secuencias y operaciones posteriores al diagnóstico.
El segundo recupera un dump local en una base nueva del mismo lote. La aplicación
ya está arrancada y solo recibe la conexión del destino para ese negocio.
El ingreso debe devolver 503 sin entregar cookie. Un cambio de precio confirmado
en otra conexión entre la instantánea y `pg_dump` debe bloquear la autorización.
Tras conciliar el precio, el ensayo comprueba el selector con cookie inválida.
En Chromium el cajero debe ingresar, cobrar el precio vigente y descontar una
unidad solo en la copia. El evento `reapertura_pos` informa los milisegundos de
recuperación funcional y antigüedad del corte. Consulta los
[objetivos de recuperación](RESPALDOS_S3.md#aceptación-por-negocio).

### Interrupciones de conexión

Usa la copia aislada descrita arriba. El servidor y las bases se preparan con datos de prueba. Los recorridos interrumpen la conexión de Chromium y simulan una respuesta perdida.

```bash
npm run test:unit
npm run test:postgres
npm run test:e2e -- --retries=0 conexion.spec.js delivery.spec.js tickets-termicos.spec.js ventas-en-espera.spec.js
npm run build
```

Las [pruebas de conexión](VENTAS_OFFLINE.md#pruebas) comprueban el bloqueo, la recuperación sin envío automático, la conservación de datos anteriores y el rechazo de importaciones. La prueba fiscal de concurrencia se detiene en la solicitud registrada en PostgreSQL.

### Conciliación de importes y costos

- Las [unitarias de dinero](../tests/unit/dinero.test.js) comprueban escala,
  empates y reversibilidad. Las de [CPP](../tests/unit/costos-cpp.test.js),
  [consumo](../tests/unit/consumo-domain.test.js) y [prorrateo](../tests/unit/costos-prorrateo.test.js)
  comprueban factores, acumulación por insumo, costos fraccionarios y desempates.
- La [integración de operación](../tests/integration/postgres-operacion.test.js)
  contrasta líneas fraccionarias, pagos, aportes, egresos, cierre y reapertura. La de
  [inventario](../tests/integration/postgres-inventario-fase1.test.js) verifica
  compras, corrección, conteo, saldo con signo y persistencia del Kardex.
- La [integración de reportes](../tests/integration/postgres-reportes.test.js)
  contrasta turno, Excel y CSV, con descuentos de pocos centavos,
  costos congelados, CMV por ticket, cambios de CPP y anulaciones.
- [Cobros en Chromium](../tests/e2e/cobros.spec.js) usa líneas de cantidad
  entera para comparar el carrito con cabecera, detalle y pagos. La prueba de
  [interrupciones](../tests/e2e/conexion.spec.js) comprueba la ausencia de ventas
  sin red y el cobro único tras perder la respuesta.
  El fixture `consultar` usa transacciones de solo lectura para aserciones.
  `fijarPrecio` escribe solo el precio de un producto en la base temporal
  del escenario con una transacción explícita de escritura.
  Un cobro con descuento exige completar el motivo antes de enviar el formulario.

### Códigos de barras en el catálogo

En una copia aislada con el clúster de prueba, el primer comando comprueba
el formato, la migración v29 a v30, la instalación desde cero, el conflicto
entre dos escrituras y la consulta autenticada en dos negocios. El segundo
recorre el alta, la búsqueda exacta, el conflicto y la edición en Chromium
a 360 px. El teclado simula el sufijo Enter. El ensayo con equipo físico
figura en [M12](calidad/PRUEBAS_MANUALES.md#m12).

```bash
NODE_ENV=test node --test --test-concurrency=1 tests/unit/barras.test.js tests/integration/postgres-{migrations,barras}.test.js
npm run test:e2e -- --retries=0 catalogo-barras.spec.js
```

### Lector de códigos en la caja

En otra copia aislada con PostgreSQL temporal, ejecuta las pruebas de la cola
y el recorrido de caja con el teclado de Chromium. El filtro exige el nombre
completo del archivo para separar estas lecturas del alta en administración.

```bash
NODE_ENV=test node --test tests/unit/captura-barras.test.js
npm run test:e2e -- --retries=0 '[/]barras.spec.js'
```

Los dos negocios usan el mismo ID local y el mismo código. En el primero,
dos cafés, un jugo y un sándwich grande deben producir un movimiento por
Bs 101,50 y saldos de 8, 0 y 9. En el segundo se retienen respuestas del
servidor para comprobar el foco, el cobro, el corte y la reapertura. Registra
el ensayo USB por separado según [M12](calidad/PRUEBAS_MANUALES.md#m12).

### Lotes de etiquetas

En una copia aislada con PostgreSQL desechable, [INV-019](calidad/MATRIZ_COBERTURA.md#inventario-catálogo-y-costos)
comprueba dos copias de `000123` y un código interno, los formatos comerciales,
las bajas, las sesiones de dos negocios y la reversión ante competencia.
En Chromium a 360 px se cambia un precio, se pierde la respuesta de asignación,
se reintenta y se leen los códigos en caja tras recargar. Para la impresión,
Chromium guarda el documento del POS con sus estilos de impresión. PDFium lo
rasteriza y ZXing lee las barras a 203 y 300 dpi. Se usan los textos recuperados
para la captura en caja. Las pruebas comparan también las versiones de las
filas y el estado comercial tras cancelar, imprimir y reimprimir. El ensayo
físico se registra en [M12](calidad/PRUEBAS_MANUALES.md#m12), que distingue
la impresión en tinta y lectura óptica con cámara de la captura automática
con lector USB y sufijo Enter.

```bash
NODE_ENV=test node --test --test-concurrency=1 tests/unit/{etiquetas,impresion-etiquetas}.test.js tests/integration/postgres-{etiquetas,barras}.test.js
npm run test:e2e -- --retries=0 etiquetas.spec.js
```

### Migraciones y aprovisionamiento

Con el clúster aislado y la URL de mantenimiento exportada, ejecuta la suite
completa con `npm run test:postgres`. Para comprobar solo estos cuatro archivos
sin cargar `.env.local`, usa el siguiente comando desde la raíz.

```bash
NODE_ENV=test node --test --test-concurrency=1 tests/integration/postgres-{migrations,provisioning,contabilidad-v10,confirmacion-fiscal-v11}.test.js
```

`conBasesPostgres` crea cada base desde `template0`, verifica su nombre y
aparta las conexiones de control y negocios heredadas durante la prueba.
Al finalizar cierra los pools, elimina solo las bases creadas y restaura el
entorno. Un caso provoca una aserción fallida y comprueba en `pg_database`
que desaparecieron ambas bases.

Los fixtures de `tests/fixtures/migrations/` construyen cada punto de partida
aplicando las migraciones originales en orden. La preparación histórica solo
se habilita con `POSTGRES_TEST_URL` fuera de producción y exige una base
temporal vacía. Tras insertar datos sintéticos,
el ejecutor habitual aplica todas las pendientes. Se comprueban las versiones
consecutivas y las fechas de aplicación anteriores. El destino común es v30,
según [`VERSION_VIGENTE`](../tests/fixtures/migrations/index.js#L6). En
la aplicación local 3.13.3, el catálogo de plataforma usa control v3 con
extensiones de laboratorio para el alta. El registro
`control_tenants.schema_version` debe coincidir con la operativa.

| Origen | Comprobaciones al aplicar el historial vigente |
| --- | --- |
| Vacía | Rollback, concurrencia, tablas y restricciones iniciales. |
| v7 | Lotes y stock directo originales, archivo de productos y combos, compra de insumo conservada. |
| v11 | Solicitudes históricas emitidas y pendientes, sin solicitudes para recibos ni negocios sin facturación. |
| v12 | Venta previa con valores offline predeterminados, solicitud e intento fiscal conservados. |
| v13 | Venta offline y fecha de sincronización intactas, restricciones del Kardex, rollback y reintento. |
| v28 | [Servicios](../tests/integration/postgres-servicios.test.js#L22) parte del esquema de cupos y aplica las pendientes. Costos de servicios se introdujo en v29. |
| v29 | Productos activos y bajas con código nulo y datos fiscales intactos. Fallo tras el DDL, reversión, reintento, validación y unicidad. |
| v30 | Reaplicación sin cambiar el historial, códigos, importes ni fechas. |

El aprovisionamiento contrasta `control_tenants.schema_version` con el
historial de dos negocios. [Alta](../tests/integration/postgres-alta.test.js#L389)
comprueba la recuperación y la versión registrada. [M53](calidad/PRUEBAS_MANUALES.md#m53)
comprueba el alta en Chromium y [M58](calidad/PRUEBAS_MANUALES.md#m58) repite el
recorrido hasta la apertura en un lote separado. Las pruebas contables y de confirmación fiscal
también se ejecutan en dos bases operativas distintas. El CLI de producción
siempre aplica todas las migraciones pendientes.

### Cobertura unitaria

El [ejecutor nativo de Node.js 22](https://nodejs.org/docs/latest-v22.x/api/test.html#collecting-code-coverage)
imprime porcentajes de líneas, ramas y funciones con
`--experimental-test-coverage`. La ejecución solo exige que las pruebas pasen.
El informe incluye los archivos JavaScript cargados bajo `server/` y
`database/`, y el script `scripts/backup-postgres.js`. El alcance inicial
comprende dominio de consumo, costos y fiscalidad, utilidades de sesión, SMTP e
IP, reportes, repositorios, resolución de tenants y secretos, configuración
del pool PostgreSQL y respaldo.

Los porcentajes se refieren a los archivos de esas capas que cargan las
unitarias. Los módulos que no se cargan quedan fuera del informe, al igual
que las dependencias, `.next/` y otras salidas de compilación, los archivos
de pruebas y sus fixtures. El informe se muestra en la terminal.

### Pruebas de sesión en WSL

Si ya tienes un clúster PostgreSQL exclusivo para pruebas, exporta su `POSTGRES_TEST_URL` en la terminal y ejecuta el siguiente comando. `node --test` por sí solo no carga `.env.local`.

```bash
node --test tests/unit/sesiones-fail-closed.test.js tests/integration/postgres-sesiones-admin.test.js
```

`sesiones-fail-closed.test.js` simula el registro de sesión y comprueba el rechazo si la consulta no devuelve una fila válida. `postgres-sesiones-admin.test.js` distingue registro activo, ausente, expirado y revocado en bases temporales independientes. La expiración del registro se comprueba con un JWT vigente. Otro caso verifica el token en un proceso Node independiente con el mismo secreto de prueba y las mismas bases temporales.

Si el servidor configurado en `.env.local` también aloja las bases del POS, ejecuta este bloque desde la raíz del repositorio en WSL, con tu usuario habitual. Requiere `python3`, `pg_config` y los binarios del servidor PostgreSQL. Inicia un clúster temporal accesible solo por socket privado, pasa su URL al proceso de pruebas y lo elimina al terminar. El bloque deja `.env.local` intacto.

```bash
python3 - <<'PY'
import os
import pwd
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

env = {'PATH': os.environ['PATH'], 'LC_ALL': 'C'}
binarios = Path(subprocess.check_output(['pg_config', '--bindir'], env=env, text=True).strip())
usuario = pwd.getpwuid(os.getuid()).pw_name
puerto_socket = 55401

with TemporaryDirectory(prefix='pos-pruebas-', dir='/tmp') as temporal:
    datos = Path(temporal) / 'data'
    subprocess.run([binarios / 'initdb', '-D', datos, '-U', usuario,
                    '--auth-local=peer', '--auth-host=scram-sha-256',
                    '--no-locale', '--encoding=UTF8'], env=env, check=True)
    pg_ctl = [binarios / 'pg_ctl', '-D', datos, '-w']
    opciones = (f"-c listen_addresses='' -c unix_socket_directories={temporal} "
                f"-c unix_socket_permissions=0700 -p {puerto_socket}")
    subprocess.run([*pg_ctl, '-l', Path(temporal) / 'postgres.log', '-o', opciones, 'start'],
                   env=env, check=True)
    try:
        conexion = urlencode({'host': temporal, 'port': puerto_socket, 'user': usuario})
        resultado = subprocess.run(
            ['node', '--test', 'tests/unit/sesiones-fail-closed.test.js',
             'tests/integration/postgres-sesiones-admin.test.js'],
            env={**env, 'NODE_ENV': 'test', 'POSTGRES_TEST_URL': 'postgresql:///postgres?' + conexion},
        )
    finally:
        subprocess.run([*pg_ctl, '-m', 'fast', 'stop'], env=env, check=True)
    raise SystemExit(resultado.returncode)
PY
```

## Verificaciones de calidad en GitHub Actions

El workflow [Quality](../.github/workflows/quality.yml) corre en pull requests,
pushes a `main` y ejecuciones manuales. Publica siete checks independientes.

| Check | Comando |
| --- | --- |
| Build | `npm run build` |
| Unitarias y cobertura | `npm run test:coverage` |
| Documentación | `npm run docs:check` |
| Límites de imports | `npm run imports:check` |
| PostgreSQL | `npm run test:postgres` |
| Simulación | `npm run simular` |
| E2E Chromium | `npm run test:e2e` |

Cada job de integración, simulación o E2E recibe su propio servicio PostgreSQL
16 desechable en el runner. `POSTGRES_TEST_URL` apunta a la base de mantenimiento `postgres` en
`127.0.0.1`, con un puerto asignado al job y credenciales exclusivas del
contenedor de CI. Las suites crean bases temporales a partir de esa conexión.
El comando de cobertura ejecuta las unitarias una vez sin PostgreSQL. El
resumen del job recoge líneas, ramas y funciones de los archivos que la suite
carga dentro de `server/**/*.js`, `database/**/*.js` y `scripts/backup-postgres.js`,
sin umbral de aprobación. E2E instala Chromium y sus dependencias antes de
iniciar el fixture. Consulta el log de cada check para ver el resultado del
comando o el fallo de preparación.

En un PR, la revisión de imports compara el resultado de la fusión con la
revisión base del PR. En un push a `main`, usa la revisión anterior al push.
La ejecución manual compara el commit con su primer padre. Para reproducir
un rango localmente, ejecuta `npm run imports:check -- --base HEAD^` o indica
el SHA de la base del PR. El comando enumera los cruces previos y falla si
encuentra una dependencia nueva o redirigida que infrinja los
[límites de imports](../CODING_STANDARDS.md).

La revisión documental abarca los Markdown de la raíz, `docs/` y la plantilla
de PR. Revisa enlaces de archivo, anclas, rangos de líneas y las rutas de
prueba de la matriz. Comprueba los scripts vigentes que se citan en prosa,
código en línea o comandos de shell. En una referencia histórica o futura,
coloca `<!-- docs-check: historical -->` o `<!-- docs-check: future -->` en
una línea propia antes del bloque, separado con una línea en blanco, para
omitir la comprobación de comandos en ese bloque. Para un ejemplo enteramente
ilustrativo usa `<!-- docs-check: example -->`. Los comandos de
`docs/archive/` se consideran históricos y sus enlaces siguen verificándose.

## Ventas de mostrador y envíos por mototaxi

Exporta `POSTGRES_TEST_URL` para el clúster de pruebas y ejecuta estos comandos desde la raíz.

```bash
NODE_ENV=test node --test tests/integration/postgres-delivery.test.js
npm run test:e2e -- --retries=0 delivery.spec.js
```

## 9. Reportes y Exportación Multiformato

[Procedimiento de verificación de reportes](calidad/PRUEBAS_MANUALES.md#m09).

## 10. Notificaciones Automáticas por Correo Electrónico

[Procedimiento con SMTP externo](calidad/PRUEBAS_MANUALES.md#m10).
