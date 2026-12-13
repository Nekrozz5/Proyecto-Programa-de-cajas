# Contexto del proyecto

Todas las rutas son relativas a la raíz del repo.

## Trabajo y alcance

- Trabaja solo en `~/proyectos/programa-cajas` desde WSL. Si `pwd` queda fuera de esa ruta o pertenece a Windows, detente y avisa sin modificar archivos.
- Análisis: el usuario pide investigar, planificar o diseñar sin pedir cambios. Ejecución: pide corregir, implementar o migrar.
- Si un bug requiere investigación, investígalo y corrígelo en el mismo turno cuando el cambio sea acotado. Si afecta el esquema, infraestructura o más de tres archivos, presenta un plan y espera confirmación.
- Ejecuta el trabajo directamente en la sesión; delega en subagentes solo si el usuario lo pide.
- Antes de planificar una funcionalidad nueva o un refactor extenso, lee `.agents/skills/phase-planner/SKILL.md`. Recomienda modelo y esfuerzo para cada fase del plan sin bloquear el trabajo por esa elección.
- Los cambios del POS pertenecen al esquema y código comunes de todos los negocios. Cada negocio conserva su propia base operativa; `database/migraciones-tenant.js` define el esquema compartido y se aplica a bases existentes y negocios nuevos. Para contabilidad, consulta `docs/CONTABILIDAD_*.md`. Los negocios de prueba (`cafeteria`, `verificacion-rds`) son casos de verificación, no límites funcionales; al cambiar el esquema, documenta cualquier paso que siga requiriendo ejecución por base.

## Arquitectura y reglas técnicas

- Next.js App Router, Node.js y PostgreSQL con `pg`. Lee la guía pertinente en `node_modules/next/dist/docs/` antes de cambiar Next.js. Si esa ruta no existe, usa el MCP context7. Consulta `docs/ARQUITECTURA.md`, `docs/PRUEBAS.md` y `GUIA_DESARROLLO.md` según la tarea.
- `database/postgres.js` administra pools; la base de control registra negocios y cada negocio tiene una base operativa. Usa `database/migraciones-control.js` para el registro central y `database/migraciones-tenant.js` para cambios operativos versionados.
- Toda escritura de datos usa `transaccion(async (dbTx) => { ... })` en `server/repositories/db.js`. Descuenta stock con condiciones atómicas verificables.
- Resuelve permisos desde el token validado en `server/lib/sesion.js`, nunca desde parámetros del cliente. Las sesiones usan JWT HttpOnly; `INSTANCE_BOOT_ID` invalida tokens administrativos al reiniciar. TTL: `developer` 15 min, `propietario` y `admin` 30 min, `user` 8 h. Aplica límites por IP (`cf-connecting-ip` y `TRUST_PROXY`) y cuenta.
- Usa bcrypt con al menos 10 rondas; exige al menos 8 caracteres a administradores y developers y 4 a cajeros. Las credenciales fijas en código están prohibidas.
- Permite movimientos solo en cajas abiertas y exige montos positivos. Almacena instantes como `TIMESTAMPTZ`; muestra fechas y agrupa reportes en `America/La_Paz`.
- Para SQL y migraciones, consulta `supabase-postgres-best-practices` solo para SQL e índices; ignora sus reglas de RLS y auth de Supabase: el aislamiento de tenants se implementa en la aplicación.
- Los endpoints de estado de caja, autenticación y configuración responden `Cache-Control: no-store` (referencia: `app/api/caja/route.js`); `app/layout.js` conserva `notranslate`. Detalle en `docs/ARQUITECTURA.md`.

## Invariantes de negocio

Consulta todas las reglas vigentes en `docs/REGLAS_NEGOCIO.md` antes de cambiar el dominio.
Deuda técnica conocida: `docs/DEUDA_TECNICA.md`.

- `user`: opera turnos, ventas y movimientos de caja.
- `admin`: administra catálogo, compras, anulaciones y reportes.
- `propietario`: administra y audita el negocio.
- `developer`: diagnostica, mantiene y migra datos.
- El cajero declara `efectivo_real` en un arqueo ciego. `efectivo_esperado = monto_inicial + ingresos_efectivo (ventas + inyecciones de cambio) - egresos_efectivo`.
- `Ventas Totales` es la suma de `monto` de ventas completadas, sin anuladas. `CMV = SUM(cantidad * costo_unitario)` congelado; `Flujo Neto = Ventas Totales - CMV - Egresos`.
- Prorratea `descuento_total` entre líneas según proporción; la última absorbe el residuo para que la suma de ingresos netos sea igual a Ventas Totales.
- El snapshot fiscal de cada venta o egreso es inmutable. `insumos.stock_actual` es el único saldo físico. `detalle_movimientos` congela costo y precio de venta.
- El estado de la integración fiscal v12 está fechado en `docs/CONTABILIDAD_D_V12.md`.

