# Seguridad del repositorio

Inventario verificado el 13 de diciembre de 2026: configuración y brechas comprobadas en esta revisión.

| Herramienta o control | Configuración | Cuándo corre | Comando o acción exacta |
| --- | --- | --- | --- |
| Exclusiones de secretos y respaldos | `.gitignore` | Al preparar archivos con Git | `git check-ignore -v .env.local backups/ ejemplo.sql ejemplo.dump .aws/` |
| Exclusiones del contexto Docker | `.dockerignore` | Al construir una imagen | `docker build .` |
| Plantillas de entorno con placeholders | `.env.example`, `.env.production.example` | Referencia manual | Revisión de archivos; no hay comando configurado |
| Gitleaks | `.github/workflows/security.yml`, `.githooks/pre-commit` | Push y pull request: commits nuevos; lunes y manual: historial completo; hook activo en el clon verificado | `docker run --rm -v "$PWD:/repo:ro" ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f git --redact --log-opts="$REVISION_RANGE" /repo`; para historial completo, `docker run --rm -v "$PWD:/repo:ro" ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f git --redact /repo` |
| Hook pre-commit | `.githooks/pre-commit` | Antes de cada commit con `core.hooksPath=.githooks`; si Docker no está disponible, avisa y permite continuar | `docker run --rm --network none -v "$PWD:/repo:ro" -w /repo ghcr.io/gitleaks/gitleaks:v8.30.1 git --pre-commit --staged --redact --no-banner` |
| Betterleaks | `.github/workflows/security.yml` | Push y pull request: commits nuevos; lunes y manual: historial completo | `docker run --rm -v "$PWD:/repo:ro" ghcr.io/betterleaks/betterleaks:v2.0.0-rc.16@sha256:f75270a15a9c65bdc85c2e78c74409bee8f10d030b6e9045c09d59a3b92321f8 git /repo --revision="$REVISION_RANGE" --redact`; para historial completo, `docker run --rm -v "$PWD:/repo:ro" ghcr.io/betterleaks/betterleaks:v2.0.0-rc.16@sha256:f75270a15a9c65bdc85c2e78c74409bee8f10d030b6e9045c09d59a3b92321f8 git /repo --redact` |
| Semgrep | `.github/workflows/security.yml` | Push, pull request, lunes y manual | `docker run --rm -v "$PWD:/src:ro" -w /src semgrep/semgrep:1.189.0@sha256:2408c330d17e5454690bb878ecbe48161ca20dca131c763128f0dc4b01e27d40 semgrep scan --config p/security-audit --error .` |
| CodeQL | `.github/workflows/security.yml` | Push, pull request, lunes y manual; requiere Code scanning habilitado | `github/codeql-action/init@819595899d1cfe1cc8699600736abce75d59edb3` y `github/codeql-action/analyze@819595899d1cfe1cc8699600736abce75d59edb3`, JavaScript/TypeScript, `security-extended` |
| OWASP Dependency-Check | `.github/workflows/security.yml`, `security/dependency-check-suppressions.xml` | Push, pull request, lunes y manual | `npm ci --ignore-scripts` y `docker run --rm -v "$PWD:/src:ro" -v "$PWD/dependency-check-report:/report" owasp/dependency-check-action@sha256:dda68c99698090afe2e97247e7040b043ad82b3f5b467d74e4a64c1f310cde0b --project programa-cajas --scan /src/package-lock.json --scan /src/node_modules --suppression /src/security/dependency-check-suppressions.xml --format HTML --out /report --failOnCVSS 7 --nvdDatafeed 'https://dependency-check.github.io/DependencyCheck_Builder/nvd_cache/nvdcve-{0}.json.gz'` |
| Grype | Job `Grype container image` de `.github/workflows/security.yml` | Push, pull request, lunes y manual | `grype docker-archive:runner.tar --fail-on high` |
| SonarQube Cloud | `.github/workflows/security-services.yml` | Push, pull request, lunes y manual, solo con variables y token configurados | `SonarSource/sonarqube-scan-action@v8.3.0` |
| Snyk | `.github/workflows/security-services.yml` | Push, pull request, lunes y manual, solo con token configurado | `npm install --global snyk`; `snyk test --file=package.json --severity-threshold=high` |
| npm audit | Sin hook ni workflow propio | Manual | `npm audit --omit=dev --json` |
| Dependabot | `.github/dependabot.yml` | Semanal: npm de raíz, GitHub Actions y Docker | Configuración automática de GitHub; sin comando local |

