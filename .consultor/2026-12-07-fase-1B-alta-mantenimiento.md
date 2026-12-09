# Fase 1B · Alta del acceso de mantenimiento

Proyecto `195920580707`, región `us-east-2`, RDS privado `programa-cajas-dev-db`, base `postgres`. Este documento se entrega para revisión. La ejecución posterior crea únicamente el rol `programa_cajas_restore` y el secreto `programa-cajas/dev/restore-admin`, además de la tarea puntual que los habilita.

## Evidencia y ruta de ejecución

El operador reportó la tarea diagnóstica `50879257f58b4e7fada803a2d97fc293`, salida 0 y ausencia del rol en el catálogo. La salida original de esa tarea no se encontró en el checkout. El plan diagnóstico documenta la consulta y la ruta de lanzamiento. El informe del preflight r5 registró `ResourceNotFoundException` para el secreto, corroborada con el listado que incluyó eliminaciones pendientes. Ambas ausencias se vuelven a verificar en la ejecución. [Plan diagnóstico](2026-12-07-fase-1B-plan-correccion.md#fase-1--diagnóstico-de-solo-lectura) · [Informe preflight r5](2026-12-07-fase-1B-preflight-r5.md) · [Contrato de mantenimiento](../docs/RESPALDOS_S3.md#L62)

La tarea puntual usa `MigrationTaskDefinitionArn`, la red de aplicación y las credenciales maestras que ECS ya inyecta. El override sustituye todo el comando de `App`. El programa emplea únicamente la base `postgres` y su destino se coteja con CloudFormation, RDS, la inyección maestra y el certificado de RDS. La tarea r5 de restauración se reserva para su fase, pues exige el campo `connectionString` al arrancar. [Definición ECS](../infra/lib/ecs-stack.js#L104) · [RDS](../infra/lib/database-stack.js) · [Lanzamiento en la red de aplicación](../deploy/aws-dev.sh#L299) · [CA en la imagen](../Dockerfile#L23)

## Permisos y condiciones para el operador

| Quién | Acción, recurso y momento |
| --- | --- |
| Operador con perfil `jairo-admin` | `sts:GetCallerIdentity` para cotejar su identidad. `cloudformation:DescribeStacks` en `ProgramaCajasEcsDev`, `ProgramaCajasNetworkDev` y `ProgramaCajasDatabaseDev`, `rds:DescribeDBInstances` para `programa-cajas-dev-db`, `ec2:DescribeSubnets` para descubrir las subredes de la VPC y `ecs:DescribeTaskDefinition` para inspeccionar la revisión de migración. `secretsmanager:DescribeSecret` sobre el secreto de destino durante el preflight y el cierre. |
| Operador que lanza y observa | `ecs:RunTask` sobre la revisión resuelta en el clúster de dev, `iam:PassRole` sobre sus dos roles exactos con destino `ecs-tasks.amazonaws.com`, `ecs:DescribeTasks` sobre las tareas lanzadas y `ecs:ListTasks` en el clúster si es necesario localizar una respuesta de lanzamiento perdida. `logs:GetLogEvents` sobre `/ecs/programa-cajas-dev`, stream `app/App/<id>`. |
| Rol de ejecución ECS existente | Lectura de los secretos de aplicación y maestro ya referenciados, descarga de ECR y escritura en el stream existente de CloudWatch Logs. La evidencia diagnóstica reportada acredita el arranque de aquella tarea. El bloque imprime los ARN actuales de ambos roles para cotejarlos antes de autorizar el lanzamiento. |
| **Rol de tarea de migración** (`taskRoleArn` impreso por el preflight) | **Permiso faltante en la definición:** `secretsmanager:DescribeSecret` durante el preflight, la recuperación y el cierre, `secretsmanager:CreateSecret` para el marcador inicial, `secretsmanager:PutSecretValue` para custodiar la candidata, `secretsmanager:GetSecretValue` para verificar la candidata y `AWSCURRENT`, y `secretsmanager:UpdateSecretVersionStage` para publicar. Todas estas acciones se limitan a `arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/restore-admin-??????`. El permiso existente sobre el secreto de migración de cafeteria queda fuera de esta operación. |
| Identidad maestra inyectada en `App` | `LOGIN` y acceso a `postgres`, autoridad para crear un rol con `CREATEDB` y para conceder `CONNECT` sobre `postgres`. La tarea verifica la sesión y ambas autoridades antes de mutar. El rol dedicado recibe `LOGIN CREATEDB NOINHERIT NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS` y un grant directo de `CONNECT` en `postgres`. En PostgreSQL 16 se puede registrar una membresía administrativa del creador hacia el rol creado. El verificador comprueba que el rol dedicado sea miembro de cero roles. [Atributos de PostgreSQL 16](https://www.postgresql.org/docs/16/role-attributes.html) |

La ampliación temporal del rol de tarea requiere decisión de IAM independiente. El ámbito de creación admite una condición adicional `secretsmanager:Name = programa-cajas/dev/restore-admin`. Usa la clave administrada `aws/secretsmanager`; cualquier requisito de CMK obliga a revisar la vía y sus permisos. Acredita el alcance efectivo frente a SCP/RCP y límites aplicables antes del lanzamiento, y deja la retirada del acceso temporal acordada para después del cierre. El operador de WSL solo lee metadatos del secreto. [Políticas de identidad de Secrets Manager](https://docs.aws.amazon.com/secretsmanager/latest/userguide/auth-and-access_iam-policies.html) · [Acciones y recursos](https://docs.aws.amazon.com/service-authorization/latest/reference/list_secretsmanager.html)

## 1. Preflight de WSL y lanzamiento

Copia el bloque Bash completo desde el checkout. En su primera ejecución, con `MODO=preflight`, muestra la revisión y los roles, coteja destino y ausencia del secreto, y termina. Una vez autorizado el lanzamiento y disponible el acceso de IAM revisado, cambia la primera línea a `MODO=alta`. Conserva el UUID de operación que imprime antes de lanzar: es identificador de correlación y versión, sin material secreto. El modo `recuperar` exige ese mismo UUID.

```bash
(
  set +x
  set -euo pipefail
  MODO=preflight
  ALTA_ID='' # Solo para recuperar, pegar aquí el UUID que imprimió el alta.
  cd /home/jairo/proyectos/programa-cajas
  [[ $(pwd -P) == /home/jairo/proyectos/programa-cajas ]]
  [[ $(uname -sr) == *microsoft*WSL* || $(uname -sr) == *Microsoft* ]]
  [[ $MODO =~ ^(preflight|alta|recuperar)$ ]]
  export AWS_PROFILE=jairo-admin AWS_REGION=us-east-2 AWS_DEFAULT_REGION=us-east-2 AWS_PAGER=''
  export AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true
  source deploy/lib/aws-guard.sh
  reject_exported_credentials
  command -v aws >/dev/null
  docker info >/dev/null
  a() { aws --no-cli-pager --profile "$AWS_PROFILE" --region "$AWS_REGION" "$@"; }
  [[ $(a sts get-caller-identity --query Arn --output text) == arn:aws:iam::195920580707:user/jairo-admin ]]
  out() {
    local v
    v=$(a cloudformation describe-stacks --stack-name "$1" \
      --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text)
    [[ -n $v && $v != None ]]
    printf '%s' "$v"
  }
  ecs=ProgramaCajasEcsDev
  db=ProgramaCajasDatabaseDev
  net=ProgramaCajasNetworkDev
  nombre=programa-cajas/dev/restore-admin
  cluster=$(out "$ecs" ClusterName)
  revision=$(out "$ecs" MigrationTaskDefinitionArn)
  vpc=$(out "$net" VpcId)
  sg=$(out "$net" ApplicationSecurityGroupId)
  host=$(out "$db" DatabaseEndpoint)
  master=$(out "$db" MasterSecretArn)
  [[ $(out "$db" DatabasePort) == 5432 ]]
  [[ $revision == arn:aws:ecs:us-east-2:195920580707:task-definition/* ]]
  [[ $host =~ ^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$ ]]
  [[ $master == arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/rds-master-* ]]
  a rds describe-db-instances --db-instance-identifier programa-cajas-dev-db --output json |
  node -e '
    const [host, vpc] = process.argv.slice(1);
    const ds = JSON.parse(require("node:fs").readFileSync(0)).DBInstances;
    const d = ds[0];
    if (ds.length !== 1 || d.DBInstanceArn !== "arn:aws:rds:us-east-2:195920580707:db:programa-cajas-dev-db" ||
        d.DBInstanceStatus !== "available" || d.Engine !== "postgres" || !d.EngineVersion.startsWith("16.") ||
        d.MasterUsername !== "posadmin" || d.Endpoint.Address !== host || d.Endpoint.Port !== 5432 ||
        d.PubliclyAccessible !== false || d.DBSubnetGroup.VpcId !== vpc) process.exit(1);
  ' "$host" "$vpc"
  a ecs describe-task-definition --task-definition "$revision" --output json |
  node -e '
    const [revision, master] = process.argv.slice(1);
    const t = JSON.parse(require("node:fs").readFileSync(0)).taskDefinition;
    const [c] = t.containerDefinitions;
    const secret = Object.fromEntries((c.secrets || []).map(s => [s.name, s.valueFrom]));
    if (t.taskDefinitionArn !== revision || t.status !== "ACTIVE" || t.cpu !== "512" || t.memory !== "1024" ||
        t.runtimePlatform?.cpuArchitecture !== "X86_64" || t.runtimePlatform?.operatingSystemFamily !== "LINUX" ||
        !t.requiresCompatibilities.includes("FARGATE") || t.networkMode !== "awsvpc" ||
        t.containerDefinitions.length !== 1 || c.name !== "App" || c.entryPoint?.length ||
        c.image !== "195920580707.dkr.ecr.us-east-2.amazonaws.com/programa-cajas:v3.5.8" ||
        c.logConfiguration?.logDriver !== "awslogs" ||
        c.logConfiguration?.options["awslogs-group"] !== "/ecs/programa-cajas-dev" ||
        c.logConfiguration?.options["awslogs-stream-prefix"] !== "app" ||
        c.logConfiguration?.options["awslogs-region"] !== "us-east-2" ||
        !["taskRoleArn","executionRoleArn"].every(k => /^arn:aws:iam::195920580707:role\/.+/.test(t[k])) ||
        !["host","username","password"].every(k => secret["RDS_MASTER_" + k.toUpperCase()] === master + ":" + k + "::")) process.exit(1);
    console.log(JSON.stringify({revision, taskRoleArn:t.taskRoleArn, executionRoleArn:t.executionRoleArn}));
  ' "$revision" "$master"
  if [[ $MODO != recuperar ]]; then
    if meta=$(a secretsmanager describe-secret --secret-id "$nombre" --query ARN --output text 2>&1); then
      printf 'Detener y reconciliar. El secreto existe, incluso si está pendiente de eliminación.\n' >&2
      exit 1
    fi
    [[ $meta == *'(ResourceNotFoundException) when calling the DescribeSecret operation'* ]] || {
      printf 'Detener. DescribeSecret no acreditó ausencia.\n' >&2
      exit 1
    }
    printf 'Identidad, revisión, RDS privado y ausencia del secreto comprobados.\n'
    [[ $MODO != preflight ]] || exit 0
    ALTA_ID=$(node -p 'require("node:crypto").randomUUID()')
  fi
  [[ $ALTA_ID =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
  subnets=$(a ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" \
    'Name=tag:aws-cdk:subnet-type,Values=Public' 'Name=state,Values=available' --output json |
    node -e '
      const s = JSON.parse(require("node:fs").readFileSync(0)).Subnets.map(x=>x.SubnetId);
      if (!s.length || !s.every(x=>/^subnet-[a-f0-9]+$/.test(x))) process.exit(1);
      process.stdout.write(s.sort().join(","));
    ')
  [[ $sg =~ ^sg-[a-f0-9]+$ ]]
  override=$(sed -n '/^\/\/ BEGIN ALTA ECS$/,/^\/\/ END ALTA ECS$/p' \
    .consultor/2026-12-07-fase-1B-alta-mantenimiento.md |
    node -e '
      const js = require("node:fs").readFileSync(0,"utf8");
      if (!js.startsWith("// BEGIN ALTA ECS\n") || !js.trimEnd().endsWith("// END ALTA ECS")) process.exit(1);
      const [host, id, mode] = process.argv.slice(1);
      const payload = require("node:zlib").gzipSync(js).toString("base64");
      const loader = "eval(require('node:zlib').gunzipSync(Buffer.from(process.argv.pop(),'base64')).toString('utf8'))";
      const command = ["node","-e",loader,host,id,mode,payload];
      process.stdout.write(JSON.stringify({containerOverrides:[{name:"App",command}]}));
    ' "$host" "$ALTA_ID" "$MODO")
  bytes=$(printf '%s' "$override" | wc -c)
  printf 'Operación %s (%s), override %s bytes, margen %s bytes.\n' "$ALTA_ID" "$MODO" "$bytes" "$((8192-bytes))"
  (( bytes > 0 && bytes <= 7400 ))
  nonce=$(node -p 'require("node:crypto").randomUUID()')
  printf 'Clúster %s · token ECS %s\n' "$cluster" "$nonce"
  task=$(a ecs run-task --cluster "$cluster" --task-definition "$revision" \
    --client-token "$nonce" --started-by "$ALTA_ID" --launch-type FARGATE --platform-version 1.4.0 \
    --count 1 --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=ENABLED}" \
    --overrides "$override" --query 'tasks[0].taskArn' --output text)
  [[ $task == arn:aws:ecs:us-east-2:195920580707:task/* ]] || {
    printf 'Sin ARN confirmado. Reconciliar el lanzamiento antes de reintentar.\n' >&2
    exit 1
  }
  task_id=${task##*/}
  printf 'Tarea ECS %s\n' "$task_id"
  a ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
  code=$(a ecs describe-tasks --cluster "$cluster" --tasks "$task" \
    --query "tasks[0].containers[?name=='App'].exitCode | [0]" --output text)
  printf 'Salida App %s\n' "$code"
  a logs get-log-events --log-group-name /ecs/programa-cajas-dev --log-stream-name "app/App/$task_id" \
    --start-from-head --query 'events[].message' --output text
  [[ $code == 0 ]]
  a secretsmanager describe-secret --secret-id "$nombre" \
    --query '{ARN:ARN,Name:Name,DeletedDate:DeletedDate,KmsKeyId:KmsKeyId,Versions:VersionIdsToStages}' --output json |
    node -e '
      const d = JSON.parse(require("node:fs").readFileSync(0));
      const id = process.argv[1];
      const current = Object.keys(d.Versions || {}).filter(k=>d.Versions[k].includes("AWSCURRENT"));
      if (!/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/restore-admin-[A-Za-z0-9]{6}$/.test(d.ARN) ||
          d.Name !== "programa-cajas/dev/restore-admin" || d.DeletedDate || d.KmsKeyId ||
          current.length !== 1 || current[0] !== id) process.exit(1);
      console.log(JSON.stringify(d));
    ' "$ALTA_ID"
)
```

El preflight localiza los recursos y solo lee metadatos. El costo incremental esperado es el de las solicitudes que puedan facturarse. El lanzamiento inicia una sola tarea Linux de 0,5 vCPU y 1 GiB, normalmente breve, con cobro de Fargate desde la descarga, mínimo de un minuto, más IPv4 pública y posibles cargos de logs. El operador obtiene el ID de inmediato. En la tarea, la verificación de identidad y ausencia ocurre antes de la primera escritura. [Fargate](https://aws.amazon.com/fargate/pricing/) · [IPv4](https://aws.amazon.com/vpc/pricing/) · [Límite del override ECS](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_RunTask.html)

## 2. Programa incluido en el override

El bloque Bash extrae este programa y lo comprime con gzip para reducir el JSON del override. Node restaura exactamente el código que aparece a continuación antes de ejecutarlo. La tarea resuelve el host DNS exacto con el CA de RDS y comprobación explícita del nombre. Los argumentos del override contienen código, host, UUID y modo. Desactiva la depuración del SDK y del cliente PostgreSQL y la captura de argumentos sensibles en la instrumentación de la sesión. El programa emite estados fijos y suprime detalles de excepciones.

```javascript
// BEGIN ALTA ECS
const { Client } = require('pg');
const { readFileSync } = require('node:fs');
const { checkServerIdentity } = require('node:tls');
const { randomBytes, pbkdf2Sync, createHmac, createHash } = require('node:crypto');
const sm = require('@aws-sdk/client-secrets-manager');
const [host,id,mode] = process.argv.slice(1);
const name = 'programa-cajas/dev/restore-admin';
const role = 'programa_cajas_restore';
const prefix = 'arn:aws:secretsmanager:us-east-2:195920580707:secret:' + name + '-';
const marker = 'inicio-' + id;
const stage = 'RESTOREBOOTSTRAP';
const descr = 'Alta mantenimiento ' + id;
const env = process.env;
const api = new sm.SecretsManagerClient({region:'us-east-2',maxAttempts:2});
let step = 'destino';
const timer = setTimeout(() => {console.log('tiempo_agotado ' + step);process.exit(1);},100000);
function need(test) { if (!test) throw new Error(); }
function call(op, args) { return api.send(new sm[op+'Command'](args)); }
function client(user,password) {
  return new Client({host,port:5432,database:'postgres',user,password,
    ssl:{ca:readFileSync(env.PG_SSL_CA,'utf8'),rejectUnauthorized:true,
      checkServerIdentity:(_,cert)=>checkServerIdentity(host,cert)},
    enableChannelBinding:true,connectionTimeoutMillis:5000,statement_timeout:5000,lock_timeout:3000,
    application_name:'alta_mantenimiento'});
}
async function row(c,sql,args) { return (await c.query(sql,args)).rows[0]; }
async function session(c,user) {
  const r = await row(c,`SELECT current_database()='postgres' AND current_user=$1
    AND session_user=$1 AND inet_server_port()=5432
    AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS ok`,[user]);
  need(r?.ok === true);
}
async function catalog(c) {
  return row(c,`SELECT rolcanlogin AND rolcreatedb AND NOT rolinherit
    AND NOT rolsuper AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
    AND rolvaliduntil IS NULL AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid)
    AND EXISTS(SELECT 1 FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) x
      WHERE d.datname='postgres' AND x.grantee=r.oid AND x.privilege_type='CONNECT' AND NOT x.is_grantable)
    AND has_database_privilege(r.oid,'postgres','CONNECT') AS ok
    FROM pg_roles r WHERE rolname=$1`,[role]);
}
async function describe() {
  try { return await call('DescribeSecret',{SecretId:name}); }
  catch(e) { if(e.name !== 'ResourceNotFoundException') throw e; }
}
function state(d) {
  need(d?.ARN?.startsWith(prefix) && /^[A-Za-z0-9]{6}$/.test(d.ARN.slice(prefix.length)) &&
    d.Name===name && d.Description===descr && !d.DeletedDate && !d.KmsKeyId && !d.RotationEnabled);
  const v = d.VersionIdsToStages || {};
  const labels = k => (v[k] || []).slice().sort().join(',');
  if (Object.keys(v).length===1 && labels(marker)==='AWSCURRENT') return 'marcador';
  if (Object.keys(v).length===2 && labels(marker)==='AWSCURRENT' && labels(id)===stage) return 'candidata';
  if (Object.keys(v).length===2 && labels(marker)==='AWSPREVIOUS' && labels(id)==='AWSCURRENT,'+stage) return 'publicada';
  throw new Error();
}
function url(p) { return 'postgresql://'+role+':'+encodeURIComponent(p)+'@'+host+':5432/postgres'; }
async function read(d,label) {
  const x = await call('GetSecretValue',{SecretId:d.ARN,VersionId:id,VersionStage:label});
  const fields = JSON.parse(x.SecretString);
  const u = new URL(fields.connectionString);
  const p = decodeURIComponent(u.password);
  need(x.VersionId===id && x.VersionStages.includes(label) && Object.keys(fields).length===1 &&
    /^[A-Za-z0-9_-]{43}$/.test(p) && fields.connectionString===url(p));
  return p;
}
function scram(password) {
  const salt = randomBytes(16);
  const key = pbkdf2Sync(password,salt,4096,32,'sha256');
  const h = label => createHmac('sha256',key).update(label).digest();
  const stored = createHash('sha256').update(h('Client Key')).digest('base64');
  return 'SCRAM-SHA-256$4096:'+salt.toString('base64')+'$'+stored+':'+h('Server Key').toString('base64');
}
async function authenticate(password, wrong=false) {
  const c = client(role,password);
  try {
    await c.connect();
    need(!wrong);
    await session(c,role);
  } catch(e) { if (!wrong || e.code!=='28P01') throw e; }
  finally { await c.end().catch(()=>{}); }
}
async function main() {
  need(/^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host) &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) && ['alta','recuperar'].includes(mode) &&
    env.RDS_MASTER_HOST===host && env.RDS_MASTER_PORT==='5432' &&
    env.RDS_MASTER_USERNAME==='posadmin' && env.RDS_MASTER_PASSWORD && env.PG_SSL_CA);
  const admin = client(env.RDS_MASTER_USERNAME,env.RDS_MASTER_PASSWORD);
  try {
    await admin.connect();
    await session(admin,'posadmin');
    need((await row(admin,'SELECT pg_try_advisory_lock(104180,20261207) AS ok')).ok);
    step = 'catalogo_y_secreto';
    const existing = await catalog(admin);
    let d = await describe();
    if (mode==='alta') {
      need(!existing && !d);
      console.log('ausencias_confirmadas');
    } else {
      need(d);
    }
    let phase = d ? state(d) : 'ausente';
    need(!existing || (existing.ok && ['candidata','publicada'].includes(phase)));
    need(existing || phase!=='publicada');
    if (!existing) {
      step = 'autoridad_sql';
      need((await row(admin,`SELECT (rolsuper OR (rolcreaterole AND rolcreatedb)) AND
        has_database_privilege(current_user,'postgres','CONNECT WITH GRANT OPTION') AS ok
        FROM pg_roles WHERE rolname=current_user`)).ok);
    }
    if (phase==='ausente') {
      step = 'crear_marcador';
      await call('CreateSecret',{Name:name,Description:descr,ClientRequestToken:marker,
        SecretString:'{"state":"pending"}'});
      d = await describe();
      phase = state(d);
      need(phase==='marcador');
    }
    if (phase==='marcador') {
      step = 'custodiar_candidata';
      const p = randomBytes(32).toString('base64url');
      await call('PutSecretValue',{SecretId:d.ARN,ClientRequestToken:id,VersionStages:[stage],
        SecretString:JSON.stringify({connectionString:url(p)})});
      d = await describe();
      phase = state(d);
      need(phase==='candidata');
    }
    step = 'leer_candidata';
    const p = await read(d,phase==='publicada'?'AWSCURRENT':stage);
    console.log(phase==='publicada'?'publicacion_previa_confirmada':'credencial_en_custodia');
    if (!existing) {
      step = 'crear_rol_y_connect';
      await admin.query('BEGIN');
      try {
        await admin.query("SET LOCAL createrole_self_grant = ''");
        need(!(await catalog(admin)));
        await admin.query(`CREATE ROLE programa_cajas_restore LOGIN CREATEDB NOINHERIT
          NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${scram(p)}'`);
        await admin.query('GRANT CONNECT ON DATABASE postgres TO programa_cajas_restore');
        need((await catalog(admin))?.ok);
        await admin.query('COMMIT');
      } catch(e) { await admin.query('ROLLBACK').catch(()=>{}); throw e; }
    }
    console.log(existing?'rol_previo_conforme':'rol_confirmado');
    step = 'autenticacion_tls';
    await authenticate(randomBytes(32).toString('base64url'),true);
    await authenticate(p);
    console.log('autenticacion_tls_comprobada');
    if (phase!=='publicada') {
      step = 'publicar';
      need(state(await describe())==='candidata');
      await call('UpdateSecretVersionStage',{SecretId:d.ARN,VersionStage:'AWSCURRENT',
        MoveToVersionId:id,RemoveFromVersionId:marker});
    }
    step = 'cierre';
    d = await describe();
    need(state(d)==='publicada' && (await catalog(admin))?.ok);
    await authenticate(await read(d,'AWSCURRENT'));
    console.log('cierre_ok');
  } finally { await admin.end().catch(()=>{}); }
}
main().catch(()=>{console.log('detener_y_reconciliar '+step);process.exitCode=1;})
  .finally(()=>{clearTimeout(timer);api.destroy();});