## Operaciones de riesgo

- Antes de ejecutar cualquiera de las operaciones siguientes, muestra el comando exacto, su efecto y si genera costo; espera un sí explícito: borrar o reemplazar recursos AWS (`cdk destroy`, `delete-*`, `s3 rm`, RDS o ECS), crear recursos con costo recurrente, migrar una base que no sea de pruebas, `DROP`, `TRUNCATE`, `DELETE` sin `WHERE`, rotar o borrar secretos o reescribir historial. Para `git push --force`, presenta esos datos y espera un sí explícito antes de entregar el comando al usuario; nunca lo ejecutes.
- Antes de operar con contenedores o AWS, comprueba `docker info` y ejecuta `aws sts get-caller-identity` desde WSL; usa `aws.exe sts get-caller-identity` solo si falta `aws`. Antes de cualquier operación cloud, muestra la identidad obtenida y compárala con el ARN esperado y la región indicados en `docs/AWS-DEV.md`. Si no puedes verificar la identidad, detente y repórtalo. Usa únicamente la región asignada al proyecto.
- Para AWS, consulta primero las skills del servidor AWS MCP cuando esté conectado; si no lo está, usa documentación oficial. Para despliegue desde WSL, usa `deploy/push-ecr.sh`. No uses `deploy/*.ps1` salvo petición explícita. Si cambias infraestructura o despliegue, actualiza `deploy/aws-dev.sh` y `docs/AWS-DEV.md`.

## Seguridad del repo

- Nunca incluyas archivos `.env*` con valores reales, claves, dumps ni `backups/` en commits. Las excepciones versionadas `.env.example` y `.env.production.example` solo contienen placeholders.
- Guarda secretos en Secrets Manager o en `.env.local` ignorado; no pegues sus valores en commits, documentos ni prompts.
- No abras `.env.local` ni `.env.production` salvo que el usuario lo pida; si necesitas saber qué variables existen, lista solo sus nombres.
- Antes de sugerir un commit, indica el comando exacto del escáner de secretos configurado. Consulta herramientas, activación y brechas en `docs/SEGURIDAD.md`.
- Si se detecta una credencial real, avisa al usuario y recomienda rotarla antes de cualquier otra acción; no la rotes ni reescribas historial sin confirmación explícita.
- No imprimas valores de secretos en la salida ni leas credenciales fuera del repo (`~/.aws/credentials`, `~/.codex/config.toml`).

## Mapa del repo

- `app/`: interfaz y rutas API.
- `server/`: acciones, dominio, fiscalidad, sesiones, consultas, repositorios y tenants.
- `database/`: conexión, migraciones y aprovisionamiento.
- `deploy/`: operación AWS desde WSL.
- `docs/`: arquitectura, pruebas, contabilidad, AWS y seguridad.
- `components/`, `lib/`, `infra/`, `scripts/`, `security/`, `tests/`: componentes, utilidades, infraestructura, operaciones, configuración de seguridad y pruebas.

## Comandos y versiones

- Ejecuta `npm run dev`, `npm run build`, `npm run start`, `npm run test:*`, `npm run simular` y `npm run seed` solo bajo orden explícita del usuario. En otro caso, indica el comando exacto para que lo ejecute.
- `npm run backup -- <slug>` genera un respaldo en `backups/`; trata los datos como sensibles.
- Ejecuta `git add` y `git commit` solo por solicitud explícita. Nunca ejecutes `git push` ni subas ramas o tags: entrega el comando exacto al usuario.
- Al preparar una subida, evalúa SemVer en `package.json`: MAJOR para ruptura incompatible de esquema o API, MINOR para funcionalidad nueva compatible y PATCH para correcciones. Conserva el historial observado; señala sus discrepancias.
- Consulta las plantillas `.env.example` y `.env.production.example` para variables de entorno.

## Definición de hecho

Al terminar, enumera los archivos tocados, el comando exacto de verificación que debe correr el usuario y los riesgos pendientes. No ejecutes los comandos reservados a una orden explícita.
