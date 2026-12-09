# Fase 1B · Plan de corrección previo a RestoreTask :5

Proyecto `195920580707`, región `us-east-2`. El preflight del 8 de diciembre de 2026 confirmó RestoreTask `:5` con `v3.5.8` y la ausencia de `restore-admin` y del secreto esperado de `verificacion-rds`, incluso en el listado de eliminaciones pendientes. El dump de `cafeteria` ya está cotejado. Los resultados SQL del 30 de noviembre corresponden al proyecto anterior `919800783621`. **NO VERIFICADO** en el destino el estado de roles, registros, bases, datos de la sonda y permisos efectivos. El entorno permanece encendido. [Preflight de r5](2026-12-07-fase-1B-preflight-r5.md)

## Fase 1 · Diagnóstico de solo lectura

**Ejecutor:** operador autorizado. **Vía existente en el diseño:** una tarea puntual en la red de aplicación, con la definición del output `MigrationTaskDefinitionArn` y un override del comando `App`. `infra/lib/ecs-stack.js:104–148` le inyecta la conexión de control y los campos de host, usuario y contraseña del secreto maestro de RDS. La definición también exige la inyección del campo de credencial de aplicación `DEVELOPER_PASSWORD` aunque este diagnóstico no lo usa. Su rol de ejecución declara lectura de ambos secretos, descarga de la imagen y envío de logs. Su rol de tarea puede leer el prefijo de secretos de tenants en `AWSCURRENT` sin ID de versión y tiene permisos de lectura y escritura sobre el secreto **de migración de cafeteria**. El verificador usa solo lectura. La imagen referenciada se verifica como `v3.5.8` antes de lanzar. La definición usa Linux x86-64, 0,5 vCPU y 1 GiB. La ruta de `deploy/aws-dev.sh:299–357` usa subredes públicas e IPv4 pública para ECS y el grupo de aplicación para llegar por TCP/5432 al RDS privado. No se usa el comando original de migración ni los secretos bloqueantes como prerrequisito de arranque. [Definición ECS](../infra/lib/ecs-stack.js#L104) · [Red](../infra/lib/network-stack.js#L68)

**Dependencias NO VERIFICADAS:** output de migración vigente, campos inyectables del secreto maestro y del de control, acceso a ECR/Secrets Manager/CloudWatch, permiso de lanzamiento y red efectiva desde esta tarea. El operador necesita `ecs:RunTask` acotado a la definición y clúster, `iam:PassRole` para esos dos roles, las lecturas de STS, CloudFormation, subredes, definición, estado de ECS y su stream de CloudWatch. Si falta una de estas dependencias o la revisión no coincide, se detiene antes de lanzar y se documenta cuál falta. No hay sesión SQL privada ni AWS Client VPN disponible. El script `provision-rds-databases.js` puede delegar a SSM si ya existe una instancia gestionada con ese script instalado, pero ejecuta creación de bases y registra resultados de ese flujo. No hay evidencia de esa instancia en destino ni razón para usar ese comando en el diagnóstico. [Script de aprovisionamiento RDS](../scripts/provision-rds-databases.js#L23)

**Qué demuestra cada conexión:**

| Conexión | Lecturas y salida compartible |
| --- | --- |
| Control | Lee ambos slugs sin filtrar estado, con sus UUID, nombres de base y referencia de sonda en memoria. Emite existencia, estado como indicadores, versiones, si las bases son distintas, si los nombres coinciden con lo esperado y si la referencia coincide o requiere revisión. Verifica que ningún otro registro comparta el destino antes de inspeccionarlo. Desde control no se consultan tablas de otra base. |
| Mantenimiento `postgres` con el maestro inyectado | Consulta `pg_roles`, `pg_auth_members` y `pg_database`. Devuelve existencia y atributos de `programa_cajas_restore`, vigencia, membresías, `CONNECT` y existencia de las bases esperadas. Acredita catálogo y conexión del maestro. La autenticación del rol dedicado requiere una conexión posterior con su propia credencial. |
| Base operativa de la sonda | Si existe y es exclusiva, el maestro intenta verificar tablas, caja activa y usuario con el UUID del registro. Esa lectura muestra estado de datos. El mismo chequeo con el rol de aplicación demuestra acceso de la sonda. Si la referencia es inesperada, el ejemplo solo emite esa condición y el operador coteja el nombre o ARN en una sesión autorizada antes de intentar resolverlo. Si falta el registro, la inspección de la base canónica solo identifica una posible base huérfana y no atribuye usuarios a un tenant. |

**Comando para revisión del operador.** Ejecutar solo tras autorizar **una** tarea diagnóstica. El único contenido del override es el programa, sin credenciales, URLs ni valores de secretos. La salida de CloudWatch contiene indicadores, conteos o un fallo de etapa. Los valores no canónicos se cotejan en privado mediante las mismas lecturas parametrizadas y se comunican como coincidencia o discrepancia.

**Primer intento.** Según el operador, ECS rechazó `RunTask` con `InvalidParameterException` por el tamaño del override. El diagnóstico no llegó a ejecutarse. El comando actualizado quita solo los espacios iniciales de cada línea al serializar el programa y aplica un máximo local de 7.500 bytes.

```bash
(
  set -euo pipefail
  umask 077
  cd /home/jairo/proyectos/programa-cajas
  export AWS_PROFILE=jairo-admin AWS_REGION=us-east-2 AWS_DEFAULT_REGION=us-east-2 AWS_PAGER=""
  source deploy/lib/aws-guard.sh
  reject_exported_credentials
  aws_dev() { aws "$@" --profile "$AWS_PROFILE" --region "$AWS_REGION" --no-cli-pager; }
  [[ $(aws_dev sts get-caller-identity --query Arn --output text) == arn:aws:iam::195920580707:user/jairo-admin ]]
  stack_out() {
    local value
    value=$(aws_dev cloudformation describe-stacks --stack-name "$1" \
      --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text)
    [[ -n "$value" && "$value" != None ]] || return 1
    printf '%s' "$value"
  }
  cluster=$(stack_out ProgramaCajasEcsDev ClusterName)
  definition=$(stack_out ProgramaCajasEcsDev MigrationTaskDefinitionArn)
  [[ "$definition" == arn:aws:ecs:us-east-2:195920580707:task-definition/* ]]
  image=$(aws_dev ecs describe-task-definition --task-definition "$definition" \
    --query "taskDefinition.containerDefinitions[?name=='App'].image | [0]" --output text)
  [[ "$image" == 195920580707.dkr.ecr.us-east-2.amazonaws.com/programa-cajas:v3.5.8 ]]
  state=$(aws_dev ecs describe-task-definition --task-definition "$definition" \
    --query 'taskDefinition.status' --output text)
  [[ "$state" == ACTIVE ]]
  vpc=$(stack_out ProgramaCajasNetworkDev VpcId)
  sg=$(stack_out ProgramaCajasNetworkDev ApplicationSecurityGroupId)
  subnet_text=$(aws_dev ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" \
    'Name=tag:aws-cdk:subnet-type,Values=Public' --query 'Subnets[].SubnetId' --output text)
  read -r -a subnet_ids <<< "${subnet_text//$'\n'/ }"
  [[ "${#subnet_ids[@]}" -gt 0 && "${subnet_ids[0]}" == subnet-* ]]
  subnet_csv=$(IFS=,; printf '%s' "${subnet_ids[*]}")
  override=$(mktemp)
  trap 'rm -f -- "$override"' EXIT
  node -e '
    const fs = require("node:fs");
    const program = fs.readFileSync(0, "utf8").replace(/^ +/gm, "");
    const payload = JSON.stringify({containerOverrides:[{name:"App",command:["node","-e",program]}]});
    const bytes = Buffer.byteLength(payload, "utf8");
    if (bytes > 7500) {
      console.error(`El override excede el máximo local de 7500 bytes (${bytes} bytes).`);
      process.exit(1);
    }
    process.stdout.write(payload);
  ' >"$override" <<'PROBE'
const { Client } = require('pg');
const { readFileSync } = require('node:fs');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
const { crearResolverSecretsManager } = require('./server/tenancy/secrets-manager-resolver');
const cfg = process.env;
const host = cfg.RDS_MASTER_HOST;
const port = Number(cfg.RDS_MASTER_PORT || 5432);
const master = { host, port, user: cfg.RDS_MASTER_USERNAME, password: cfg.RDS_MASTER_PASSWORD };
const canon = 'negocio_verificacion_rds';
const rolSonda = 'tenant_verificacion_rds_app';
const report = Object.fromEntries(['control', 'catalogo', 'sonda_admin', 'secreto_sonda', 'sonda_app']
    .map(etapa => [etapa, { estado: 'no_intentada' }]));
class FalloLectura extends Error {}
const deadline = setTimeout(() => {
    emitir('tiempo_agotado');
    process.exit(1);
}, 55000);
deadline.unref();

async function lectura(config, work) {
    const client = new Client({
        ...config, ssl: { rejectUnauthorized: true, ca: readFileSync(cfg.PG_SSL_CA, 'utf8') },
        connectionTimeoutMillis: 5000, statement_timeout: 5000
    });
    let etapa = 'conexion_fallida';
    try {
        await client.connect();
        etapa = 'lectura_sql_fallida';
        await client.query('BEGIN READ ONLY');
        const { rows: [sesion] } = await client.query(
            'SELECT current_database() AS base, current_user AS rol, inet_server_port() AS puerto'
        );
        if (sesion.base !== config.database || sesion.rol !== config.user || sesion.puerto !== port) {
            etapa = 'sesion_incompatible';
            throw new Error();
        }
        return await work(client);
    } catch (error) {
        if (etapa === 'conexion_fallida' && error?.code === '28P01') etapa = 'autenticacion_fallida';
        throw new FalloLectura(etapa);
    } finally {
        await client.end().catch(() => {});
    }
}

function fallo(error) {
    return { estado: error instanceof FalloLectura ? error.message : 'configuracion_invalida' };
}

function desdeUrl(raw, database) {
    const url = new URL(raw);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
        url.hostname !== host || Number(url.port || 5432) !== port ||
        decodeURIComponent(url.pathname) !== ('/' + database)) throw new Error();
    return { host, port, database, user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password) };
}

async function cajasYUsuarios(connection, id) {
    return lectura(connection, async client => {
        const { rows: [tablas] } = await client.query(
            "SELECT to_regclass('public.cajas_fisicas') IS NOT NULL AS cajas_existen, " +
            "to_regclass('public.usuarios') IS NOT NULL AS usuarios_existen");
        if (!tablas.cajas_existen || !tablas.usuarios_existen) return tablas;
        const { rows: [datos] } = await client.query(
            'SELECT EXISTS(SELECT 1 FROM public.cajas_fisicas WHERE activa = 1) AS caja_activa, ' +
            'EXISTS(SELECT 1 FROM public.usuarios WHERE tenant_id = $1::uuid) AS usuario_propio', [id]);
        return { ...tablas, ...datos };
    });
}

async function main() {
    if (!host || !master.user || !master.password) throw new Error();
    let registros;
    try {
        registros = await lectura(desdeUrl(cfg.CONTROL_DATABASE_URL, 'control_plane'), async client => {
            const { rows } = await client.query(
                'SELECT t.slug, estado, schema_version, tenant_id, database_name, database_secret_ref, ' +
                '(SELECT count(*)::int FROM public.control_tenants x WHERE x.database_name=t.database_name) AS referencias_base ' +
                'FROM public.control_tenants t WHERE t.slug = ANY ($1::text[])', [['cafeteria', 'verificacion-rds']]);
            return rows;
        });
    } catch (error) {
        report.control = fallo(error);
    }
    const origen = registros?.find(row => row.slug === 'cafeteria');
    const sonda = registros?.find(row => row.slug === 'verificacion-rds');
    const ref = sonda?.database_secret_ref || '';
    const refEsperada = ref === 'programa-cajas/dev/tenants/verificacion-rds' ||
        /^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/tenants\/verificacion-rds-[A-Za-z0-9]{6}$/.test(ref);
    const basesDistintas = !!origen && !!sonda && origen.database_name !== sonda.database_name;
    if (registros) report.control = {
        estado: 'ok', registros: registros.length, bases_distintas: basesDistintas,
        cafeteria_activo: origen?.estado === 'activo',
        estado_sonda: ['activo', 'error', 'migrando', 'suspendido', 'archivado'].includes(sonda?.estado)
            ? sonda.estado : 'sin_estado',
        version_sonda_registro: sonda?.schema_version ?? 0, base_sonda_canonica: sonda?.database_name === canon,
        referencia_presente: !!ref, referencia_esperada: refEsperada,
        registros_con_base_sonda: sonda?.referencias_base ?? 0
    };
    try {
        report.catalogo = await lectura({ ...master, database: 'postgres' }, async client => {
            const { rows: [rol] } = await client.query(
                'SELECT rolcanlogin, rolcreatedb, rolinherit, rolsuper, rolcreaterole, rolreplication, rolbypassrls, (rolvaliduntil IS NULL OR rolvaliduntil > now()) AS vigente, ' +
                "has_database_privilege(r.oid, 'postgres', 'CONNECT') AS conecta_a_postgres, " +
                '(SELECT count(*)::int FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid) AS membresias ' +
                'FROM pg_catalog.pg_roles r WHERE r.rolname=$1', ['programa_cajas_restore']);
            const { rows: [bases] } = await client.query(
                'SELECT COUNT(*) FILTER (WHERE datname=$1)>0 AS base_cafeteria_existe, ' +
                'COUNT(*) FILTER (WHERE datname=$2)>0 AS base_sonda_existe, ' +
                'COUNT(*) FILTER (WHERE datname=$3)>0 AS base_canonica_sonda_existe FROM pg_catalog.pg_database',
                [origen?.database_name, sonda?.database_name, canon]);
            return { estado: 'ok', rol_mantenimiento_existe: !!rol, ...rol, ...bases };
        });
    } catch (error) {
        report.catalogo = fallo(error);
    }
    const exclusiva = report.catalogo.base_sonda_existe && basesDistintas &&
        sonda.referencias_base === 1 && !['postgres', 'control_plane', 'template0', 'template1'].includes(sonda.database_name);
    if (exclusiva) {
        await sondear('sonda_admin', { ...master, database: sonda.database_name }, sonda.tenant_id);
        if (refEsperada) await leerSonda(ref, sonda);
    }
}

function emitir(error) {
    if (error) report.diagnostico = { estado: error };
    console.log(JSON.stringify(report));
    if (Object.values(report).some(({ estado }) => !['ok', 'no_intentada'].includes(estado))) process.exitCode = 1;
}

async function sondear(etapa, config, id) {
    try {
        report[etapa] = { estado: 'ok', ...await cajasYUsuarios(config, id) };
    } catch (error) {
        report[etapa] = fallo(error);
    }
}

async function leerSonda(ref, sonda) {
    const client = new SecretsManagerClient({ region: 'us-east-2' });
    let url;
    try {
        url = await crearResolverSecretsManager({ client, GetSecretValueCommand })(ref);
        report.secreto_sonda = { estado: 'ok' };
    } catch (error) {
        report.secreto_sonda = { estado: error?.name === 'ResourceNotFoundException'
            ? 'secreto_no_encontrado' : 'resolucion_fallida' };
        return;
    } finally {
        client.destroy();
    }
    try {
        const app = desdeUrl(url, sonda.database_name);
        if (app.user !== rolSonda || app.user === master.user || !app.password) throw new Error();
        await sondear('sonda_app', app, sonda.tenant_id);
    } catch (error) {
        report.sonda_app = fallo(error);
    }
}
main().then(() => emitir(), () => emitir('diagnostico_incompleto')).finally(() => clearTimeout(deadline));
PROBE
  task=$(aws_dev ecs run-task --cluster "$cluster" --task-definition "$definition" \
    --launch-type FARGATE --count 1 \
    --network-configuration "awsvpcConfiguration={subnets=[$subnet_csv],securityGroups=[$sg],assignPublicIp=ENABLED}" \
    --overrides "file://$override" --query 'tasks[0].taskArn' --output text)
  [[ "$task" == arn:aws:ecs:us-east-2:195920580707:task/* ]]
  task_id=${task##*/}
  printf 'Tarea ECS iniciada: %s\n' "$task_id"
  aws_dev ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
  aws_dev ecs describe-tasks --cluster "$cluster" --tasks "$task" \
    --query "tasks[0].containers[?name=='App'].exitCode | [0]" --output text
  aws_dev logs get-log-events --log-group-name /ecs/programa-cajas-dev \
    --log-stream-name "app/App/$task_id" --start-from-head --query 'events[].message' --output text
)
```
El comando usa `crearResolverSecretsManager` con el cliente y comando del SDK, igual que el adaptador de la aplicación. Solo intenta la referencia canónica de la sonda o su ARN completo en el proyecto y región previstos. Antes de conectar valida en memoria el host y puerto de RDS, la base del registro y el rol esperado `tenant_verificacion_rds_app`. El nombre del rol proviene de la evidencia histórica. Si la identidad autorizada en destino usa otro nombre, cotejarlo antes de ajustar el comando.

Cada etapa emite un estado fijo. `secreto_no_encontrado` corresponde a `ResourceNotFoundException` para la referencia solicitada. `autenticacion_fallida` requiere `28P01` durante la conexión. `lectura_sql_fallida` indica que la conexión se abrió y falló la fase SQL. Los demás fallos conservan etiquetas por etapa sin atribuir una causa más específica. `no_intentada` identifica las etapas omitidas. `configuracion_invalida` en `sonda_app` indica que la URL fue rechazada antes de conectar. El código `0` indica que las etapas intentadas concluyeron. Los indicadores determinan si el diagnóstico aporta toda la evidencia necesaria. Si no arranca el contenedor o falta el log, inspeccionar los metadatos de esa tarea.

**Comprobación local del comando.** Pasaron `bash -n` sobre el bloque completo y `node --check` sobre el JavaScript extraído del JSON final. Ese mismo JavaScript pasó los diez casos con clientes simulados y el resolver real. El `PROBE` legible quedó idéntico. El JSON final mide **7.261 bytes**, con **931 bytes de margen** frente a 8.192. También se comprobó que un JSON superior a 7.500 bytes se rechaza localmente antes de escribir el override. Tras un lanzamiento exitoso, el comando imprime el ID de la tarea antes de esperar para que el operador pueda recuperar ese resultado sin lanzar otra tarea. El reintento y las conexiones en destino siguen **NO VERIFICADOS**.

**Costo:** una tarea Linux de 0,5 vCPU y 1 GiB, facturada desde la descarga de la imagen con mínimo de un minuto, más posibles cargos por logs y la IPv4 pública mientras dure. El diagnóstico no accede a S3 ni amplía la infraestructura. [Estimación y fuentes del preflight](2026-12-07-fase-1B-preflight-r5.md#vía-más-corta-para-el-preflight-sql)

## Fase 2 · Corrección condicionada

### Mantenimiento

| Hallazgo | Acción posterior, a cargo del administrador de PostgreSQL y de secretos autorizado | Resultado y costo posible |
| --- | --- | --- |
| Existe `programa_cajas_restore` con atributos correctos, sin membresías elevadas ni grants indebidos, y hay una credencial vigente en custodia | Reutilizar el rol y comprobar su credencial contra `postgres` con TLS de identidad verificada. Publicar el secreto de mantenimiento con esa credencial tras comprobarla. | Conexión de mantenimiento utilizable con el rol dedicado. Cargo de Secrets Manager por secreto y solicitudes. |
| El rol existe, pero la contraseña vigente no está en custodia | Revisar primero sus consumidores. Si se autoriza una rotación, coordinar la contraseña de PostgreSQL y la etapa del secreto con el procedimiento de la fase 3. | Restablece la conexión. Puede interrumpir a otros consumidores si el rol se comparte. Costos de la tarea administrativa y de Secrets Manager, si se usan. |
| El rol existe con privilegios de más, está vencido o no tiene los permisos necesarios | Detenerse para revisar grants, membresías y consumidores. Corregir solo el rol dedicado una vez confirmada su identidad y acordado el impacto. | Rol acotado. No se alteran los roles de los tenants ni los permisos de `PUBLIC` en bases existentes. Posible costo breve de sesión o tarea administrativa. |
| El rol no existe | En la sesión administrativa aprobada, y tras repetir la lectura de `pg_roles`, crear solo el rol dedicado y conceder `CONNECT` en `postgres`. Asignar la contraseña fuera del comando y publicar la credencial solo después de verificar una conexión nueva. | Rol con `LOGIN`, `CREATEDB`, sin elevar privilegios ni acceder a tablas operativas. Su propiedad sobre la futura temporal le permite administrarla y borrarla. Costo de Secrets Manager y, si aplica, de la tarea administrativa. |

Sentencias para revisión, solo si se acredita que el rol falta. No llevan contraseñas.

```sql
CREATE ROLE programa_cajas_restore
    LOGIN CREATEDB NOINHERIT NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT CONNECT ON DATABASE postgres TO programa_cajas_restore;
```

Los atributos y membresías se revisan en `postgres`. La ausencia de grants de tabla y columna, incluida la lectura de `control_tenants`, se acredita consultando los catálogos de cada base protegida desde una sesión auditora autorizada. Considerar propiedad, membresías transitivas, acceso por `PUBLIC` y funciones privilegiadas que puedan ampliar el alcance. Los pools o conexiones previas no prueban una contraseña nueva. [Contrato de mantenimiento](../docs/RESPALDOS_S3.md#L62)

### Sonda

| Hallazgo | Acción posterior, a cargo del administrador PostgreSQL y del custodio del secreto | Resultado y costo posible |
| --- | --- | --- |
| Tenant completo, base exclusiva, rol de aplicación adecuado y referencia esperada | Volver a publicar la credencial vigente si el custodio ya la tiene y una conexión nueva la valida. Si falta la contraseña, revisar consumidores y autorizar una rotación del rol de aplicación de la sonda únicamente. Conservar UUID, nombre de base, estado y datos. | Conexión de aplicación que devuelve identidad de base, caja activa y usuario propio. Cargos de secreto y solicitudes y, si aplica, tarea administrativa. |
| Tenant completo con otro nombre o ARN de secreto | Revisar en privado existencia, propietario y conexión del secreto de referencia. El rol de RestoreTask r5 solo admite el nombre predeterminado y su sufijo. Para conservar r5, crear o recuperar ese nombre con una credencial validada, y actualizar **solo** la referencia de esa fila si actualmente apunta a otro nombre o al ARN de un secreto eliminado. Comparar previamente UUID, base y valor anterior, y exigir una sola fila actualizada. Si se mantiene el nombre alternativo, hará falta adecuar el alcance de IAM mediante un cambio de ECS separado y volver a evaluar la revisión resultante. Evitar duplicar indefinidamente la misma credencial en dos secretos. | El registro y los permisos de la tarea apuntan al mismo recurso. Puede afectar aplicaciones que resuelven esa fila y generar cargos de secretos, API o una revisión posterior. |
| Tenant parcial | Reconciliar primero registro, base, propietario, ACL, rol de aplicación, secreto e historial de migraciones. Si hay una base sin registro, validar su procedencia y el UUID de sus datos antes de adoptarla. Si hay registro sin base, confirmar que no se trata de pérdida de datos antes de crear una nueva. Si falta esquema, aplicar únicamente las migraciones pendientes con un rol de migración de esa base. Si faltan datos mínimos, preparar una caja de prueba activa y, si hace falta, un usuario propio del UUID confirmado mediante una operación autorizada para esa base. Un estado `migrando` requiere constatar que ningún aprovisionamiento sigue activo antes de reconciliarlo. Un estado suspendido o archivado exige una autorización de reactivación. | Completa solo lo que falta y preserva los datos existentes. Puede generar costo de la tarea, almacenamiento de RDS y secreto. |
| No hay registro ni base canónica ni objeto homónimo que pertenezca a otro tenant | Tras verificar la exclusividad, preparar una base dedicada y un rol propietario o migrador separado del rol de aplicación. Preparar y validar la credencial de aplicación, registrar únicamente `verificacion-rds` con un UUID nuevo y aprovisionar su esquema y datos mínimos. Si se registra antes de completar el esquema, mantener el alta bajo control de la operación y verificar el estado final antes de habilitar el consumo. | Tenant de sonda nuevo, independiente de `cafeteria`. Costos de cómputo puntual, almacenamiento incremental de RDS y Secrets Manager. |

El rol de aplicación de la sonda necesita al menos `LOGIN`, `CONNECT` a su base, `USAGE` del esquema y `SELECT` sobre `cajas_fisicas` y `usuarios` para el preflight. Si ya es el rol de un tenant operativo, preservar los grants funcionales existentes y mantener la separación entre permisos de aplicación y de DDL. No usar el rol maestro como credencial de la sonda. Antes de cualquier intervención sobre el registro o una base, verificar slug, UUID cuando exista, nombre de base, destino distinto de `cafeteria` y control, y exclusividad de la base. No usar comandos masivos ni migrar `cafeteria` para habilitar la sonda.

### Qué hacen los comandos disponibles

- **`bash deploy/aws-dev.sh migrate cafeteria`.** Usa la definición privilegiada de migración y ejecuta `bootstrap-tenant-migration.js`. El wrapper y el script rechazan otros slugs. El script también exige `negocio_cafeteria`, verifica la conexión de aplicación y usa únicamente su rol migrador y su secreto dedicado. Puede crear o actualizar ese rol, ejecutar `ALTER ROLE … PASSWORD` incluso si reutiliza una contraseña guardada, otorgar membresía y privilegios, configurar privilegios por defecto y migrar `cafeteria`. Si el secreto de migración está incompleto escribe una versión nueva **antes** de confirmar el rol en PostgreSQL y lo vuelve a leer. Un fallo entre ambos sistemas o dos ejecuciones concurrentes pueden dejar desincronización. Las etapas de grants, defaults, migración y registro también son independientes. No es el corrector de la sonda y el comando original queda excluido incluso del diagnóstico. [Script de migración dedicado](../scripts/bootstrap-tenant-migration.js#L44)
- **`bash deploy/aws-dev.sh bootstrap verificacion-rds "Verificación RDS"`.** Usa la definición web, no las credenciales maestras de la tarea de migración. Ejecuta primero DDL del control compartido, incluida la recreación de la restricción de estado. Con la identidad de control cambia la ruta de conexión a `postgres` e intenta crear la base si falta, bajo un bloqueo de sesión. Inserta un registro activo con el nombre canónico y una referencia fija solo si el slug no existe. No corrige referencias previas, no crea el secreto ni el rol de aplicación y no reserva ni verifica la exclusividad del nombre contra otros slugs. Al trabajar sobre una fila previa, `provisionarTenant` usa la base anotada en esa fila, que podría diferir de la base canónica recién creada. Puede fallar tras dejar una base o un registro creado. Considerarlo solo si la credencial de la sonda ya existe, se confirmó la correspondencia ex ante, la identidad de control tiene acceso a `postgres` y `CREATEDB` si hace falta, y se autoriza el DDL compartido. Para una sonda parcial se prefiere el camino dirigido que evita ese DDL. [Bootstrap](../scripts/bootstrap-tenant.js#L9) · [Migraciones del control](../database/migraciones-control.js#L7)
- **Invocación dirigida de `provisionarTenant('verificacion-rds', { databaseUrlMigracion: <referencia resuelta en memoria> })`.** Solo si la fila y la credencial de aplicación ya existen, el destino y la identidad del migrador se validaron y el estado es `activo` o `error`. La librería bloquea por slug, cambia la fila a `migrando`, verifica `current_database()` en los pools y aplica las migraciones faltantes en transacción, con comprobación del historial exacto previo. Inicializa configuración si falta e inserta o normaliza `developer`. Una ejecución normal no pide rotación de una contraseña existente, pero puede reactivar o renombrar esa cuenta. `rotarDeveloper` reemplaza el hash de aplicación, no la contraseña del rol PostgreSQL. La CLI con `returnCredentials` puede imprimir la credencial generada o rotada. Para no enviarla a CloudWatch, usar la llamada de biblioteca sin impresión de secretos y custodia aprobada si el usuario debe usarse. El aprovisionamiento **no inserta una caja activa**. Tras la migración, otra escritura actualiza versión y estado del control. Un error ordinario intenta dejar `error`. Una interrupción o fallo entre commits puede dejar estado `migrando` o un historial operativo más avanzado que el control. Antes de reintentar, comprobar que no queda otro ejecutor, cotejar el historial real, la fila, el usuario y el secreto. No forzar el historial borrando versiones ni restablecer el estado a ciegas. [Aprovisionamiento](../database/provisionar-tenant.js#L46) · [Migraciones transaccionales](../database/migraciones-tenant.js#L603)

## Fase 3 · Custodia de credenciales y fallos parciales

| Secreto | Formato y destino |
| --- | --- |
| `programa-cajas/dev/restore-admin` | `{"connectionString":"<URI de programa_cajas_restore a postgres en el RDS previsto>"}`. ECS referencia el campo `connectionString`. |
| `programa-cajas/dev/tenants/verificacion-rds` | `{"connectionString":"<URI del rol de aplicación de la sonda a su base registrada>"}`. El resolver acepta `connectionString` o `databaseUrl`. Usar la primera, con la etapa `AWSCURRENT`, sin fijar un ID de versión en el registro ni en la lectura de la tarea. |

1. **Custodio del secreto.** Construir la URI en memoria usando codificación de usuario y contraseña por componente. Confirmar host, puerto, ruta y rol en privado. Usar el bundle CA de RDS y verificación de hostname. Para libpq, omitir opciones que desplacen la base, host o CA y mantener `verify-full`. No pasar `sslmode=disable` ni parámetros que reemplacen las opciones SSL verificadas de `pg`. Publicar con una interfaz de secretos aprobada o un cliente SDK que reciba la entrada de un gestor seguro en memoria, sin echo. Nunca usar el valor en `--secret-string`, `PGPASSWORD` exportado por shell, argumentos del proceso, overrides, stdout, archivos de trabajo compartidos ni informes.
2. **Administrador PostgreSQL.** Para una rotación o un rol nuevo, puede usar `\password` en una sesión interactiva administrativa ya autorizada que no capture entradas. En un runner no interactivo, hace falta una rutina revisada que genere o reciba la credencial en memoria, aplique la contraseña sin registrar SQL sensible y verifique la autenticación. Una opción es preparar una versión candidata protegida en Secrets Manager, con su ID de operación, y ejecutar una rutina con permisos estrechos para acceder a esa etapa y conectarse como administrador. Después de probar una conexión nueva, el custodio publica la candidata como `AWSCURRENT`. La tarea de migración actual no tiene escritura sobre ninguno de esos secretos y su lectura del prefijo de tenants no admite etapas candidatas. La vía de escritura segura exige esa sesión administrativa o un ejecutor y permiso temporal explícitamente aprobados. No reutilizar la política de escritura del secreto de migración de `cafeteria`. Si se usa una clave KMS propia, revisar también los permisos de cifrado y descifrado de cada actor.
3. **Administrador y custodio en una sola ventana coordinada.** Registrar IDs de operación y etapas, sin valores. Después de cualquier interrupción, volver a leer metadatos, estado y grants PostgreSQL, y autenticar en una conexión nueva con la versión vigente o con la candidata entregada de forma segura. Si PostgreSQL ya cambió pero el secreto no, terminar la publicación solo tras validar la candidata. Si el secreto cambió pero PostgreSQL no, recuperar la etapa que todavía autentica o completar la operación autorizada con la misma candidata. No repetir con otra contraseña, crear otro rol, eliminar un secreto ni retroceder etapas sin comprobar qué credencial acepta la base y qué consumidores la usan. Si la autenticación de ninguna versión se puede comprobar, escalar al custodio para una única rotación coordinada. Para cambios de referencia, confirmar que el destino nuevo funciona antes de cambiar la fila y conservar el valor previo para reversión controlada.

Estas operaciones pueden generar cargos de Secrets Manager por secreto y solicitudes, de KMS si se usa una clave propia y de Fargate/Logs por un ejecutor administrativo. Si se rota un rol existente, el cambio puede afectar a consumidores aunque el proceso de ECS y RDS siga encendido. Un secreto con URI de PostgreSQL no provisiona de por sí el rol, la base ni los grants.

## Fase 4 · Volver a evaluar RestoreTask :5

**Ejecutor:** operador autorizado, en una tarea puntual de solo lectura con RestoreTask `:5` y override revisado, sin ejecutar el programa de restauración. Confirmar output, imagen, roles, referencias vigentes y conectividad. Exigir autenticación nueva con mantenimiento en `postgres` en el RDS previsto y TLS verificado, atributos y permisos PostgreSQL esperados, dos tenants activos con bases distintas, y resolución del secreto de la sonda por el rol de tarea real. Con la conexión de aplicación de la sonda deben resultar verdaderos `base_correcta`, `caja_operativa` y `usuario_propio`. La tarea debe emitir la evidencia en el stream previsto y salir con código 0. Comparar también permiso efectivo y alcance de lectura versionada de S3 según la autorización del operador. La lectura del cuerpo, el hash calculado, la restauración, el esquema v9 de la temporal y el solapamiento siguen **NO VERIFICADOS** y corresponden al ensayo posterior, sin repetir el cotejo de metadatos del dump. Costo de una tarea Fargate corta y sus logs e IPv4.

**Única decisión inmediata:** autorizar una ejecución del diagnóstico de solo lectura de la fase 1 con la definición de migración, solo después de cotejar los prerrequisitos de su lanzamiento. Las ramas de corrección y el ensayo requieren sus decisiones posteriores.
