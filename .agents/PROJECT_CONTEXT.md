# Contexto del proyecto

## Inicio y alcance

- Trabaja en `~/proyectos/programa-cajas` desde WSL. Si `pwd` queda fuera de esa ruta o pertenece a Windows, detente y avisa.
- Distingue análisis de ejecución según la solicitud. Investiga y corrige bugs acotados en el mismo turno. Si el bug afecta esquema, infraestructura o más de tres archivos, presenta un plan y espera confirmación.
- Ejecuta directamente en la sesión. Delega solo por solicitud del usuario.
- Fases de auditoría: al comenzar, lee el procedimiento local `soluciones promts/soluciones de auditoria/prompt - cierre de cada fase.txt` y registra el estado inicial. Guarda y verifica el informe de la fase antes de comunicar el cierre.
- Funcionalidad nueva o refactor extenso: lee [phase-planner](skills/phase-planner/SKILL.md) antes de planificar. Recomienda modelo y esfuerzo por fase sin bloquear el trabajo por esa elección.

## Referencias según la tarea

| Si cambias o revisas | Lee antes |
| --- | --- |
| Next.js | La guía pertinente en `node_modules/next/dist/docs/`. Usa Context7 si esa ruta falta. |
| Comportamiento del POS, importes, roles u horarios | [Reglas de negocio](../docs/REGLAS_NEGOCIO.md) y, para el pendiente específico, [Deuda técnica](../docs/DEUDA_TECNICA.md). |
| Archivos, dependencias, transacciones o esquema | [Guía de desarrollo](../GUIA_DESARROLLO.md), [límites de imports](../CODING_STANDARDS.md) y [Arquitectura](../docs/ARQUITECTURA.md#transacciones-y-migraciones). Para SQL e índices usa [supabase-postgres-best-practices](skills/supabase-postgres-best-practices/SKILL.md) con el aislamiento propio de la aplicación. |
| Sesiones, permisos o secretos | [Seguridad](../docs/SEGURIDAD.md#controles-de-aplicación-y-despliegue). Resuelve identidad y permisos en el servidor con `server/lib/sesion.js`. |
| Cola del POS o factura electrónica | [Ventas sin conexión](../docs/VENTAS_OFFLINE.md) o [Contabilidad D v12](../docs/CONTABILIDAD_D_V12.md). Para integridad histórica, consulta [Contabilidad B v10 y v11](../docs/CONTABILIDAD_B_V10.md). |
| Comprobaciones o preparación de un PR | [Pruebas](../docs/PRUEBAS.md) y [definición de hecho del PR](../WORKFLOW_RULES.md). |
| Entorno y variables | [Colaboración](../docs/COLABORACION.md), [plantilla local](../.env.example) y [plantilla de producción](../.env.production.example). |

El código operativo es común a todos los negocios. Para cambios de esquema, verifica el historial de cada base afectada y documenta los pasos que siguen requiriendo ejecución por base. Consulta el [índice](../docs/README.md) para otros temas.

## Operaciones de riesgo

- Muestra el comando exacto, el efecto y si genera costo. Espera un sí explícito antes de borrar o reemplazar recursos AWS (`cdk destroy`, `delete-*`, `s3 rm`, RDS o ECS), crear recursos con costo recurrente, migrar bases no destinadas a pruebas, ejecutar `DROP`, `TRUNCATE` o `DELETE` sin `WHERE`, rotar o borrar secretos, o reescribir historial.
- Antes de operar con contenedores o AWS, comprueba `docker info` y ejecuta `aws sts get-caller-identity` en WSL. Usa `aws.exe sts get-caller-identity` solo si falta `aws`. Para operar en cloud, muestra la identidad obtenida y compárala con el ARN y la región de [AWS dev](../docs/AWS-DEV.md). Detente si no puedes verificar la identidad o si el destino queda fuera de la región asignada.
- Para AWS, consulta primero las skills del servidor AWS MCP si está conectado. Usa la documentación oficial si falta. Publica imágenes desde WSL con `deploy/push-ecr.sh`. Usa scripts de PowerShell de `deploy/` solo por solicitud explícita. Si cambias infraestructura o despliegue, actualiza `deploy/aws-dev.sh` y [AWS dev](../docs/AWS-DEV.md).
- Trata los respaldos en `backups/` como datos sensibles. Consulta [Respaldos](../docs/RESPALDOS_S3.md) antes de copiar o restaurar datos.

## Seguridad del repositorio

- Guarda secretos en Secrets Manager o en `.env.local` ignorado. Incluye solo plantillas con marcadores en Git. Excluye claves, dumps y `backups/` de commits, y cualquier valor secreto de documentos, prompts y salidas.
- Lee `.env.local` o `.env.production` solo por solicitud del usuario. Para inventariar variables, lista sus nombres. Mantén las credenciales externas al repo fuera del alcance, incluidas `~/.aws/credentials` y `~/.codex/config.toml`.
- Antes de sugerir un commit, indica el comando exacto del escáner configurado en [Seguridad](../docs/SEGURIDAD.md). Si detectas una credencial real, avisa y recomienda rotarla antes de continuar. Aplica la confirmación de operaciones de riesgo para rotación e historial.

## Ejecución y entrega

- Ejecuta `npm run dev`, `npm run build`, `npm run start`, los scripts de pruebas, `npm run simular` y `npm run seed` solo por orden explícita. Para los comandos reservados, indica el comando exacto al usuario.
- Ejecuta `git add` y `git commit` solo por solicitud explícita. Entrega los comandos de subida al usuario para que los ejecute. Para `git push --force`, presenta efecto y costo y espera un sí explícito antes de entregar el comando.
- Al preparar una subida, evalúa SemVer en [package.json](../package.json) según ruptura incompatible de esquema o API (MAJOR), funcionalidad nueva compatible (MINOR) o corrección (PATCH). Conserva el historial observado y señala discrepancias.
- Al cerrar, enumera los archivos tocados, las verificaciones, el comando exacto aplicable que quede por ejecutar y los riesgos pendientes.
