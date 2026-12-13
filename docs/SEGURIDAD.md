# Seguridad del repositorio

Inventario verificado el 13 de diciembre de 2026: configuración y brechas comprobadas en esta revisión.

| Herramienta o control | Configuración | Cuándo corre | Comando o acción exacta |
| --- | --- | --- | --- |
| Exclusiones de secretos y respaldos | `.gitignore` | Al preparar archivos con Git | `git check-ignore -v .env.local backups/ ejemplo.sql ejemplo.dump .aws/` |
| Exclusiones del contexto Docker | `.dockerignore` | Al construir una imagen | `docker build .` |
| Plantillas de entorno con placeholders | `.env.example`, `.env.production.example` | Referencia manual | Revisión de archivos; no hay comando configurado |
| Gitleaks | `.github/workflows/security.yml`, `.githooks/pre-commit` | Push y pull request: commits nuevos; lunes y manual: historial completo; hook disponible, pendiente de activación | `docker run --rm -v "$PWD:/repo:ro" ghcr.io/gitleaks/gitleaks:v8.30.1 git --redact --log-opts="$REVISION_RANGE" /repo`; para historial completo, `docker run --rm -v "$PWD:/repo:ro" ghcr.io/gitleaks/gitleaks:v8.30.1 git --redact /repo` |
| Hook pre-commit | `.githooks/pre-commit` | Disponible tras `git config core.hooksPath .githooks`; omite el escaneo si Docker no está disponible | `docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1 git --pre-commit --staged --redact --no-banner /repo` |
| Betterleaks | `.github/workflows/security.yml` | Push y pull request: commits nuevos; lunes y manual: historial completo | `docker run --rm -v "$PWD:/repo:ro" ghcr.io/betterleaks/betterleaks:v2.0.0-rc.16 git /repo --revision="$REVISION_RANGE" --redact`; para historial completo, `docker run --rm -v "$PWD:/repo:ro" ghcr.io/betterleaks/betterleaks:v2.0.0-rc.16 git /repo --redact` |
| Semgrep | `.github/workflows/security.yml` | Push, pull request, lunes y manual | `docker run --rm -v "$PWD:/src:ro" -w /src semgrep/semgrep:1.189.0 semgrep scan --config p/security-audit --error .` |
| CodeQL | `.github/workflows/security.yml` | Push, pull request, lunes y manual; requiere Code scanning habilitado | `github/codeql-action/init@v4` y `github/codeql-action/analyze@v4`, JavaScript/TypeScript, `security-extended` |
| OWASP Dependency-Check | `.github/workflows/security.yml`, `security/dependency-check-suppressions.xml` | Push, pull request, lunes y manual | `npm ci --ignore-scripts`; luego `docker run --rm -v "$PWD:/src:ro" -v "$PWD/dependency-check-report:/report" owasp/dependency-check-action:latest --project programa-cajas --scan /src/package-lock.json --scan /src/node_modules --suppression /src/security/dependency-check-suppressions.xml --format HTML --out /report --failOnCVSS 7 --noupdate` |
| SonarQube Cloud | `.github/workflows/security-services.yml` | Push, pull request, lunes y manual, solo con variables y token configurados | `SonarSource/sonarqube-scan-action@v8.3.0` |
| Snyk | `.github/workflows/security-services.yml` | Push, pull request, lunes y manual, solo con token configurado | `npm install --global snyk`; `snyk test --file=package.json --severity-threshold=high` |
| npm audit | Sin hook ni workflow propio | Manual | `npm audit --omit=dev --json` |
| Dependabot | `.github/dependabot.yml` | Semanal: npm de raíz, GitHub Actions y Docker | Configuración automática de GitHub; sin comando local |

