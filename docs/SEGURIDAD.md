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

El `Dockerfile` comparte una base Node.js Bookworm fijada por versión y digest entre `builder` y `runner`. Ambas etapas usan `npm ci` con `package-lock.json`. BuildKit verifica el SHA-256 de la clave PGDG y del paquete de certificados de RDS con `ADD --checksum` (sintaxis Dockerfile 1.6 o posterior).

APT usa una instantánea fechada de Debian y versiones exactas de los tres paquetes del archivo PGDG. Verifica las firmas de ambos repositorios. La excepción de caducidad se limita al índice histórico de `bookworm-security`. Para incorporar parches, actualiza la fecha de la instantánea y revisa las versiones PGDG.

**Grype container image** construye `runner` para `linux/amd64` y exporta la imagen por su ID local a `runner.tar` en el directorio temporal del job. Grype actualiza su base, registra su fecha y analiza ese archivo. **El job falla por hallazgos de severidad alta o crítica, incluso sin parche**, y también ante errores del escáner. Dependency-Check aplica su propio umbral CVSS 7 y actualiza los datos NVD desde el [feed del proyecto](https://github.com/dependency-check/DependencyCheck_Builder).

Dependabot revisa semanalmente npm, las acciones fijadas por SHA y la base Docker. Quality y Dependency-Check leen la versión de Node.js del `Dockerfile`. Al actualizar imágenes de servicios y comandos de CI, revisa sus digests manualmente. Si rota la clave PGDG o el paquete de certificados, verifica la nueva descarga antes de reemplazar el SHA-256.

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

`SMTP_ENCRYPTION_KEY` es obligatoria para cifrar y descifrar las contraseñas SMTP y se guarda en Secrets Manager. Si se pierde, las contraseñas almacenadas quedan ilegibles y deben ingresarse de nuevo.

Las sesiones se validan en `server/lib/sesion.js` con JWT HttpOnly y hash bcrypt; los permisos salen del token validado en servidor. El arranque invalida tokens administrativos anteriores mediante `INSTANCE_BOOT_ID`. El límite de solicitudes usa IP (`cf-connecting-ip` con `TRUST_PROXY`) y cuenta. Las cookies se adaptan al acceso desde PC y móvil; `app/layout.js` establece `notranslate` y los endpoints de caja responden con `Cache-Control: no-store`. Las credenciales de developer se generan por negocio durante el aprovisionamiento y se muestran una sola vez.
