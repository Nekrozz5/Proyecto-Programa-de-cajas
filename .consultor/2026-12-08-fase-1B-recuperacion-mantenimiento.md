# Fase 1B · Recuperación de restore-admin

> 🛡️ **[Validación de Modelo]** Codex es adecuado para el diagnóstico y la validación local. El identificador exacto y el esfuerzo no están expuestos.

## Diagnóstico

La tarea `7d7408d58f6d4c1e9867bea1fb770ebb` salió con código 1 y último evento `detener_y_reconciliar custodiar_candidata`. El operador verificó que `85713c38-64d3-47c6-89a4-2ae26bac73ee` tiene `RESTOREBOOTSTRAP`, que `inicio-85713c38-64d3-47c6-89a4-2ae26bac73ee` conserva `AWSCURRENT` y que la política `ANPAS3HOG2BR6XRBKBF44` fue retirada. La ausencia del rol corresponde al diagnóstico previo. El catálogo actual y el contenido de la candidata siguen pendientes de confirmación. [Alta](2026-12-07-fase-1B-alta-mantenimiento.md#2-programa-incluido-en-el-override) · [Revisión IAM](2026-12-07-fase-1B-revision-iam.md#inventario-comprobado)

| En orden dentro de `custodiar_candidata` | Qué permite concluir la evidencia | Mensaje fijo propuesto para instrumentar el alta |
| --- | --- | --- |
| Generar 32 bytes aleatorios, formar la URL y serializar el JSON en memoria | Un fallo aquí impediría enviar la escritura. Se descarta como explicación de una versión creada por esa misma ejecución, siempre que se atribuya el UUID a ella y se descarte otro escritor. | `candidata_preparar_fallo` |
| `PutSecretValue` con ARN, UUID como `ClientRequestToken` y `RESTOREBOOTSTRAP` | La versión existe. Una denegación definitiva o un fallo previo a toda escritura no explican por sí solos su creación por esa tarea. Sigue siendo compatible que AWS aceptara la escritura y se perdiera la respuesta, incluso si un reintento posterior falló. | `candidata_put_fallo_reconciliar`, `candidata_put_confirmado` |
| Inmediatamente, `DescribeSecret` por nombre | Puede fallar por red, servicio o autorización efectiva, incluso por vencimiento durante la tarea. La retirada comprobada después no prueba una denegación durante la ejecución. Una lectura exitosa también puede reflejar todavía solo el marcador. | `candidata_describe_fallo`, `candidata_etapas_pendientes` |
| `state(d)` y exigencia de fase `candidata` | El código exige que una sola lectura posterior ya muestre las dos etapas actualizadas. El marcador solo produce fase `marcador` y falla la exigencia. Una descripción, ARN, configuración o etiquetas inesperadas también pueden fallar. La fotografía posterior no fija lo que devolvió la lectura. Se repite el mismo supuesto tras `CreateSecret` y tras mover `AWSCURRENT`. | `candidata_metadatos_incompatibles`, `candidata_etapas_incompatibles`, `candidata_etapas_no_confirmadas` |
| Cambio a `leer_candidata`, luego `GetSecretValue` con UUID y etapa, JSON y URL | Queda fuera del paso fallido si se ejecutó este código. También quedan fuera la creación del rol, las conexiones nuevas y la publicación. El marcador en `AWSCURRENT` concuerda con que la tarea no publicó. | `candidata_get_fallo`, `candidata_valor_no_acreditado`, `candidata_verificada` |

La consistencia eventual es compatible con la evidencia. La prueba local reprodujo el mismo evento con una excepción del PUT, una excepción del Describe y un Describe que devolvió solo el marcador. El evento no distingue esas causas. Los mensajes propuestos se eligen en el límite de cada operación y omiten la excepción, el cuerpo de la respuesta, SQL, URL, contraseñas y verificadores. [Contrato de PutSecretValue](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_PutSecretValue.html) · [Consistencia de Secrets Manager](https://docs.aws.amazon.com/secretsmanager/latest/userguide/troubleshoot.html#troubleshoot_general_eventual-consistency)

El serializador Bash del alta contiene comillas simples dentro del argumento exterior delimitado también con comillas simples. Bash elimina las interiores y produce, entre otros, `require(node:zlib)`. El JSON se puede construir y descomprimir, pero ese cargador termina en `SyntaxError` al arrancar. El evento de la tarea acredita que alguna versión del programa arrancó. El defecto del bloque local no explica ese evento y la copia que ejecutó el operador no está acreditada aquí.

## Recuperación propuesta

Una sola ejecución con el UUID fijo. Antes de abrir IAM, comprobar que la tarea original terminó y reservar el uso de la revisión de migración durante la intervención. Cotejar la revisión r5, ambos roles, el ID inmutable del rol de tarea, la red, el RDS privado y el ARN completo del secreto. El operador obtiene solo metadatos. Aplicar los cotejos de adjuntos y retirada del informe IAM a un objeto nuevo con vencimiento explícito y registrar su ID. Revisar la auditoría PostgreSQL antes del lanzamiento para impedir que el DDL capture el verificador SCRAM o que las sesiones de la tarea registren material sensible. [Procedimiento de IAM](2026-12-07-fase-1B-revision-iam.md#comandos-del-operador) · [Identidad y destino del alta](2026-12-07-fase-1B-alta-mantenimiento.md#1-preflight-de-wsl-y-lanzamiento)

1. La tarea exige el modo `recuperar`, el UUID fijo, el ARN completo cotejado, nombre, descripción exacta `Alta mantenimiento <UUID>`, sin eliminación, CMK ni rotación habilitada. Bajo el lock de sesión del alta, comprueba que el rol siga ausente y exige exactamente el marcador en `AWSCURRENT` y el UUID en `RESTOREBOOTSTRAP`. Si el rol existe, detener y reconciliar mediante lectura, aun si parece conforme. Ya publicado, etapas ajenas o falta del marcador también requieren reconciliación.
2. Solo se permite esperar por una fotografía anterior reconocible. Antes del DDL, se puede repetir `DescribeSecret` cuando solo se ve el marcador propio. Tras mover `AWSCURRENT`, se puede repetir cuando aún se ve exactamente la pareja anterior. En ambos casos hay cuatro lecturas como máximo con pausas de 250, 500 y 1.000 ms. Una estructura inesperada o un error de API detiene. Si el valor no puede acreditarse a partir de ARN, UUID, etapa y formato exacto, detener antes de escribir.
3. Verificar autoridad maestra, revisar de nuevo catálogo y etapas dentro de la transacción y crear el rol y su grant directo de `CONNECT` en un solo commit. La contraseña se toma exclusivamente de la candidata. Solo se genera la sal SCRAM, que es parte del verificador. Un fallo de esta transacción, del commit o de su respuesta obliga a cotejar el catálogo antes de decidir cómo continuar.
4. Exigir primero que una conexión nueva con el valor fijo de prueba, fuera del formato de la candidata, reciba `28P01`. Abrir otra conexión nueva con la candidata, validar CA y nombre del servidor, y confirmar desde la sesión identidad, TLS, base, puerto y versión de PostgreSQL. Con el lock todavía tomado, volver a comprobar el catálogo y las etapas, luego mover explícitamente `AWSCURRENT` del marcador al UUID. El ID de origen protege contra una publicación concurrente sobre otra versión. El lock coordina las tareas de este procedimiento. La reserva operativa sigue siendo necesaria frente a otros escritores del secreto o del catálogo.
5. Confirmar el marcador en `AWSPREVIOUS` y el UUID en `AWSCURRENT` y `RESTOREBOOTSTRAP`. Leer por UUID y `AWSCURRENT`, cotejar que es la misma candidata y volver a autenticar por TLS en otra conexión nueva. Exigir `cierre_ok`, salida 0 y la comprobación de metadatos del operador. Si el movimiento falla o se pierde su respuesta, reconciliar por lectura sin volver a mover la etapa a ciegas. Retirar y comprobar IAM al terminar o detener la intervención.

## Política temporal propuesta

Materializar `@ARN_EXACTO@` con el ARN completo observado por el operador, incluido el sufijo, y `@EXPIRA_UTC@` con el final de la ventana aprobada en ISO 8601 UTC. Cotejar ambos antes de crear la política, y el documento e identidad del rol antes de adjuntarla. Usar una ventana única de hasta 45 minutos, según la revisión previa. El rol de **tarea** r5 es `ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT`, ID `AROAS3HOG2BRSRBHXG46S`. El rol de ejecución conserva el acceso que usa ECS al arrancar. [Revisión del alcance](2026-12-07-fase-1B-revision-iam.md#autorización-de-las-llamadas-del-procedimiento)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DescribeRestoreAdmin",
      "Effect": "Allow",
      "Action": "secretsmanager:DescribeSecret",
      "Resource": "@ARN_EXACTO@",
      "Condition": {
        "StringEquals": {"aws:RequestedRegion": "us-east-2"},
        "DateLessThan": {"aws:CurrentTime": "@EXPIRA_UTC@"}
      }
    },
    {
      "Sid": "ReadOnlyRecoveryVersion",
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "@ARN_EXACTO@",
      "Condition": {
        "StringEquals": {
          "aws:RequestedRegion": "us-east-2",
          "secretsmanager:VersionId": "85713c38-64d3-47c6-89a4-2ae26bac73ee",
          "secretsmanager:VersionStage": ["RESTOREBOOTSTRAP", "AWSCURRENT"]
        },
        "DateLessThan": {"aws:CurrentTime": "@EXPIRA_UTC@"}
      }
    },
    {
      "Sid": "MoveCurrentOnly",
      "Effect": "Allow",
      "Action": "secretsmanager:UpdateSecretVersionStage",
      "Resource": "@ARN_EXACTO@",
      "Condition": {
        "StringEquals": {
          "aws:RequestedRegion": "us-east-2",
          "secretsmanager:VersionStage": "AWSCURRENT"
        },
        "DateLessThan": {"aws:CurrentTime": "@EXPIRA_UTC@"}
      }
    }
  ]
}
```

La política omite `CreateSecret` y `PutSecretValue`. IAM limita el movimiento a la etapa y al ARN. Los IDs de origen y destino se controlan en el programa porque IAM carece de condiciones para ambos argumentos. Durante la ventana cualquier sesión del rol podría solicitar otro movimiento válido de `AWSCURRENT` sobre ese ARN. Para un cierre posterior exclusivamente de lectura, quitar `MoveCurrentOnly` y limitar la lectura a `AWSCURRENT`. [Acciones y condiciones](https://docs.aws.amazon.com/service-authorization/latest/reference/list_secretsmanager.html) · [Movimiento de etapas](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_UpdateSecretVersionStage.html)

## Comando para el operador

En WSL, usar el bloque de preflight del informe de alta desde `(` hasta el final del cotejo de `describe-task-definition` (incluida la línea `' "$revision" "$master"`). Fijar desde el inicio `MODO=recuperar` y `ALTA_ID=85713c38-64d3-47c6-89a4-2ae26bac73ee`. Sustituir todo lo que sigue a ese cotejo, incluido el cierre del subshell, por el bloque siguiente. De ese modo se conservan los cotejos de WSL, identidad, CloudFormation, instancia RDS, red e inyección de la identidad maestra. Rellenar `ARN_AUTORIZADO` con el mismo ARN que en la política. Ejecutar el conjunto tras aprobar la ventana y verificar la política. [Bloque de preflight](2026-12-07-fase-1B-alta-mantenimiento.md#1-preflight-de-wsl-y-lanzamiento)

```bash
  [[ $MODO == recuperar && $ALTA_ID == 85713c38-64d3-47c6-89a4-2ae26bac73ee ]]
  ARN_AUTORIZADO='PEGAR_ARN_EXACTO_APROBADO'
  ROLE=ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT
  ROLE_ID=AROAS3HOG2BRSRBHXG46S
  TD=arn:aws:ecs:us-east-2:195920580707:task-definition/ProgramaCajasEcsDevTenantMigrationTaskC53214C3:5
  [[ $revision == "$TD" ]]
  [[ $(a iam get-role --role-name "$ROLE" --query Role.RoleId --output text) == "$ROLE_ID" ]]
  [[ $(a ecs describe-task-definition --task-definition "$revision" --query taskDefinition.taskRoleArn --output text) == "arn:aws:iam::195920580707:role/$ROLE" ]]
  [[ $(a ecs describe-task-definition --task-definition "$revision" --query taskDefinition.executionRoleArn --output text) == arn:aws:iam::195920580707:role/ProgramaCajasEcsDev-TenantMigrationTaskExecutionRol-njZL8vzOa1dC ]]
  original=7d7408d58f6d4c1e9867bea1fb770ebb
  [[ $(a ecs describe-tasks --cluster "$cluster" --tasks "$original" --query 'tasks[0].lastStatus' --output text) == STOPPED ]]
  [[ $(a ecs describe-tasks --cluster "$cluster" --tasks "$original" --query "tasks[0].containers[?name=='App'].exitCode | [0]" --output text) == 1 ]]
  [[ $(a ecs list-tasks --cluster "$cluster" --started-by "$ALTA_ID" --query 'length(taskArns)' --output text) == 0 ]]
  arn=$(a secretsmanager describe-secret --secret-id "$nombre" --query ARN --output text)
  [[ $arn == "$ARN_AUTORIZADO" ]]
  subnets=$(a ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" \
    'Name=tag:aws-cdk:subnet-type,Values=Public' 'Name=state,Values=available' --output json |
    node -e '
      const s = JSON.parse(require("node:fs").readFileSync(0)).Subnets.map(x=>x.SubnetId);
      if (!s.length || !s.every(x=>/^subnet-[a-f0-9]+$/.test(x))) process.exit(1);
      process.stdout.write(s.sort().join(","));
    ')
  [[ $sg =~ ^sg-[a-f0-9]+$ ]]
  # BEGIN SERIALIZADOR RECUPERACION
  override=$(node - "$host" "$ALTA_ID" "$MODO" "$arn" <<'JS'
const { readFileSync } = require('node:fs');
const { gzipSync } = require('node:zlib');
const [host, id, mode, arn] = process.argv.slice(2);
const uuid = '85713c38-64d3-47c6-89a4-2ae26bac73ee';
const path = '.consultor/2026-12-08-fase-1B-recuperacion-mantenimiento.md';
const chunks = [...readFileSync(path, 'utf8').matchAll(/^\/\/ BEGIN RECUPERACION ECS\n[\s\S]*?^\/\/ END RECUPERACION ECS$/gm)];
if (mode !== 'recuperar' || id !== uuid || chunks.length !== 1 ||
    !/^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host) ||
    !/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/restore-admin-[A-Za-z0-9]{6}$/.test(arn)) {
  process.exit(1);
}
const payload = gzipSync(chunks[0][0]).toString('base64');
const loader = "try { eval(require('node:zlib').gunzipSync(Buffer.from(process.argv.pop(), 'base64')).toString('utf8')); } catch { console.log('detener_y_reconciliar arranque'); process.exitCode = 1; }";
const command = ['node', '-e', loader, host, id, mode, arn, payload];
const json = JSON.stringify({containerOverrides:[{name:'App', command}]});
if (Buffer.byteLength(json) > 7400) process.exit(1);
process.stdout.write(json);
JS
  )
  # END SERIALIZADOR RECUPERACION
  nonce=$(node -p 'require("node:crypto").randomUUID()')
  printf 'Recuperación %s · token ECS %s\n' "$ALTA_ID" "$nonce"
  task=$(a ecs run-task --cluster "$cluster" --task-definition "$revision" \
    --client-token "$nonce" --started-by "$ALTA_ID" --launch-type FARGATE --platform-version 1.4.0 \
    --count 1 --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=ENABLED}" \
    --overrides "$override" --query 'tasks[0].taskArn' --output text) || {
      printf 'Lanzamiento incierto. Reconciliar por token ECS antes de reintentar.\n' >&2
      exit 1
    }
  [[ $task == arn:aws:ecs:us-east-2:195920580707:task/* ]] || {
    printf 'Sin ARN confirmado. Reconciliar por token ECS.\n' >&2
    exit 1
  }
  printf 'Tarea ECS %s\n' "${task##*/}"
  a ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
  code=$(a ecs describe-tasks --cluster "$cluster" --tasks "$task" \
    --query "tasks[0].containers[?name=='App'].exitCode | [0]" --output text)
  events=$(a logs get-log-events --log-group-name /ecs/programa-cajas-dev --log-stream-name "app/App/${task##*/}" \
    --start-from-head --query 'events[].message' --output text)
  printf 'Salida App %s\n%s\n' "$code" "$events"
  [[ $code == 0 && $events =~ (^|[[:space:]])cierre_ok($|[[:space:]]) ]]
  a secretsmanager describe-secret --secret-id "$arn" --output json |
    node -e '
      const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const [arn, id] = process.argv.slice(1);
      const v = d.VersionIdsToStages;
      if (d.ARN !== arn || d.Name !== "programa-cajas/dev/restore-admin" || d.Description !== "Alta mantenimiento " + id ||
          d.DeletedDate || d.KmsKeyId || d.RotationEnabled || !v || Object.keys(v).length !== 2 ||
          !Array.isArray(v["inicio-" + id]) || v["inicio-" + id].join(",") !== "AWSPREVIOUS" ||
          !Array.isArray(v[id]) || v[id].slice().sort().join(",") !== "AWSCURRENT,RESTOREBOOTSTRAP") process.exit(1);
      console.log("metadatos_cierre_ok");
    ' "$arn" "$ALTA_ID"
)
```

Si el cotejo final en WSL está retrasado, repetir solo la lectura de metadatos y cotejarla con la salida de la tarea. Un estado ajeno o incoherente exige detenerse. Recuperar logs o metadatos del mismo lanzamiento si la espera del CLI se interrumpe. El token ECS identifica ese lanzamiento y es independiente del UUID del secreto.

## Programa del override

```javascript
// BEGIN RECUPERACION ECS
const { Client } = require('pg');
const { readFileSync } = require('node:fs');
const { checkServerIdentity } = require('node:tls');
const { randomBytes, pbkdf2Sync, createHmac, createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const sm = require('@aws-sdk/client-secrets-manager');
const [host, id, mode, arn] = process.argv.slice(1);
const name = 'programa-cajas/dev/restore-admin';
const role = 'programa_cajas_restore';
const marker = 'inicio-' + id;
const boot = 'RESTOREBOOTSTRAP';
const current = 'AWSCURRENT';
const env = process.env;
const api = new sm.SecretsManagerClient({region:'us-east-2', maxAttempts:1});
let step = 'destino';
const timer = setTimeout(() => { console.log('tiempo_agotado ' + step); process.exit(1); }, 100000);
function need(ok) { if (!ok) throw new Error(); }
function call(op, args) { return api.send(new sm[op + 'Command']({SecretId:arn, ...args})); }
function client(user, password) {
  return new Client({
    host, port:5432, database:'postgres', user, password,
    ssl:{ca:readFileSync(env.PG_SSL_CA,'utf8'), rejectUnauthorized:true,
      checkServerIdentity:(_,cert)=>checkServerIdentity(host,cert)},
    enableChannelBinding:true, connectionTimeoutMillis:5000,
    statement_timeout:5000, lock_timeout:3000, application_name:'recuperar_mantenimiento'
  });
}
async function row(c, sql, args) { return (await c.query(sql,args)).rows[0]; }
async function session(c, user) {
  need((await row(c,`SELECT current_database()='postgres' AND current_user=$1
    AND session_user=$1 AND inet_server_port()=5432
    AND current_setting('server_version_num')::int BETWEEN 160000 AND 169999
    AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS ok`,[user]))?.ok === true);
}
function catalog(c) {
  return row(c,`SELECT rolcanlogin AND rolcreatedb AND NOT rolinherit
    AND NOT rolsuper AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
    AND rolvaliduntil IS NULL AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid)
    AND EXISTS(SELECT 1 FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) x
      WHERE d.datname='postgres' AND x.grantee=r.oid AND x.privilege_type='CONNECT' AND NOT x.is_grantable)
    AND has_database_privilege(r.oid,'postgres','CONNECT') AS ok
    FROM pg_roles r WHERE rolname=$1`,[role]);
}
function hasLabels(labels, ...expected) {
  return Array.isArray(labels) && labels.length === expected.length &&
    expected.every(label => labels.includes(label));
}
async function readState(boundary) {
  step = boundary + '_describe';
  const d = await call('DescribeSecret');
  step = boundary + '_metadatos';
  need(d?.ARN === arn && d.Name === name && d.Description === 'Alta mantenimiento ' + id &&
    !d.DeletedDate && !d.KmsKeyId && !d.RotationEnabled);
  step = boundary + '_etapas';
  const v = d.VersionIdsToStages;
  need(v && typeof v === 'object' && !Array.isArray(v));
  const count = Object.keys(v).length;
  if (count === 1 && hasLabels(v[marker], current)) return 'marcador';
  if (count === 2 && hasLabels(v[marker], current) && hasLabels(v[id], boot)) return 'candidata';
  if (count === 2 && hasLabels(v[marker], 'AWSPREVIOUS') && hasLabels(v[id], current, boot)) return 'publicada';
  throw new Error();
}
async function expectState(boundary, expected, stale) {
  for (const ms of [250,500,1000,0]) {
    const state = await readState(boundary);
    if (state === expected) return;
    step = boundary + '_etapas';
    need(state === stale);
    step = boundary + '_etapas_no_confirmadas';
    need(ms > 0);
    console.log(boundary + '_etapas_pendientes');
    await delay(ms);
  }
}
async function readPassword(label, boundary) {
  step = boundary + '_get';
  const x = await call('GetSecretValue',{VersionId:id, VersionStage:label});
  step = boundary + '_valor';
  const labels = label === boot ? [boot] : [current,boot];
  need(x?.ARN === arn && x.Name === name && x.VersionId === id &&
    hasLabels(x.VersionStages,...labels) && typeof x.SecretString === 'string');
  const fields = JSON.parse(x.SecretString);
  need(fields && Object.keys(fields).length === 1 && typeof fields.connectionString === 'string');
  const password = new URL(fields.connectionString).password;
  need(/^[A-Za-z0-9_-]{43}$/.test(password) &&
    fields.connectionString === 'postgresql://' + role + ':' + password + '@' + host + ':5432/postgres');
  return password;
}
function scram(password) {
  const salt = randomBytes(16);
  const key = pbkdf2Sync(password,salt,4096,32,'sha256');
  const hmac = label => createHmac('sha256',key).update(label).digest();
  const stored = createHash('sha256').update(hmac('Client Key')).digest('base64');
  return 'SCRAM-SHA-256$4096:' + salt.toString('base64') + '$' + stored + ':' + hmac('Server Key').toString('base64');
}
async function authenticate(password) {
  const c = client(role,password);
  try {
    await c.connect();
    await session(c,role);
  } finally { await c.end().catch(()=>{}); }
}
async function requirePassword() {
  const c = client(role,'valor-fijo-invalido-para-la-sonda');
  try {
    await c.connect();
  } catch(e) {
    if (e.code === '28P01') return;
    throw e;
  } finally { await c.end().catch(()=>{}); }
  throw new Error();
}
async function main() {
  need(id === '85713c38-64d3-47c6-89a4-2ae26bac73ee' && mode === 'recuperar' &&
    /^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/restore-admin-[A-Za-z0-9]{6}$/.test(arn) &&
    /^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host) &&
    env.RDS_MASTER_HOST === host && env.RDS_MASTER_PORT === '5432' &&
    env.RDS_MASTER_USERNAME === 'posadmin' && env.RDS_MASTER_PASSWORD && env.PG_SSL_CA);
  step = 'sesion_maestra_tls';
  const admin = client('posadmin',env.RDS_MASTER_PASSWORD);
  try {
    await admin.connect();
    await session(admin,'posadmin');
    step = 'lock_catalogo';
    need((await row(admin,'SELECT pg_try_advisory_lock(104180,20261207) AS ok'))?.ok === true);
    step = 'catalogo_inicial';
    need(!(await catalog(admin)));
    await expectState('inicio','candidata','marcador');
    const password = await readPassword(boot,'candidata');
    console.log('candidata_verificada');
    step = 'autoridad_sql';
    need((await row(admin,`SELECT (rolsuper OR (rolcreaterole AND rolcreatedb)) AND
      has_database_privilege(current_user,'postgres','CONNECT WITH GRANT OPTION') AS ok
      FROM pg_roles WHERE rolname=current_user`))?.ok === true);
    step = 'iniciar_transaccion';
    await admin.query('BEGIN');
    try {
      await admin.query("SET LOCAL createrole_self_grant = ''");
      step = 'catalogo_pre_ddl';
      need(!(await catalog(admin)));
      await expectState('pre_ddl','candidata');
      step = 'crear_rol';
      await admin.query(`CREATE ROLE programa_cajas_restore LOGIN CREATEDB NOINHERIT
        NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${scram(password)}'`);
      step = 'grant_connect';
      await admin.query('GRANT CONNECT ON DATABASE postgres TO programa_cajas_restore');
      step = 'catalogo_transaccion';
      need((await catalog(admin))?.ok === true);
      step = 'commit_rol';
      await admin.query('COMMIT');
    } catch(e) { await admin.query('ROLLBACK').catch(()=>{}); throw e; }
    step = 'rechazo_tls_sonda';
    await requirePassword();
    step = 'autenticacion_tls_candidata';
    await authenticate(password);
    console.log('autenticacion_tls_comprobada');
    step = 'catalogo_pre_publicar';
    need((await catalog(admin))?.ok === true);
    await expectState('pre_publicar','candidata');
    step = 'mover_awscurrent';
    await call('UpdateSecretVersionStage',{VersionStage:current, MoveToVersionId:id, RemoveFromVersionId:marker});
    await expectState('cierre','publicada','candidata');
    const published = await readPassword(current,'publicada');
    step = 'publicada_misma_candidata';
    need(published === password);
    step = 'catalogo_cierre';
    need((await catalog(admin))?.ok === true);
    step = 'autenticacion_tls_publicada';
    await authenticate(published);
    console.log('cierre_ok');
  } finally { await admin.end().catch(()=>{}); }
}
main().catch(()=>{
  console.log('detener_y_reconciliar ' + step);
  process.exitCode = 1;
}).finally(()=>{clearTimeout(timer); api.destroy();});
// END RECUPERACION ECS
```

## Comprobaciones locales

- En Bash 5.3.9 de WSL y Node 22.23.5, `bash -n` aceptó el bloque compuesto. Se ejecutó el serializador exacto con datos simulados. Aceptó `recuperar` con el UUID fijo y rechazó `alta` y un UUID distinto. El override conservó host, UUID, modo y ARN en orden y descomprimió exactamente el programa. Midió 4.717 bytes, por debajo del máximo interno de 7.400 y del límite ECS de 8.192.
- Se ejecutó el comando real `node -e` del override con módulos sustituidos en memoria. Pasaron 23 casos, entre ellos ausencia del mapa o del marcador, etapas extrañas o duplicadas, una versión extra, el rol ya presente, un valor ilegible o inválido, cambios antes del DDL o de la publicación y fotografías transitoriamente retrasadas al inicio y al cierre. Los retrasos persistentes se detuvieron al agotar las cuatro lecturas.
- La traza válida exigió leer la candidata antes del DDL, confirmar el commit, rechazar la sonda de contraseña, autenticar con la candidata antes de mover `AWSCURRENT` y volver a autenticar con la versión publicada. Los casos de sonda aceptada, autenticación fallida y cambio antes de publicar bloquearon el movimiento. La pérdida simulada de respuesta del movimiento produjo exactamente un intento y requirió reconciliación. No aparecieron valores sensibles simulados en la salida.
- Se materializó el JSON IAM con ARN y vencimiento simulados. Se verificaron las tres acciones, región, UUID y etapas. Las comprobaciones son locales. Quedan por acreditar la autorización efectiva, las sesiones TLS reales, el catálogo actual y la lectura de la candidata real. En esta revisión no se contactó a AWS, Docker ni PostgreSQL, no se abrió IAM y no se lanzó ninguna tarea.

## Decisión del operador

Autorizar o rechazar una nueva ventana IAM de hasta 45 minutos para **un único intento de recuperación** del UUID `85713c38-64d3-47c6-89a4-2ae26bac73ee`, con ARN exacto, lectura de esa versión y el riesgo residual del permiso de mover `AWSCURRENT`. Si se autoriza, verificar primero los metadatos del secreto y la tarea detenida, aplicar los cotejos del rol y de la política nueva y ejecutar solo el modo `recuperar`. Si el estado difiere del esperado o el intento queda incierto, detener, retirar y comprobar la política, y reconciliar por lectura antes de decidir otra intervención.