El hook está disponible en `.githooks/pre-commit`, pero esta tarea no lo activó con `git config core.hooksPath .githooks`; si Docker no está disponible, avisa y omite el escaneo. `.git/hooks/` contiene solo ejemplos. No existen `.pre-commit-config.yaml`, `.husky/`, `lefthook.yml`, `.gitleaks.toml`, `.gitleaksignore` ni `.npmrc`. No hay binarios locales de Gitleaks o Betterleaks en el PATH de WSL; por ello no se ejecutó un escaneo local del árbol ni del historial. No se encontró una allowlist de Gitleaks; `security/dependency-check-suppressions.xml` limita su excepción a `exceljs@4.4.0` y diez CVE identificados, con vencimiento. El [registro de escaneos](ESCANEOS_SEGURIDAD.md) existe. `grep -rnE "addImage|WorkbookReader|WorkbookWriter" server app scripts components lib` no encontró usos de esas rutas.

`npm audit --omit=dev --json` encontró 5 vulnerabilidades moderadas, 0 altas y 0 críticas; no mostró paquetes high/critical. El inventario por nombre sensible de `git ls-files` devolvió `.env.example`, `.env.production.example` y `cdk.context.json`; las coincidencias de `backup` corresponden a archivos de código/configuración con ese término en el nombre, no a respaldos de datos. `cdk.context.json` se conserva versionado (CDK recomienda hacerlo); sus claves de nivel superior son `availability-zones:account=919800783621:region=us-east-2` y `availability-zones:account=195920580707:region=us-east-2`. Ninguna coincide con `secret|password|token|credential`; no se encontraron claves con nombres de credenciales.

## Brechas frente a los controles solicitados

- Escaneo de secretos: existe en CI y el hook está disponible, pero requiere activación; si Docker falta, el hook omite el escaneo. Esta revisión no midió hallazgos locales ni históricos.
- Hook pre-commit: disponible en `.githooks/pre-commit`; activación pendiente con `git config core.hooksPath .githooks`.
- Check en CI: existen escaneo de secretos, análisis estático y auditoría de dependencias; los servicios opcionales dependen de credenciales y CodeQL de la configuración de GitHub.
- Auditoría de dependencias: OWASP está en CI; `npm audit` figura solo como comando manual documentado.
- Dependabot: configurado en `.github/dependabot.yml` para npm, GitHub Actions y Docker con frecuencia semanal.
- Escaneo de imagen de contenedor: no se encontró configuración.
- Exclusión de dumps: `.gitignore` cubre `backups/`, `*.bak`, `*.backup`, `*.dump` y `*.sql`.
- Archivo de contexto CDK versionado: se conserva versionado (CDK recomienda hacerlo); no se encontraron claves con nombres de credenciales.
- Snyk y Sonar omiten sus pasos si no hay token; el job queda en verde sin escanear.
- Revisión estática: Semgrep y CodeQL están configurados; SonarQube Cloud es opcional.

## Controles de aplicación y despliegue

El `Dockerfile` ejecuta la imagen final con `USER node`; `.dockerignore` excluye `.env*`, `.git` y `backups`. `infra/lib/ecs-stack.js` entrega credenciales mediante `secrets` tanto a la aplicación como a la tarea de migración; sus bloques `environment` contienen configuración operativa sin valores sensibles.

`SMTP_ENCRYPTION_KEY` es obligatoria para cifrar y descifrar las contraseñas SMTP y se guarda en Secrets Manager. Si se pierde, las contraseñas almacenadas quedan ilegibles y deben ingresarse de nuevo.

Las sesiones se validan en `server/lib/sesion.js` con JWT HttpOnly y hash bcrypt; los permisos salen del token validado en servidor. El arranque invalida tokens administrativos anteriores mediante `INSTANCE_BOOT_ID`. El límite de solicitudes usa IP (`cf-connecting-ip` con `TRUST_PROXY`) y cuenta. Las cookies se adaptan al acceso desde PC y móvil; `app/layout.js` establece `notranslate` y los endpoints de caja responden con `Cache-Control: no-store`. Las credenciales de developer se generan por negocio durante el aprovisionamiento y se muestran una sola vez.