El 14 de diciembre de 2026 se verificó que este clon tiene `core.hooksPath=.githooks` en su configuración local y que `.githooks/pre-commit` es ejecutable. La activación se configura por clon con `git config core.hooksPath .githooks` y se puede comprobar con `git config --local --get core.hooksPath`. Si Docker no está disponible, el hook avisa que el escaneo fue omitido y deja continuar el commit.

En la revisión del 13 de diciembre, `.git/hooks/` contenía solo ejemplos. No existían `.pre-commit-config.yaml`, `.husky/`, `lefthook.yml`, `.gitleaks.toml`, `.gitleaksignore` ni `.npmrc`. No había binarios locales de Gitleaks o Betterleaks en el PATH de WSL; por ello no se ejecutó un escaneo local del árbol ni del historial en esa revisión. No se encontró una allowlist de Gitleaks; `security/dependency-check-suppressions.xml` limita su excepción a `exceljs@4.4.0` y diez CVE identificados, con vencimiento. El [registro de escaneos](ESCANEOS_SEGURIDAD.md) recoge las ejecuciones. `grep -rnE "addImage|WorkbookReader|WorkbookWriter" server app scripts components lib` no encontró usos de esas rutas.

`npm audit --omit=dev --json` encontró 5 vulnerabilidades moderadas, 0 altas y 0 críticas; no mostró paquetes high/critical. El inventario por nombre sensible de `git ls-files` devolvió `.env.example`, `.env.production.example` y `cdk.context.json`; las coincidencias de `backup` corresponden a archivos de código/configuración con ese término en el nombre, no a respaldos de datos. `cdk.context.json` se conserva versionado (CDK recomienda hacerlo); sus claves de nivel superior son `availability-zones:account=919800783621:region=us-east-2` y `availability-zones:account=195920580707:region=us-east-2`. Ninguna coincide con `secret|password|token|credential`; no se encontraron claves con nombres de credenciales.

## Brechas frente a los controles solicitados

- Escaneo de secretos en el hook pre-commit. Requiere activar el hook en cada clon y tener Docker disponible para escanear el contenido en staging.
- Check en CI: existen escaneo de secretos, análisis estático y auditoría de dependencias; los servicios opcionales dependen de credenciales y CodeQL de la configuración de GitHub.
- Auditoría de dependencias: OWASP está en CI; `npm audit` figura solo como comando manual documentado.
- Dependabot: configurado en `.github/dependabot.yml` para npm, GitHub Actions y Docker con frecuencia semanal.
- Exclusión de dumps: `.gitignore` cubre `backups/`, `*.bak`, `*.backup`, `*.dump` y `*.sql`.
- Archivo de contexto CDK versionado: se conserva versionado (CDK recomienda hacerlo); no se encontraron claves con nombres de credenciales.
- SonarQube Cloud y Snyk requieren configuración disponible para la ejecución. Si falta, el resumen de GitHub Actions indica **omitido** para el servicio correspondiente y su job de escaneo aparece omitido.
- Revisión estática: Semgrep y CodeQL están configurados; SonarQube Cloud es opcional.

## Artefactos del build y escaneo de imagen

El `Dockerfile` fija por digest las imágenes de Node.js y Alpine. Mantén la misma rama de Alpine en ambas para que los módulos nativos usen la misma libc. Las etapas `builder` y `production-deps` usan `npm ci` con el mismo `package-lock.json`. La segunda omite las dependencias de desarrollo. El `runner` recibe el binario de Node y las dependencias de producción sin incluir los gestores de paquetes de Node.

