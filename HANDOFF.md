# Relevo del proyecto — 2026-12-07

**Registro histórico:** este relevo refleja el estado del 7 de diciembre y no
describe la rama ni el despliegue actuales. Para el estado vigente, consulta el
[README](README.md), la [v10 contable](docs/CONTABILIDAD_B_V10.md) y la
[evidencia de AWS dev](docs/EVIDENCIA_RDS_ECS_DEV.md). La v10 es una corrección
común para cualquier negocio; «tenant» solo indica que cada uno tiene una base
de datos aislada.

## 1. Resumen del proyecto

- POS web y control de cajas para negocios de trabajadores independientes: ventas, turnos, arqueo ciego, inventario, reportes y administración. `docs/diseno-inventario-v2.md` afirma que aún no hay clientes ni datos reales; confirmación externa actual: **NO VERIFICADO**.
- Stack del repositorio: Next.js 16 (App Router), React 19, Node.js 22 en Docker, PostgreSQL 16.13 con `pg`, Tailwind CSS 3 y componentes `components/ui/`; AWS CDK 2, ECS Fargate, RDS, S3, Secrets Manager y ALB. Fuentes: `package.json`, `Dockerfile`, `infra/`.

## 2. Estado actual

- Rama: `feat/inventario-fase1a`; último commit: `3477f3d5fd166507cc5b94682fea23b38c4ec40b` — `feat(inventario): presentaciones, conteo y saldo único`.
- App: `3.5.0` en HEAD; `3.5.7` en `package.json` local **sin commit**. Esquema operativo definido: migración **9** (`database/migraciones-tenant.js`); esquema de control sin número de versión (`database/migraciones-control.js`). Versión **aplicada** en RDS: **NO VERIFICADO**; la prueba PITR del 2026-11-30 encontró versión 5 en un punto histórico.
- `git status` al actualizar este archivo: 13 archivos modificados; sin seguimiento `HANDOFF.md`, `deploy/lib/aws-guard.sh`, `scripts/bootstrap-tenant-migration.js` y `tests/backup-error.test.js`. La rama está `0` commits delante y `0` detrás de `origin/feat/inventario-fase1a` según referencias locales; estado remoto actual: **NO VERIFICADO**. Preservar estos cambios ajenos.

## 3. Arquitectura (máximo diez líneas)

- Una aplicación compartida; `control_tenants` en `control_plane` y una base PostgreSQL operativa por negocio: `database/postgres.js`, `server/tenancy/tenant-registry.js`.
- Tenant resuelto por subdominio y contexto de petición: `server/tenancy/tenant-context.js`, `server/tenancy/request-context.js`.
- Roles `user` (cajero), `admin`, `propietario` y `developer`; sesión/autorización: `server/lib/sesion.js`, `server/actions/_wrapper.js`.
- Caja/POS: `app/caja/`, `server/actions/turnos.actions.js`, `server/actions/ventas.actions.js`.
- Administración, catálogo e inventario: `app/admin/`, `server/actions/catalogo.actions.js`, `server/actions/inventario.actions.js`.
- Consumo, costos y consultas SQL: `server/domain/`, `server/repositories/`.
- APIs: `app/api/`; migraciones separadas: `database/migraciones-control.js`, `database/migraciones-tenant.js`.
- Infraestructura: `infra/bin/`, `infra/lib/`; operación: `deploy/`, `scripts/`.

## 4. Infraestructura y despliegue

