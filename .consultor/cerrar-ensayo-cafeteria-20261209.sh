#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
readonly root=/home/jairo/proyectos/programa-cajas journal=.consultor/.cerrar-ensayo-cafeteria-20261209
readonly project=195920580707 region=us-east-2
readonly restore=arn:aws:ecs:$region:$project:task-definition/ProgramaCajasEcsDevRestoreTaskEA92C2AA:5
readonly bucket=programa-cajas-dev-tenant-backups-$project
readonly group=/ecs/programa-cajas-dev
step=entorno
finish() {
  local rc=$?
  if (( rc )); then printf 'reparacion_pendiente %s\n' "$step"; fi
}
exec 7>&1
trap 'finish >&7' EXIT
[[ $# == 0 || ( $# == 1 && ( $1 == --reanudar || $1 == --reintentar-backup ) ) ]]
cd -- "$root"
[[ $(pwd -P) == "$root" && $(uname -sr) =~ [Mm]icrosoft ]]
source deploy/lib/aws-guard.sh
reject_exported_credentials
unset NODE_OPTIONS NODE_PATH
docker info >/dev/null 2>&1
export AWS_PAGER='' AWS_CLI_AUTO_PROMPT=off AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_MAX_ATTEMPTS=1
a() { command aws --profile jairo-admin --region "$region" --no-cli-pager --cli-connect-timeout 5 --cli-read-timeout 20 "$@"; }
step=identidad
[[ $(a sts get-caller-identity --query Arn --output text) == arn:aws:iam::$project:user/jairo-admin ]]
out() { a cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text; }
save() { printf '%s\n' "$2" > "$journal/.$1.tmp" && mv -T -- "$journal/.$1.tmp" "$journal/$1"; }
step=definiciones
cluster=$(out ProgramaCajasEcsDev ClusterName)
[[ $cluster =~ ^ProgramaCajasEcsDev-Cluster[A-Za-z0-9-]+$ ]]
cluster_arn=arn:aws:ecs:$region:$project:cluster/$cluster
prefix="${cluster_arn/:cluster\//:task\/}/"
backup=$(out ProgramaCajasEcsDev BackupTaskDefinitionArn)
[[ $backup =~ ^arn:aws:ecs:us-east-2:195920580707:task-definition/ProgramaCajasEcsDevBackupTask[A-Za-z0-9]+:[1-9][0-9]*$ ]]
[[ $(out ProgramaCajasEcsDev RestoreTaskDefinitionArn) == "$restore" ]]
check_definition() {
  a ecs describe-task-definition --task-definition "$1" --output json | node -e '
    const [definition,script,bucket]=process.argv.slice(1);
    const t=JSON.parse(require("node:fs").readFileSync(0)).taskDefinition;
    const [c]=t.containerDefinitions;
    if (t.taskDefinitionArn!==definition || t.status!=="ACTIVE" || !t.requiresCompatibilities.includes("FARGATE") ||
        t.containerDefinitions.length!==1 || c.name!=="App" || c.entryPoint?.length ||
        c.command?.join(" ")!=="node scripts/"+script+"-postgres.js" ||
        c.image!=="195920580707.dkr.ecr.us-east-2.amazonaws.com/programa-cajas:v3.5.8" ||
        !c.environment.some(x=>x.name==="BACKUP_S3_BUCKET" && x.value===bucket) ||
        c.logConfiguration?.logDriver!=="awslogs" ||
        c.logConfiguration.options["awslogs-group"]!=="/ecs/programa-cajas-dev" ||
        c.logConfiguration.options["awslogs-stream-prefix"]!=="app" ||
        c.logConfiguration.options["awslogs-region"]!=="us-east-2") process.exit(1);
  ' "$1" "$2" "$bucket"
}
check_definition "$backup" backup
check_definition "$restore" restore

step=red_y_rds
host=$(out ProgramaCajasDatabaseDev DatabaseEndpoint)
vpc=$(out ProgramaCajasNetworkDev VpcId)
sg=$(out ProgramaCajasNetworkDev ApplicationSecurityGroupId)
[[ $host =~ ^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$ ]]
[[ $vpc =~ ^vpc-[a-f0-9]+$ && $sg =~ ^sg-[a-f0-9]+$ ]]
a rds describe-db-instances --db-instance-identifier programa-cajas-dev-db --output json | node -e '
  const [host,vpc]=process.argv.slice(1);
  const {DBInstances:[d,...rest]}=JSON.parse(require("node:fs").readFileSync(0));
  if (rest.length || d.DBInstanceArn!=="arn:aws:rds:us-east-2:195920580707:db:programa-cajas-dev-db" ||
      d.DBInstanceStatus!=="available" || d.Engine!=="postgres" || d.Endpoint.Address!==host ||
      d.Endpoint.Port!==5432 || d.PubliclyAccessible!==false || d.DBSubnetGroup.VpcId!==vpc) process.exit(1);
' "$host" "$vpc"
subnets=$(a ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" \
  'Name=tag:aws-cdk:subnet-type,Values=Public' 'Name=state,Values=available' --output json | node -e '
    const s=JSON.parse(require("node:fs").readFileSync(0)).Subnets;
    if (!s.length || !s.every(v=>v.VpcId===process.argv[1] && v.State==="available" && /^subnet-[a-f0-9]+$/.test(v.SubnetId))) process.exit(1);
    console.log(s.map(v=>v.SubnetId).sort().join(","));
  ' "$vpc")

seed_and_backup=$(cat <<'JS'
const { obtenerPool, cerrarPoolsPostgres } = require('./database/postgres');
const { obtenerTenantPorSlug, obtenerPoolTenant, configurarResolverSecretoTenant } = require('./server/tenancy/tenant-registry');
const { configurarResolverSecretsManagerDesdeEntorno } = require('./server/tenancy/aws-secrets-manager');
const { ejecutarRespaldos } = require('./scripts/backup-postgres');
const [host] = process.argv.slice(1);
let step = 'resolver_cafeteria';
function need(ok) { if (!ok) throw new Error(); }

async function main() {
    step = 'entorno_backup';
    need(process.env.AWS_REGION === 'us-east-2' &&
        process.env.BACKUP_S3_BUCKET === 'programa-cajas-dev-tenant-backups-195920580707' &&
        process.env.PG_SSL === 'true' && process.env.PG_SSL_CA);
    need(configurarResolverSecretsManagerDesdeEntorno());
    step = 'registro_cafeteria';
    const tenant = await obtenerTenantPorSlug('cafeteria');
    need(tenant?.database_name === 'negocio_cafeteria' &&
        /^programa-cajas\/dev\/tenants\/cafeteria$|^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/tenants\/cafeteria-[A-Za-z0-9]{6}$/.test(tenant.database_secret_ref));
    step = 'exclusividad_cafeteria';
    const control = obtenerPool(process.env.CONTROL_DATABASE_URL);
    const { rows: [exclusividad] } = await control.query(`
        SELECT count(*)::int AS cantidad FROM public.control_tenants WHERE database_name=$1
    `, [tenant.database_name]);
    need(exclusividad?.cantidad === 1);
    step = 'leer_secreto_cafeteria';
    const originalPool = await obtenerPoolTenant(tenant);
    need(originalPool !== control);
    step = 'destino_conexion_cafeteria';
    const url = new URL(originalPool.options.connectionString);
    need(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === host &&
        (!url.port || url.port === '5432') && url.pathname === '/negocio_cafeteria' &&
        !url.hash && url.username && url.password);
    const user = decodeURIComponent(url.username);
    step = 'parametros_conexion_cafeteria';
    need([...url.searchParams].every(([key,value]) =>
        (key === 'sslmode' && ['require','verify-ca','verify-full'].includes(value)) ||
        (key === 'ssl' && value === 'true') ||
        (key === 'connect_timeout' && /^[1-9][0-9]?$/.test(value))));
    // La conexión queda sujeta al CA de la imagen y pg_dump usa verify-full.
    url.search = '';
    const verifiedUrl = url.href;
    configurarResolverSecretoTenant(async (ref, requested) => {
        need(ref === tenant.database_secret_ref && requested?.tenant_id === tenant.tenant_id &&
            requested.database_name === tenant.database_name);
        return verifiedUrl;
    });
    const pool = await obtenerPoolTenant(tenant);
    step = 'conexion_tls_cafeteria';
    const client = await pool.connect();
    let inserted;
    try {
        await client.query('BEGIN');
        await client.query("SET LOCAL statement_timeout = '15s'");
        await client.query("SET LOCAL lock_timeout = '5s'");
        step = 'sesion_cafeteria';
        const { rows: [check] } = await client.query(`
            SELECT current_database()=$1 AND current_user=$3 AND session_user=current_user
                AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid())
                AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user
                    AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
                AND to_regclass('public.control_tenants') IS NULL
                AND NOT EXISTS(SELECT 1 FROM public.usuarios WHERE tenant_id<>$2)
                AND EXISTS(SELECT 1 FROM public.usuarios WHERE tenant_id=$2) AS ok
        `, [tenant.database_name, tenant.tenant_id, user]);
        need(check?.ok === true);
        step = 'transaccion_caja';
        await client.query('LOCK TABLE public.cajas_fisicas IN SHARE ROW EXCLUSIVE MODE');
        const result = await client.query(`
            INSERT INTO public.cajas_fisicas (nombre,activa)
            SELECT $1,1 WHERE NOT EXISTS (SELECT 1 FROM public.cajas_fisicas)
        `, ['Caja de prueba']);
        inserted = result.rowCount === 1;
        const { rows: [observed] } = await client.query('SELECT EXISTS(SELECT 1 FROM public.cajas_fisicas) AS ok');
        need(observed?.ok === true);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
    console.log(JSON.stringify({evento:'caja_cafeteria_confirmada',insertada:inserted}));
    step = 'respaldo_cafeteria';
    await ejecutarRespaldos('cafeteria');
}
main().finally(cerrarPoolsPostgres).catch(() => {
    console.log(JSON.stringify({evento:'reparacion_fallida',paso:step}));
    process.exitCode=1;
});
JS
)
build() {
  node -e '
    const json=JSON.stringify({containerOverrides:[{name:"App",command:process.argv.slice(1)}]});
    if (Buffer.byteLength(json)>7400) process.exit(1);
    process.stdout.write(json);
  ' -- "$@"
}
check_payload=$(build node -e "$seed_and_backup" "$host")

step=registro_local
if [[ -n ${1:-} ]]; then
  [[ -d $journal && ! -L $journal ]]
else
  mkdir -m 700 -- "$journal"
fi
exec 9<"$journal"
flock -n 9
if [[ -z ${1:-} ]]; then
  save cluster "$cluster_arn"
  save backup "$backup"
else
  [[ $(<"$journal/cluster") == "$cluster_arn" && $(<"$journal/backup") == "$backup" ]]
fi
printf 'registro_reparacion %s/%s\n' "$root" "$journal"

run_and_read() {
  local phase=$1 revision=$2 payload=$3 token task result='' delay
  step="lanzamiento_$phase"
  if [[ -f $journal/token-$phase ]]; then
    token=$(<"$journal/token-$phase")
    printf 'token_%s %s\n' "$phase" "$token"
    [[ -f $journal/tarea-$phase ]] || return 1
    task=$(<"$journal/tarea-$phase")
  else
    token=$(node -p 'require("node:crypto").randomUUID()')
    save "token-$phase" "$token"
    printf 'token_%s %s\n' "$phase" "$token"
    task=$(a ecs run-task --cluster "$cluster_arn" --task-definition "$revision" --launch-type FARGATE \
      --count 1 --client-token "$token" --started-by "$token" \
      --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=ENABLED}" \
      --overrides "$payload" --output json | node -e '
        const d=JSON.parse(require("node:fs").readFileSync(0));
        if (d.failures.length || d.tasks.length!==1) process.exit(1);
        console.log(d.tasks[0].taskArn);
      ')
    [[ $task == "$prefix"* && ${task##*/} =~ ^[a-f0-9]{32}$ ]]
    save "tarea-$phase" "$task"
  fi
  [[ $task == "$prefix"* && ${task##*/} =~ ^[a-f0-9]{32}$ && $token =~ ^[a-f0-9-]{36}$ ]]
  printf 'tarea_%s %s\n' "$phase" "${task##*/}"
  step="espera_$phase"
  for ((i=0;i<36;i++)); do
    if result=$(a ecs describe-tasks --cluster "$cluster_arn" --tasks "$task" --output json | node -e '
        const [arn,rev,token]=process.argv.slice(1);
        const d=JSON.parse(require("node:fs").readFileSync(0));
        const [t]=d.tasks;
        if (d.failures.length || d.tasks.length!==1 || t.taskArn!==arn || t.taskDefinitionArn!==rev ||
            t.startedBy!==token || t.lastStatus!=="STOPPED") process.exit(1);
        const apps=t.containers.filter(c=>c.name==="App");
        if (apps.length!==1 || !Number.isInteger(apps[0].exitCode)) process.exit(1);
        console.log(apps[0].exitCode);
      ' "$task" "$revision" "$token" 2>/dev/null); then break; fi
    sleep 8
  done
  [[ $result =~ ^[0-9]+$ ]]
  printf 'salida_%s %s\n' "$phase" "$result"
  step="evidencia_$phase"
  for delay in 0 2 4 8; do
    sleep "$delay"
    if log_data=$(a logs get-log-events --log-group-name "$group" --log-stream-name "app/App/${task##*/}" \
      --start-from-head --no-paginate --output json | node -e '
        const {events}=JSON.parse(require("node:fs").readFileSync(0));
        const rows=events.flatMap(({message})=>{try{return [JSON.parse(message)];}catch{return [];}});
        if (!rows.some(x=>x?.evento==="ensayo_fallido" || x?.evento==="reparacion_fallida" ||
              (x?.evento==="lectura_segundo_tenant" && x.fase==="despues_de_eliminar") ||
              (Number.isInteger(x?.total) && Number.isInteger(x?.fallidos)))) process.exit(1);
        console.log(JSON.stringify(rows));
      '); then break; fi
  done
  [[ -n $log_data ]]
  printf '%s' "$log_data" | node -e 'for (const e of JSON.parse(require("node:fs").readFileSync(0))) console.log(JSON.stringify(e));'
  [[ $result == 0 ]]
}

if [[ ${1:-} == --reintentar-backup && ! -f $journal/reintento-backup ]]; then
  step=acreditar_fallo_previo
  [[ ! -e $journal/token-restore && ! -e $journal/dump ]]
  old_task=$(<"$journal/tarea-backup")
  old_token=$(<"$journal/token-backup")
  # UUID de startedBy para verificar el ensayo; no es una credencial.
  [[ $old_task == "${prefix}99169e00e47b4aac924887ab94b02d94" &&
     $old_token == c1ea5050-bca6-4c36-bc82-9c5528d82baf ]] # gitleaks:allow
  a ecs describe-tasks --cluster "$cluster_arn" --tasks "$old_task" --output json |
    node -e '
      const [arn,revision,token]=process.argv.slice(1);
      const r=JSON.parse(require("node:fs").readFileSync(0));
      const [t]=r.tasks;
      if (r.failures.length || r.tasks.length!==1 || t.taskArn!==arn || t.taskDefinitionArn!==revision ||
          t.startedBy!==token || t.lastStatus!=="STOPPED" ||
          t.containers.filter(c=>c.name==="App" && c.exitCode===1).length!==1) process.exit(1);
    ' "$old_task" "$backup" "$old_token"
  a logs get-log-events --log-group-name "$group" --log-stream-name "app/App/${old_task##*/}" \
    --start-from-head --no-paginate --output json | node -e '
      const rows=JSON.parse(require("node:fs").readFileSync(0)).events.flatMap(({message})=>{
        try{return [JSON.parse(message)];}catch{return [];}
      });
      if (!rows.some(x=>x?.evento==="reparacion_fallida" && x.paso==="resolver_cafeteria") ||
          rows.some(x=>x?.evento==="caja_cafeteria_confirmada" || (x?.tenant==="cafeteria" && x.estado==="ok"))) process.exit(1);
    '
  save reintento-backup "$old_task"
fi
backup_phase=backup
if [[ -f $journal/reintento-backup ]]; then backup_phase=backup-reintento; fi
run_and_read "$backup_phase" "$backup" "$check_payload"
step=version_nueva
pair=$(printf '%s' "$log_data" | node -e '
  const rows=JSON.parse(require("node:fs").readFileSync(0));
  const events=rows.filter(x=>x?.tenant==="cafeteria" && x.estado==="ok");
  if (events.length!==1 || !rows.some(x=>x?.evento==="caja_cafeteria_confirmada")) process.exit(1);
  const [e]=events;
  if (!/^cafeteria\/caja-backup-cafeteria-\d{8}T\d{9}Z-[a-f0-9-]{36}\.dump$/.test(e.key) ||
      !/^[a-zA-Z0-9_./+=~-]{1,1024}$/.test(e.versionId) || e.versionId==="null" ||
      e.versionId==="VjsRZcDhoAfxU9W.OevaqIKV_Vs9lV86") process.exit(1);
  console.log(e.key);
  console.log(e.versionId);
')
key=${pair%%$'\n'*}
version=${pair#*$'\n'}
if [[ -f $journal/dump ]]; then [[ $(<"$journal/dump") == "$pair" ]]; else save dump "$pair"; fi
payload=$(build node scripts/restore-postgres.js "$key" "$version" --apply)
run_and_read restore "$restore" "$payload"
step=cierre
printf '%s' "$log_data" | node -e '
  const [key,version]=process.argv.slice(1);
  const e=JSON.parse(require("node:fs").readFileSync(0));
  const has=(event,match)=>e.some(x=>x?.evento===event && match(x));
  const checked=e.find(x=>x?.evento==="esquema_v9_verificado" && x.estado==="ok");
  if (!has("dump_verificado",x=>x.key===key && x.versionId===version) ||
      !has("pg_restore_fin",x=>x.estado==="ok") ||
      !has("lecturas_solapadas",x=>x.cantidad>=1) ||
      !has("restauracion_verificada",()=>true) || !checked ||
      !has("temporal_eliminada",x=>x.destino===checked.destino && x.oid===checked.oid) ||
      !has("lectura_segundo_tenant",x=>x.fase==="despues_de_eliminar" && x.estado==="ok") ||
      has("ensayo_fallido",()=>true)) process.exit(1);
' "$key" "$version"
printf 'ensayo_cafeteria_ok\n'