// END ALTA ECS
```

| Paso en la tarea | Efecto, costo posible y resultado |
| --- | --- |
| Verificar destino y ausencias | Sesión maestra nueva con TLS en `postgres`, catálogo y `DescribeSecret`. Un lock de sesión impide dos altas simultáneas por este procedimiento. Cómputo breve de Fargate/RDS. Resultado `ausencias_confirmadas`. Una existencia, un error de permisos o un destino distinto detienen el alta. |
| Crear marcador y custodiar candidata | `CreateSecret` crea una versión inicial `AWSCURRENT` con `{"state":"pending"}`. El programa genera 32 bytes aleatorios con el CSPRNG de Node y guarda la URL mediante el SDK bajo `RESTOREBOOTSTRAP` con UUID de versión conocido. Se lee esa versión de vuelta antes del DDL. La versión inicial sin el campo requerido evita que ECS consuma una credencial aún sin probar. Costo por el secreto almacenado y por solicitudes. Resultado `credencial_en_custodia`. [Versiones de Secrets Manager](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_PutSecretValue.html) · [Precios de Secrets Manager](https://aws.amazon.com/secrets-manager/pricing/) |
| Crear rol y conceder acceso | Un solo `COMMIT` para el rol y el grant explícito de `CONNECT` en `postgres`. Se calcula el verificador SCRAM en memoria y se envía ese verificador a PostgreSQL. La contraseña en claro y la URL permanecen fuera de las sentencias, archivos, argumentos de proceso, historial y logs del contenedor. El verificador almacenado por PostgreSQL es material sensible. El operador debe cotejar las políticas de auditoría y el acceso a logs/actividad SQL antes del lanzamiento, dado que una configuración que registre DDL podría capturarlo. Resultado `rol_confirmado`. Cómputo y escritura de catálogo marginales. [SCRAM en PostgreSQL](https://www.postgresql.org/docs/16/auth-password.html) |
| Probar y publicar | Una conexión nueva con contraseña incorrecta debe recibir `28P01`. Otra, con la candidata, debe autenticar el rol en `postgres` con TLS verificado. Solo entonces se mueve `AWSCURRENT` del marcador a la versión probada, especificando el ID anterior para impedir reemplazar una publicación ajena. El marcador pasa a `AWSPREVIOUS`; contiene únicamente el estado inicial. La versión publicada contiene solo `connectionString`. La URL lleva contraseña codificada y carece de parámetros TLS, para que la restauración pueda aplicar el CA de la imagen mediante `PG_SSL=true`. Resultado `autenticacion_tls_comprobada`. Costo posible por solicitudes adicionales y conexiones breves. [Movimiento de etapas](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_UpdateSecretVersionStage.html) · [Cliente del proyecto](../database/postgres.js#L12) |
| Cerrar | La tarea comprueba atributos y membresías, grant directo, metadatos con la versión esperada en `AWSCURRENT` y una conexión nueva con el valor leído específicamente de esa etapa. El operador exige `cierre_ok`, código 0 y el último `DescribeSecret` satisfactorio. Los metadatos publicados muestran ARN, nombre, versiones y etapas. El secreto almacenado tiene un costo recurrente. |

## 3. Reconciliación ante un fallo o una respuesta perdida

Conserva el UUID original y los metadatos de ECS. Espera a que la primera tarea termine antes de reintentar. Si el lanzamiento perdió su respuesta, usa el siguiente bloque con el UUID y el clúster impresos. El filtro por `startedBy` encuentra tareas activas. Para una que ya terminó, el segundo listado recupera las tareas recientes detenidas cuyos metadatos aún estén disponibles. Si el lanzamiento sigue incierto, verifica el evento `RunTask` en CloudTrail por token e identidad antes de relanzar. Esa lectura adicional requiere `cloudtrail:LookupEvents` para el operador.

```bash
(
  set +x
  set -euo pipefail
  CLUSTER='PEGAR_CLUSTER_IMPRESO'
  ALTA_ID='PEGAR_UUID_IMPRESO'
  TOKEN_ECS='' # Si se perdió la respuesta de RunTask, pegar el token impreso.
  cd /home/jairo/proyectos/programa-cajas
  [[ $(pwd -P) == /home/jairo/proyectos/programa-cajas ]]
  [[ $(uname -sr) == *microsoft*WSL* || $(uname -sr) == *Microsoft* ]]
  [[ $ALTA_ID =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
  a() { AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true aws --profile jairo-admin --region us-east-2 --no-cli-pager "$@"; }
  source deploy/lib/aws-guard.sh
  reject_exported_credentials
  docker info >/dev/null
  [[ $(a sts get-caller-identity --query Arn --output text) == arn:aws:iam::195920580707:user/jairo-admin ]]
  a ecs list-tasks --cluster "$CLUSTER" --started-by "$ALTA_ID" --query taskArns --output text
  stopped=$(a ecs list-tasks --cluster "$CLUSTER" --desired-status STOPPED --query taskArns --output text)
  for task in $stopped; do
    [[ $task == arn:aws:ecs:us-east-2:195920580707:task/* ]] || continue
    a ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" \
      --query "tasks[?startedBy=='$ALTA_ID'].{Task:taskArn,Status:lastStatus,Stop:stopCode,Exit:containers[0].exitCode}" --output text
  done
  if [[ -n $TOKEN_ECS ]]; then
    [[ $TOKEN_ECS =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
    a cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=RunTask \
      --start-time "$(date -u -d '24 hours ago' +%FT%TZ)" --output json |
      node -e '
        const token=process.argv[1];
        const events=JSON.parse(require("node:fs").readFileSync(0)).Events;
        for(const item of events){
          const e=JSON.parse(item.CloudTrailEvent);
          if(e.requestParameters?.clientToken===token && e.userIdentity?.accountId==="195920580707")
            console.log(JSON.stringify({eventId:e.eventID,time:e.eventTime,identity:e.userIdentity.arn,
              errorCode:e.errorCode,tasks:e.responseElements?.tasks?.map(t=>t.taskArn)}));
        }
      ' "$TOKEN_ECS"
  fi
  a secretsmanager describe-secret --secret-id programa-cajas/dev/restore-admin \
    --query '{ARN:ARN,Description:Description,DeletedDate:DeletedDate,Versions:VersionIdsToStages}' --output json
)
```

El comando anterior muestra únicamente metadatos. Posible costo por solicitudes o consulta de registros. Para reanudar, usa el mismo bloque de la sección 1 con `MODO=recuperar` y `ALTA_ID` igual al UUID original. Repite las validaciones de identidad, instancia y sesión antes de decidir qué operación falta. Un nuevo lanzamiento tiene su propio token ECS y conserva el UUID de operación. Estos son los únicos estados admitidos:

| Metadatos y catálogo | Acción de recuperación |
| --- | --- |
| Secreto ausente y tarea terminada antes del marcador | Confirmar la ausencia y ejecutar de nuevo en modo `alta`, que vuelve a comprobar que ambos objetos falten. En modo recuperación, un secreto ausente detiene la tarea. |
| Marcador propio en `AWSCURRENT`, sin versión candidata ni rol | La contraseña todavía no se instaló en PostgreSQL. Una vez resuelta cualquier incertidumbre de propagación, `recuperar` puede generar la primera candidata durable. El UUID de versión impide reemplazar una candidata cuyo `PutSecretValue` ya se aceptó aunque el listado vaya retrasado. Ante conflicto, volver a leer metadatos y conservar la versión aceptada. |
| Candidata propia presente, rol ausente | El DDL quedó pendiente o revirtió. `recuperar` usa la misma candidata, crea el rol y concede `CONNECT`. |
| Candidata propia presente, rol conforme | El DDL ya terminó. `recuperar` prueba esa contraseña y publica solo si la autenticación resulta correcta. Una contraseña distinta o atributos incompatibles requieren reconciliación manual. |
| Candidata propia ya en `AWSCURRENT`, rol conforme | La publicación terminó. `recuperar` solo repite autenticación y cierre. |
| Rol sin candidata propia, secreto ajeno o marcado para borrar, etapas/versiones distintas, credencial inválida o atributos inesperados | Detener y revisar procedencia con el operador. No borres, rotes, sobrescribas ni cambies etapas manualmente. La descripción y los dos identificadores de versión distinguen la reserva de esta operación de un secreto preexistente. |

La contraseña persiste cifrada en la candidata antes del `COMMIT`. Se mantiene el mismo valor ante un fallo de red, proceso o publicación entre los sistemas. Ninguna ruta ejecuta `ALTER ROLE`, crea bases, toca `cafeteria`, usa S3, aprovisiona la sonda o lanza una restauración.

## Validación local

Pasaron `bash -n` y `node --check`. El serializador real se ejecutó con un host ficticio de la forma esperada y un UUID simulado. Se descomprimió el payload y se comprobó igualdad byte a byte con el programa fuente. El JSON final midió **4.452 bytes** para `alta` y **4.457 bytes** para `recuperar`, con márgenes respectivos de **3.740** y **3.735 bytes** frente a 8.192. El bloque Bash vuelve a medir el JSON real y exige un máximo de 7.400 bytes antes de llamar a ECS.

El programa extraído pasó 23 escenarios con PostgreSQL y Secrets Manager simulados. Incluyeron ejecución completa, existencias iniciales, IAM denegado, bloqueo concurrente, identidad del destino y TLS incorrectos, credencial inválida, reversión del grant y pérdida de respuesta después de guardar la candidata, confirmar el rol o publicar. Se verificó que la recuperación reutiliza la candidata, que la autenticación precede al movimiento de `AWSCURRENT`, que el verificador SCRAM corresponde a la contraseña simulada y que los mensajes no contienen los valores sensibles. La fase local no ejecutó llamadas a AWS, Docker ni PostgreSQL. La política efectiva, el arranque ECS y la autenticación en RDS quedan por acreditar en la ejecución autorizada.

## Decisión del operador

¿Autorizar, en una revisión separada de IAM, el acceso temporal y acotado del rol de tarea de migración al secreto de mantenimiento para habilitar este procedimiento?