- Región declarada: `us-east-2`. CDK define `ProgramaCajasNetworkDev`, `ProgramaCajasDatabaseDev` (RDS privado, TLS obligatorio, retención deseada de 7 días), `ProgramaCajasEcsDev` (Fargate + ALB HTTP) y, por separado, `ProgramaCajasBackupDev` (S3). ECR usa `programa-cajas`; secretos: `programa-cajas/dev/app`, `programa-cajas/dev/rds-master`, prefijo `programa-cajas/dev/tenants`, `programa-cajas/dev/restore-admin` y, en cambios locales, `programa-cajas/dev/migrations/cafeteria` y `programa-cajas/dev/cloudflared-token`.
- Evidencia histórica en `docs/EVIDENCIA_RDS_ECS_DEV.md`: red/RDS/ECS/ALB y backup S3 desplegados en la cuenta anterior `919800783621`; un dump por cada uno de dos tenants y restauración lógica/PITR probadas el 2026-11-30. Al cierre, RDS estaba detenido, ECS en 0 tareas y ALB provisionado. El inventario actual de recursos con costo y la decisión de apagado de esa cuenta quedan pendientes de revisión por el usuario desde la consola.
- El relevo anterior registró `ProgramaCajasBackupDev` y el bucket de destino `programa-cajas-dev-tenant-backups-195920580707` como desplegados y configurados el 2026-12-07, con `cdk diff` sin cambios; no hay evidencia independiente versionada de esa comprobación. Estado vivo del bucket, red, RDS y ECS en el destino: **NO VERIFICADO**.
- Los scripts locales `deploy/aws-dev.sh` y `deploy/push-ecr.sh` fijan `AWS_PROFILE=jairo-admin`, comprueban identidad y rechazan credenciales AWS exportadas mediante `deploy/lib/aws-guard.sh`. Revisar este acoplamiento si se migra a IAM Identity Center. Si el destino es una cuenta de administración: **NO VERIFICADO**.
- Ingreso: ALB HTTP de desarrollo; `cloudflared` es sidecar opcional en CDK. DNS, dominio, HTTPS público y validación del túnel pendientes según `docs/AWS-DEV.md`; no retirar ALB antes de comprobar túnel y tráfico. Despliegue previsto: `deploy/push-ecr.sh` y `deploy/aws-dev.sh up`, con `docker info`, identidad AWS, imagen versionada y revisión de diff previos.
- Variables esperadas **solo nombres**: `NODE_ENV`, `PORT`, `TENANCY_MODE`, `TENANT_HOST_SUFFIX`, `ALLOWED_ORIGINS`, `AWS_REGION`, `TENANT_SECRETS_PROVIDER`, `CONTROL_DATABASE_URL`, `TENANT_DATABASE_URLS_JSON`, `PG_SSL`, `PG_SSL_CA`, `PG_POOL_MAX`, `SESSION_SECRET`, `DEVELOPER_PASSWORD`, `SMTP_ENCRYPTION_KEY`, `TRUST_PROXY`, `CLIENT_IP_HEADER`, `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, `BACKUP_S3_BUCKET`, `POSTGRES_TEST_URL`; otras opciones en `.env.production.example`.

## 5. Trabajo hecho y pendiente por fases

| Fase | Estado / referencia | Criterio de terminado |
| --- | --- | --- |
| Inventario v2: saldo único, reventa 1:1, presentaciones, conteo, Kardex y retiro de lotes/directos | Hecho en código, `75f034b`, `f6458a4`, `3477f3d` | Migración 9 y flujos de compra, venta, anulación, conteo y reportes verificados en base nueva y existente; ejecución actual: **NO VERIFICADO**. |
| Migración PostgreSQL con rol dedicado por tenant | En curso, cambios locales en `scripts/bootstrap-tenant-migration.js`, `infra/lib/ecs-stack.js`, `deploy/aws-dev.sh` | Tarea de `cafeteria` migra a v9; rol web conserva solo permisos necesarios; reintento y aislamiento comprobados. |
| Riesgos PostgreSQL: sesiones, desafíos POS, pools y aislamiento | Hecho en código, `e89bc44`, `7b07f1e`, `95f5898` | Suites de autenticación, concurrencia y dos tenants pasan; ejecución con cambios locales: **NO VERIFICADO**. |
| Backups lógicos por tenant en S3 y restauración | Hecho y probado históricamente, `95f5898`, `b1f3711`; nuevo diagnóstico de `pg_dump`/errores de permisos en cambios locales de `scripts/backup-postgres.js` y `tests/backup-error.test.js` | Revisar redacción de stderr y permisos de `/app/backups`; probar backup real de `cafeteria`, cotejar SHA-256 y ensayar restauración aislada en destino; ejecución allí: **NO VERIFICADO**. |
| Cloudflare Tunnel y dominio | Pendiente; sidecar opcional en `infra/lib/ecs-stack.js`, guía `docs/AWS-DEV.md` | DNS/HTTPS, subdominio tenant, salud del conector e IP de cliente validados; después se decide retirar ALB. |
| Retención RDS de siete días y reconciliación IaC | En curso, `c5a90ad`; cambio directo y PITR documentados el 2026-11-30 | Plantilla y estado efectivo coinciden a 7 días sin reemplazar la instancia ni perder TLS; change set revisado y ejecutado con barrera de reemplazo. |
| Piloto de producción | Pendiente, `docs/ESTADO_MIGRACION_CLOUD.md` | Dominio, secretos, SMTP, alarmas, respaldo/restauración y pruebas funcionales del tenant validados antes del corte. |

## 6. Decisiones y motivo

- PostgreSQL único, una base por negocio: aislamiento y respaldo/restauración independientes (`docs/ADR-001-POSTGRES-ONLY.md`).
- Inventario sin migrar historia de prueba: el diseño afirma que no hay datos reales que conservar; exige snapshot verificable antes de borrar cualquier base desplegada (`docs/diseno-inventario-v2.md`).
- `insumos.stock_actual` es el único saldo físico; reventa = receta 1:1 y producto conserva identidad comercial (`database/migraciones-tenant.js`, `server/domain/consumo.js`).
- Vencimiento informativo en insumo, sin FEFO/lotes: evita un historial de lotes incompleto (`docs/diseno-inventario-v2.md`).
- Pagos mixtos sí: `movimientos_pagos` separa efectivo y QR; el vuelto sale del efectivo (`database/migraciones-tenant.js`, `README.md`).
- Venta a crédito: no figura entre métodos de pago permitidos por el esquema; decisión comercial «no por ahora»: **NO VERIFICADO**.
- ALB para desarrollo y Tunnel como ingreso público previsto: migración gradual con validación antes de retirar ALB (`docs/CONTRATO_INFRA_AWS.md`).

## 7. Problemas, riesgos y deuda técnica (por gravedad)

1. **Alto:** RDS tuvo cambio directo de retención 1→7 días; CloudFormation sigue con drift. El change set de reconciliación marcó recreación condicional de RDS y modificación del grupo de parámetros; **no ejecutarlo sin resolver esa barrera** (`docs/EVIDENCIA_RDS_ECS_DEV.md`).
2. **Alto:** El relevo anterior advirtió que el perfil local `default` apunta a root; estado actual de ese perfil, claves de acceso y MFA: **NO VERIFICADO**. Comprobarlos antes de operaciones AWS y evitar usar root; los scripts locales fijan `jairo-admin`.
3. **Alto:** Cambios locales agregan migración privilegiada para la cuenta de destino; red, RDS, ECS y la tarea de migración allí no están verificados. Revisar permisos, secreto de migración, reintentos y que la tarea web no reciba credenciales maestras.
4. **Alto:** No está comprobado que el RDS actual tenga esquema v9 ni que sus datos de prueba sean prescindibles; snapshot y verificación antes de migración destructiva (`database/migraciones-tenant.js`).
5. **Medio:** Recursos con costo de la cuenta anterior y tipo de cuenta del destino: **NO VERIFICADO**. Comprobar inventario y decidir qué apagar; si se migra a Identity Center, revisar la identidad fija de `jairo-admin` en los scripts.
6. **Medio:** Falta probar un backup real de `cafeteria` en el bucket de destino y verificar su SHA-256. Los cambios locales capturan stderr de `pg_dump` y redactan datos sensibles; revisar esa redacción antes de desplegar.
7. **Medio:** Cloudflare y HTTPS comercial no están validados; ALB sigue siendo ingreso/costo de desarrollo. `CLIENT_IP_HEADER=cf-connecting-ip` solo tras cerrar ingreso directo al ALB (`docs/AWS-DEV.md`).
8. **Medio:** SMTP, alarmas, login POS en pantalla y claves públicas al emparejar requieren validación cloud (`docs/ESTADO_MIGRACION_CLOUD.md`).
9. **Bajo:** `docs/diseno-inventario-v2.md` aún se presenta como propuesta y `docs/ESTADO_MIGRACION_CLOUD.md`/`docs/CONTRATO_INFRA_AWS.md` contienen estados anteriores al código actual; consultar código e historial antes de usarlos como estado vigente.

## 8. Siguiente paso concreto

- Cerrar la migración de `cafeteria` con rol dedicado que está sin commit: revisar `scripts/bootstrap-tenant-migration.js`, `database/provisionar-tenant.js`, `infra/lib/ecs-stack.js`, `deploy/aws-dev.sh`, `deploy/lib/aws-guard.sh`, `Dockerfile` y `docs/AWS-DEV.md`; comprobar migración a v9, reintento, aislamiento y permisos del servicio web. Revisar también `scripts/backup-postgres.js` y `tests/backup-error.test.js` antes de crear la imagen. Verificación sugerida bajo demanda: `node --check scripts/bootstrap-tenant-migration.js`, `bash -n deploy/aws-dev.sh deploy/push-ecr.sh deploy/lib/aws-guard.sh`, `node --test tests/backup-error.test.js`, `npm run test:all`; revisar `git diff` y síntesis CDK antes de desplegar.

## 9. Cómo correr, probar y desplegar

- Desde WSL y raíz: `npm ci`; configurar `.env.local` local sin versionarlo. Control: `node --env-file=.env.local database/migraciones-control.js`; tenant registrado: `node --env-file=.env.local database/provisionar-tenant.js cafeteria`; desarrollo: `npm run dev` y abrir `http://cafeteria.localhost:3000` (`README.md`).
- Pruebas: `npm run test:all` (requiere `POSTGRES_TEST_URL` y rol `CREATEDB`); build: `npm run build`; producción local: `npm run start` (`package.json`, `docs/PRUEBAS.md`). **Comandos identificados en repo, ejecución actual: NO VERIFICADO**. Según `AGENTS.md`, el agente solo los ejecuta si el usuario lo pide expresamente en el turno.
- AWS WSL, antes de operar: `docker info` y `aws sts get-caller-identity --profile jairo-admin --region us-east-2`; estado: `bash deploy/aws-dev.sh status`; despliegue dev: `bash deploy/aws-dev.sh up`; respaldo: `bash deploy/aws-dev.sh backup cafeteria`; migración local nueva: `bash deploy/aws-dev.sh migrate cafeteria`; logs: `bash deploy/aws-dev.sh logs`. Los scripts validan el ARN de `jairo-admin`; éxito de ECS/RDS en destino: **NO VERIFICADO**. No usar `deploy/*.ps1`.