APK instala los paquetes firmados de la rama de Alpine seleccionada, incluido el cliente PostgreSQL 16. Las revisiones pueden variar al reconstruir sin caché. BuildKit verifica el SHA-256 del paquete de certificados de RDS con `ADD --checksum`. La compilación comprueba que el usuario de ejecución pueda cargar Sharp y ejecutar `pg_dump` y `pg_restore`.

**Grype container image** construye `runner` para `linux/amd64` y exporta la imagen por su ID local a `runner.tar` en el directorio temporal del job. Grype actualiza su base, registra su fecha y analiza ese archivo. **El job falla por hallazgos de severidad alta o crítica, incluso sin parche**, y también ante errores del escáner. Dependency-Check aplica su propio umbral CVSS 7 y actualiza los datos NVD desde el [feed del proyecto](https://github.com/dependency-check/DependencyCheck_Builder).

Dependabot revisa semanalmente npm, las acciones fijadas por SHA y la base Docker. Quality y Dependency-Check leen la versión de Node.js del `Dockerfile`. Al actualizar imágenes de servicios y comandos de CI, revisa sus digests manualmente. Si rota el paquete de certificados, verifica la nueva descarga antes de reemplazar el SHA-256.

Desde la raíz del repositorio, consulta el log de **Grype container image** para el último commit local. GitHub Actions solo incluye los cambios que ya llegaron a GitHub.

```bash
(
  set -e
  run_id=$(gh run list --workflow security.yml --commit "$(git rev-parse HEAD)" --limit 1 \
    --json databaseId --jq '.[0].databaseId // empty')
  if [[ -z "$run_id" ]]; then
    echo "Este commit aún no tiene una ejecución de Security scans."
    exit 1
  fi
  job_id=$(gh run view "$run_id" --json jobs \
    --jq '.jobs[] | select(.name == "Grype container image") | .databaseId')
  if [[ -n "$job_id" ]]; then
    gh run view --job "$job_id" --log
  else
    echo "Grype no figura en la ejecución $run_id."
  fi
)
```

Comprueba el digest de la base, el hash del lockfile, las versiones instaladas, el ID de la imagen, la versión de Grype y sus hallazgos. El [código de salida 2](https://oss.anchore.com/docs/guides/vulnerability/filter-results/#set-failure-thresholds) indica que se alcanzó el umbral.

## Controles de aplicación y despliegue

El `Dockerfile` ejecuta la imagen final con `USER node`; `.dockerignore` excluye `.env*`, `.git` y `backups`. `infra/lib/ecs-stack.js` entrega credenciales mediante `secrets` tanto a la aplicación como a la tarea de migración; sus bloques `environment` contienen configuración operativa sin valores sensibles.

`SMTP_ENCRYPTION_KEY` es obligatoria para cifrar y descifrar las contraseñas SMTP. En AWS se guarda en Secrets Manager. Las tareas de reemplazo necesitan la clave con la que se cifraron las contraseñas. Si se pierde, las contraseñas almacenadas quedan ilegibles y deben ingresarse de nuevo. Las variables de respaldo `SMTP_USER` y `SMTP_PASS`, si se usan, también se inyectan como secretos. Al migrar datos de un negocio, comprueba el cifrado de las contraseñas existentes.

`server/lib/sesion.js` verifica la firma `HS256` y la expiración (`exp`) del JWT de la cookie `pos_session` con `HttpOnly`. La firma acredita la integridad y el origen del token. Su contenido sigue siendo legible. Los controles de acceso consultan al usuario activo y su rol vigente. Las contraseñas se verifican por separado con bcrypt (10 rondas). Cajeros usan un PIN numérico de al menos cuatro dígitos. Los perfiles administrativos y técnicos usan contraseñas de al menos ocho caracteres con letra y número. Las credenciales de `developer` se generan por negocio durante el aprovisionamiento y se muestran una sola vez.

Al emitir una sesión de `developer`, `propietario` o `admin`, el servidor añade un `sid` al JWT y registra la sesión en `sesiones_admin` de la base operativa. Para aceptar el token deben coincidir tenant, `sid` y usuario, la fila debe tener `expira_en` futura y `revocada_en` nula. La función de servidor `revocarSesionesAdministrativas` marca las sesiones de un usuario o de todo el tenant. El cierre de sesión en `/api/auth` limpia la cookie. Otro proceso puede verificar la sesión con el mismo `SESSION_SECRET` y acceso a las mismas bases. La vigencia es de 15 minutos para `developer`, 30 para `propietario` y `admin`, y 8 horas para `user`, cuyo acceso también exige un dispositivo POS activo.

Para cajeros, el servidor comprueba el usuario activo, el dispositivo POS
activo y la revisión de sesión de ese operador en el negocio. La baja
interrumpe el acceso. La reactivación de laboratorio registra un comprobante
inmutable de cupos en la misma transacción y cambia la revisión. La sesión
anterior y las credenciales emitidas sin revisión requieren un ingreso nuevo.
La [integración de cupos](../tests/integration/postgres-cupos.test.js#L231)
comprueba el rechazo entre procesos y el aislamiento entre negocios.

Antes de actualizar, verifica el historial hasta v30, incluidos los comprobantes
de cupos introducidos en v28, y completa el reemplazo de todos los emisores y
validadores antes de reanudar la operación. Para recuperar el turno abierto,
usa **Salir** e ingresa de nuevo en la misma terminal vinculada, como se
comprueba en [M51](calidad/PRUEBAS_MANUALES.md#m51). La reactivación real
queda sujeta a las [verificaciones de destino](calidad/PRUEBAS_MANUALES.md#matriz-de-preparación-para-publicar).

En producción, la cookie de sesión usa `Secure` cuando la conexión se identifica como HTTPS. El servidor considera `x-forwarded-proto` y, cuando falta, la URL de la petición. Las cookies de los perfiles administrativos y técnicos son de sesión, sin `Max-Age`. El detector de inactividad de la interfaz solicita el cierre de sesión tras 15 minutos.

En producción, `instrumentation.js` comprueba la configuración de arranque mediante `server/lib/secretos.js`. Exige `SESSION_SECRET` de al menos 32 caracteres y valida `DEVELOPER_PASSWORD` si la variable heredada está presente.

### Sesiones tras una recuperación

Cada sesión del POS lleva una huella firmada de la base, la relación de usuarios
y la generación de acceso del negocio. El servidor comprueba el registro activo
incluso si el proceso ya tiene una conexión abierta. La incorporación previa al
alta tiene alcance separado y comprueba la identidad física de su base y usuarios.
Las cookies anteriores a esta versión requieren nuevo ingreso una vez. Las
recuperaciones autorizadas posteriores cambian solo la generación del negocio
afectado. La pantalla de caja ignora cookies inválidas y permite volver a entrar.

Antes de activar esta versión, sigue el [procedimiento de recuperación](RESPALDOS_S3.md#autorización-de-una-base-recuperada).
Una restauración de datos sobre las mismas tablas o un retroceso físico de
todo el clúster puede conservar las identidades. Mantén esos destinos aislados.

### Límites de inicio de sesión

`server/repositories/auth.repo.js` guarda los fallos de credenciales en `login_intentos` de la base operativa del negocio.

| Contador | Fallos en una ventana de 15 minutos | Bloqueo al alcanzar el umbral |
| --- | --- | --- |
| Cuenta, por tenant y nombre de usuario normalizado | 20 | 15 minutos |
| IP, compartido por las cuentas de esa base operativa cuando el límite por IP está habilitado | 5 | 15 minutos |

La ventana se mide desde el primer fallo. Mientras el bloqueo esté vigente, los siguientes intentos reciben `429`, incluso con la clave correcta. Al vencer el bloqueo o una ventana sin bloqueo, la siguiente comprobación elimina el contador vencido. La validación exitosa de credenciales limpia el contador de la cuenta y el de la IP si se usó.

El repositorio habilita el contador por IP cuando `TRUST_PROXY`, tras quitar espacios de los extremos y convertir a minúsculas, vale `true`. La extracción de IP en `server/lib/ip-cliente.js` exige el valor literal `TRUST_PROXY=true`. `CLIENT_IP_HEADER` admite `x-forwarded-for` (por defecto, con la última IP de la lista), `cf-connecting-ip` y `x-real-ip`. El proxy debe controlar el valor que usa la aplicación. Si la extracción devuelve `default`, los intentos se agrupan bajo `ip:default` cuando el contador IP está habilitado. Esto incluye cabeceras ausentes, inválidas o no admitidas. Si el contador IP está deshabilitado, se aplica solo el límite por cuenta.

### Límites de emparejamiento POS

El canje de códigos de emparejamiento usa claves `emparejar:*` propias en `login_intentos`. El límite es de 20 fallos por tenant y 5 por IP válida, con 15 minutos de ventana y 15 minutos de bloqueo. Cuando la extracción de IP devuelve `default`, se aplica solo el contador del tenant. Un canje exitoso limpia el contador de su IP cuando existe. El contador del tenant vence según su ventana o bloqueo.

## Identidad del dueño de AdmiCash

El panel empieza apagado. La base de control admite un único titular incluso
pendiente o bloqueado. Las cuentas de negocios, incluido `developer`, y soporte
carecen de acceso. El ensayo de identidad es independiente de las pantallas.

### Preparación privada

1. Verificar destino, autorización de mantenimiento, ausencia de colisión con el
   slug `panel`, respaldo de control y restauración ensayada. En un control vacío
   preparar primero el registro habitual con `npm run migrate:control`. Sobre ese
   registro, `npm run migrate:control -- --plataforma` aplica la evolución central.
   Conciliar la versión 1 en `plataforma_migraciones` y el mismo inventario de
   negocios, estados y versiones operativas. Ante fallo comprobar la reversión
   antes de reintentar. Para retirar el servicio apagar el panel y preservar el
   esquema y los eventos.
2. Separar al propietario del esquema, al ejecutor del alta y al rol web. Reservar
   DDL al primero y la inserción del titular a mantenimiento. La web necesita
   lectura de control e identidad, actualización de contraseña, factor, paso,
   estado y permisos iniciales, operación de retos, sesiones, reservas y límites
   e inserción de eventos. Denegarle borrado de identidades, edición del historial
   y propiedad de objetos. Verificar los privilegios en destino antes de abrir
   tráfico. La migración no crea roles ni otorga accesos.
3. Inyectar `PANEL_SESSION_KEY` y `PANEL_TOTP_KEY_V1`, cada una de 32 bytes
   aleatorios independientes en hexadecimal minúsculo. Separarlas del POS, del
   ingreso, de las acciones y de SMTP. Compartirlas solo entre instancias del
   mismo entorno. La semilla usa AES-256-GCM v1 ligado al UUID. Custodiar las
   claves aparte del respaldo. Antes de rotar, preparar lectura de ambas versiones,
   recifrar y comprobar en una copia antes de retirar la anterior. El lector actual
   solo acepta v1. Cambiar la clave de sesión, el origen o NODE_ENV invalida las
   sesiones y también los verificadores de retos y reservas. Planificar primero
   la reposición privada.
4. Verificar al titular fuera de banda. Su gestor privado debe alimentar
   `node scripts/inicializar-plataforma.js` por una tubería protegida con un único
   objeto JSON. Incluir `base` (nombre de control verificado), `origen` (igual a
   `PANEL_ORIGEN`), `usuario` (3–64 letras ASCII minúsculas, números, puntos o
   guiones bajos o medios), `password` (exclusiva, al menos 15 caracteres sin
   contar espacios extremos, máximo 72 bytes UTF-8, bcrypt de coste 12) e
   `invitacion` (32 bytes aleatorios nuevos en hexadecimal minúsculo). Entregar
   la invitación al titular en privado. Evitar argumentos, archivos, historial,
   registros y capturas. El CLI solo comunica el estado. Si vence el alta inicial,
   `node scripts/inicializar-plataforma.js --renovar-pendiente` exige la misma
   cuenta pendiente, su contraseña y otra invitación. No reactiva cuentas.
5. Toda acción requiere el host del panel y Origin exacto. En HTTPS exigir ingreso
   verificado y sustitución de cabeceras externas. Mantener respuestas privadas
   fuera de cachés y trazas. `prepararIngresoPlataforma` entrega una prueba CSRF y
   fija la cookie de intento. En cada paso enviar la última prueba como `csrf`.
   Para el alta enviar usuario, contraseña e invitación a `inscribirPlataforma`.
   Guardar la semilla directamente en el autenticador y enviar el primer código a
   `confirmarInscripcionPlataforma`. Guardar las ocho reservas mostradas una sola
   vez fuera del dispositivo. Nunca enviar la semilla a un generador de QR externo.

### Acceso y pérdida del dispositivo

- Tras preparar el ingreso, enviar usuario y contraseña a `iniciarSesionPlataforma`.
  Solo `verificarFactorPlataforma` concede sesión. Se acepta un TOTP de seis
  cifras del intervalo actual de 30 s y se descartan los intervalos ya usados.
  Sincronizar los relojes. Tras confirmar la inscripción esperar al siguiente
  intervalo para ingresar. Referencias en [otplib](https://github.com/yeojz/otplib)
  y [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238).
- Los retos vencen a los 5 minutos. Cinco fallos en 15 minutos bloquean 15 minutos
  la fase por titular y, cuando se dispone de ella, por IP confiable. Alta e ingreso
  comparten el límite de contraseña. El éxito limpia los contadores aplicables.
- La cookie opaca `__Host-admicash_panel` usa Secure, HttpOnly, SameSite Strict,
  ruta raíz y ningún Domain. El HTTP local autorizado usa `prueba_admicash_panel`.
  Véase la [guía de sesiones de OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
  El servidor comprueba estado, permiso, revocación, 15 minutos de inactividad y
  máximo absoluto de 30 minutos. Cerrar todas o cambiar la contraseña requiere
  MFA de hace menos de 5 minutos. Volver a ingresar si venció ese plazo. Ambas
  operaciones revocan sesiones y retos. El cierre individual revoca solo la sesión
  presentada. Si falla control, verificar el cierre al recuperar servicio.
- Desde un dispositivo limpio, preparar e iniciar el ingreso con la contraseña.
  En el segundo paso usar una reserva en `recuperarPlataforma`. Esto invalida el
  factor perdido, todas las sesiones, retos y reservas anteriores. Inscribir la
  semilla nueva, confirmar el TOTP, custodiar las nuevas reservas e iniciar desde
  cero. El código consumido y el resto del lote anterior deben fallar.
- **Pérdida total o reinscripción interrumpida.** Suspender el acceso al panel y
  abrir un incidente privado. Con autorización específica, mantenimiento debe
  pasar al mismo UUID a estado `bloqueada` en control, verificar el evento
  `bloquear` y la revocación de sesiones, retos y reservas. Correlacionar con el
  registro externo del custodio. Conservar evidencia sin secretos. Verificar al
  titular por canales independientes establecidos previamente. Mantener el
  bloqueo hasta disponer de un procedimiento privado autorizado y auditado
  para reinscribir ese UUID. Quedan excluidos soporte, cuentas de negocio,
  restablecimiento web, otra alta y restauración de sesiones antiguas.
- **Ensayo sintético.** Con autorización y el [clúster temporal por socket](PRUEBAS.md#pruebas-de-sesión-en-wsl),
  ejecutar `npm run test:unit` y `npm run test:postgres`. La [prueba de identidad](../tests/integration/postgres-identidad-plataforma.test.js)
  simula las cabeceras y cookies de Next, compite por una reserva, comprueba las
  sesiones anteriores, intenta repetir el canje y prueba el bloqueo de custodia.
  Verificar aparte el ingreso HTTPS y la entrega privada antes de activar el panel.