## 10. Reglas para el siguiente agente

- Leer `AGENTS.md`, `.agents/PROJECT_CONTEXT.md` y la guía relevante de `node_modules/next/dist/docs/` antes de cambiar Next.js.
- Hacer cambios quirúrgicos, sin refactorizar fuera de alcance; preservar trabajo local ajeno y no tocar `main` sin pedirlo.
- No commitear secretos, archivos `.env`, contraseñas, tokens ni valores de variables; no subir cambios automáticamente. Revisar diff, versión SemVer y criterios de aceptación antes de integrar.

## Discrepancias detectadas

- `docs/diseno-inventario-v2.md` dice «propuesta; no se ejecutaron cambios»; los commits `75f034b`–`3477f3d` y migraciones 8–9 ya implementan gran parte del diseño.
- `docs/ESTADO_MIGRACION_CLOUD.md` y `docs/CONTRATO_INFRA_AWS.md` describen retención RDS predeterminada de 1 día y respaldos S3 pendientes; CDK actual declara 7 días y `docs/EVIDENCIA_RDS_ECS_DEV.md` registra respaldos/restore probados.
- La versión local `3.5.7` difiere de `3.5.0` en HEAD. Los cambios locales del despliegue apuntan a un proyecto AWS distinto del documentado en la evidencia histórica; recursos actuales allí: **NO VERIFICADO**.
