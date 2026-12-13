#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

readonly root=/home/jairo/proyectos/programa-cajas
readonly project=195920580707 region=us-east-2
readonly name=programa-cajas/dev/tenants/verificacion-rds
readonly db_role=tenant_verificacion_rds_app db_name=negocio_verificacion_rds
readonly target=arn:aws:ecs:$region:$project:task-definition/ProgramaCajasEcsDevTenantMigrationTaskC53214C3:5
readonly journal=.consultor/.alta-verificacion-rds
readonly program=.consultor/alta-verificacion-rds.js
step=entorno
done_ok=0
resume=${1:-}

finish() {
  local rc=$?
  if (( ! done_ok )); then
    printf 'alta_sonda_pendiente %s\n' "$step"
    if [[ -d $journal ]]; then printf 'registro_sonda %s/%s\n' "$root" "$journal"; fi
  fi
  exit "$rc"
}
exec 7>&1
trap 'finish >&7' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

[[ $# == 0 || ( $# == 1 && $resume == --reanudar ) ]]
cd -- "$root"
[[ $(pwd -P) == "$root" && $(uname -sr) =~ [Mm]icrosoft ]]
command -v aws >/dev/null
command -v node >/dev/null
command -v flock >/dev/null
unset NODE_OPTIONS NODE_PATH
export AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_PAGER='' AWS_CLI_AUTO_PROMPT=off
export AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=1
source deploy/lib/aws-guard.sh
reject_exported_credentials
docker info >/dev/null 2>&1

a() {
  command aws --profile jairo-admin --region "$region" --no-cli-pager \
    --cli-connect-timeout 5 --cli-read-timeout 20 "$@"
}
out() {
  a cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}
save() {
  printf '%s\n' "$2" > "$journal/.$1.tmp" && mv -T -- "$journal/.$1.tmp" "$journal/$1"
}
uuid() { node -p 'require("node:crypto").randomUUID()'; }

step=identidad
[[ $(a sts get-caller-identity --query Arn --output text) == arn:aws:iam::$project:user/jairo-admin ]]
step=registro_preexistente
if [[ $resume == --reanudar ]]; then
  [[ -d $journal && ! -L $journal ]]
  exec 9<"$journal"
  flock -n 9
else
  [[ ! -e $journal && ! -L $journal ]]
fi
step=revision_y_red
[[ $(out ProgramaCajasEcsDev MigrationTaskDefinitionArn) == "$target" ]]
cluster=$(out ProgramaCajasEcsDev ClusterName)
[[ $cluster =~ ^ProgramaCajasEcsDev-Cluster[A-Za-z0-9-]+$ ]]
cluster_arn=arn:aws:ecs:$region:$project:cluster/$cluster
vpc=$(out ProgramaCajasNetworkDev VpcId)
sg=$(out ProgramaCajasNetworkDev ApplicationSecurityGroupId)
[[ $vpc =~ ^vpc-[a-f0-9]+$ && $sg =~ ^sg-[a-f0-9]+$ ]]
a ec2 describe-security-groups --group-ids "$sg" --output json |
  node -e '
    const [sg,vpc]=process.argv.slice(1);
    const groups=JSON.parse(require("node:fs").readFileSync(0)).SecurityGroups;
    if (groups.length!==1 || groups[0].GroupId!==sg || groups[0].VpcId!==vpc) process.exit(1);
  ' "$sg" "$vpc"
subnets=$(a ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" \
  'Name=tag:aws-cdk:subnet-type,Values=Public' 'Name=state,Values=available' --output json |
  node -e '
    const vpc=process.argv[1];
    const s=JSON.parse(require("node:fs").readFileSync(0)).Subnets;
    if (!s.length || !s.every(x=>x.VpcId===vpc && x.State==="available" && /^subnet-[a-f0-9]+$/.test(x.SubnetId))) process.exit(1);
    process.stdout.write(s.map(x=>x.SubnetId).sort().join(","));
  ' "$vpc")

step=rds
host=$(out ProgramaCajasDatabaseDev DatabaseEndpoint)
master=$(out ProgramaCajasDatabaseDev MasterSecretArn)
[[ $(out ProgramaCajasDatabaseDev DatabasePort) == 5432 ]]
[[ $host =~ ^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$ &&
   $master =~ ^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/rds-master-[A-Za-z0-9]{6}$ ]]
a rds describe-db-instances --db-instance-identifier programa-cajas-dev-db --output json |
  node -e '
    const [host,vpc]=process.argv.slice(1);
    const ds=JSON.parse(require("node:fs").readFileSync(0)).DBInstances;
    const d=ds[0];
    if (ds.length!==1 || d.DBInstanceArn!=="arn:aws:rds:us-east-2:195920580707:db:programa-cajas-dev-db" ||
        d.DBInstanceStatus!=="available" || d.Engine!=="postgres" || !/^16\./.test(d.EngineVersion) ||
        d.Endpoint.Address!==host || d.Endpoint.Port!==5432 || d.MasterUsername!=="posadmin" ||
        d.PubliclyAccessible!==false || d.DBSubnetGroup.VpcId!==vpc) process.exit(1);
  ' "$host" "$vpc"

step=definicion_ecs
a ecs describe-task-definition --task-definition "$target" --output json |
  node -e '
    const [target,master]=process.argv.slice(1);
    const t=JSON.parse(require("node:fs").readFileSync(0)).taskDefinition;
    const [c]=t.containerDefinitions;
    const s=Object.fromEntries(c.secrets.map(x=>[x.name,x.valueFrom]));
    const prefix="arn:aws:iam::195920580707:role/";
    if (t.taskDefinitionArn!==target || t.status!=="ACTIVE" || !t.requiresCompatibilities.includes("FARGATE") ||
        t.taskRoleArn!==prefix+"ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT" ||
        t.executionRoleArn!==prefix+"ProgramaCajasEcsDev-TenantMigrationTaskExecutionRol-njZL8vzOa1dC" ||
        t.containerDefinitions.length!==1 || c.name!=="App" || c.entryPoint?.length ||
        c.image!=="195920580707.dkr.ecr.us-east-2.amazonaws.com/programa-cajas:v3.5.8" ||
        !/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/app-[A-Za-z0-9]{6}:CONTROL_DATABASE_URL::$/.test(s.CONTROL_DATABASE_URL) ||
        !["host","username","password"].every(k=>s["RDS_MASTER_"+k.toUpperCase()]===master+":"+k+"::") ||
        c.logConfiguration?.logDriver!=="awslogs" ||
        c.logConfiguration.options["awslogs-group"]!=="/ecs/programa-cajas-dev" ||
        c.logConfiguration.options["awslogs-stream-prefix"]!=="app" ||
        c.logConfiguration.options["awslogs-region"]!=="us-east-2") process.exit(1);
  ' "$target" "$master"

secret_absent() {
  local message
  if message=$(a secretsmanager describe-secret --secret-id "$name" --query ARN --output text 2>&1); then
    return 1
  fi
  [[ $message == *'(ResourceNotFoundException) when calling the DescribeSecret operation'* ]] || return 1
  [[ $(a secretsmanager list-secrets --include-planned-deletion --filters "Key=name,Values=$name" \
    --query "length(SecretList[?Name=='$name'])" --output text) == 0 ]]
}

override() {
  node - "$program" "$1" "$host" "$id" "$2" <<'JS'
const {readFileSync}=require('node:fs');
const {gzipSync}=require('node:zlib');
const [file,mode,host,id,arn]=process.argv.slice(2);
const payload=gzipSync(readFileSync(file)).toString('base64');
const loader="try { eval(require('node:zlib').gunzipSync(Buffer.from(process.argv.pop(),'base64')).toString('utf8')); } catch { console.log('detener_sonda arranque'); process.exitCode=1; }";
const command=['node','-e',loader,mode,host,id,arn,payload];
const json=JSON.stringify({containerOverrides:[{name:'App',command}]});
if (Buffer.byteLength(json)>7400) process.exit(1);
process.stdout.write(json);
JS
}

read_events() {
  a logs get-log-events --log-group-name /ecs/programa-cajas-dev \
    --log-stream-name "app/App/$1" --start-from-head --no-paginate --output json |
    node -e '
      const allowed=/^(preflight_sonda_ok|sonda_tls_caja_usuario_ok|alta_sonda_ok|detener_sonda (?:tiempo_agotado_)?(?:arranque|destino|sesion_maestra|bloqueo_sonda|registro_control|catalogo|leer_credencial_sonda|crear_base|cerrar_public|crear_rol|migrar_y_sembrar|autenticar_sonda|revalidar_credencial_sonda|publicar_registro))$/;
      for (const {message} of JSON.parse(require("node:fs").readFileSync(0)).events) {
        if (allowed.test(message)) console.log(message);
      }
    '
}

launch_phase() {
  local phase=$1 payload=$2 token task
  token=$(uuid)
  save "token-$phase" "$token"
  printf 'sonda_token_ecs %s %s\n' "$phase" "$token"
  step="lanzar_$phase"
  task=$(a ecs run-task --cluster "$cluster_arn" --task-definition "$target" \
    --client-token "$token" --started-by "$token" --launch-type FARGATE --platform-version 1.4.0 --count 1 \
    --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=ENABLED}" \
    --overrides "$payload" --output json |
    node -e '
      const [cluster,target,token]=process.argv.slice(1);
      const r=JSON.parse(require("node:fs").readFileSync(0));
      const [t]=r.tasks;
      if (r.failures.length || r.tasks.length!==1 || t.clusterArn!==cluster ||
          t.taskDefinitionArn!==target || t.startedBy!==token ||
          !/^arn:aws:ecs:us-east-2:195920580707:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/.test(t.taskArn)) process.exit(1);
      console.log(t.taskArn);
    ' "$cluster_arn" "$target" "$token")
  save "tarea-$phase" "$task"
}

wait_phase() {
  local phase=$1 expected=$2 task token code='' events delay i
  step="identificar_$phase"
  [[ -f $journal/tarea-$phase && -f $journal/token-$phase ]]
  task=$(<"$journal/tarea-$phase")
  token=$(<"$journal/token-$phase")
  [[ $task == "${cluster_arn/:cluster\//:task\/}/"* && ${task##*/} =~ ^[a-f0-9]{32}$ &&
     $token =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
  printf 'sonda_token_ecs %s %s\n' "$phase" "$token"
  printf 'sonda_tarea_ecs %s %s\n' "$phase" "${task##*/}"
  step="esperar_$phase"
  for ((i=0;i<36;i++)); do
    if code=$(a ecs describe-tasks --cluster "$cluster_arn" --tasks "$task" --output json |
      node -e '
        const [cluster,target,token,task]=process.argv.slice(1);
        const r=JSON.parse(require("node:fs").readFileSync(0));
        const [t]=r.tasks;
        if (r.failures.length || r.tasks.length!==1 || t.clusterArn!==cluster || t.taskArn!==task ||
            t.taskDefinitionArn!==target || t.startedBy!==token || t.lastStatus!=="STOPPED") process.exit(1);
        const app=t.containers.filter(c=>c.name==="App");
        if (app.length!==1 || !Number.isInteger(app[0].exitCode)) process.exit(1);
        console.log(app[0].exitCode);
      ' "$cluster_arn" "$target" "$token" "$task" 2>/dev/null); then
      break
    fi
    sleep 5
  done
  [[ $code =~ ^[0-9]+$ ]]
  printf 'sonda_salida_app %s %s\n' "$phase" "$code"
  step="resultado_$phase"
  events=''
  for delay in 0 2 4 8; do
    sleep "$delay"
    if events=$(read_events "${task##*/}") &&
       [[ $'\n'$events$'\n' == *$'\n'"$expected"$'\n'* || $events == *'detener_sonda '* ]]; then
      break
    fi
  done
  [[ -z $events ]] || printf '%s\n' "$events"
  [[ $code == 0 && $'\n'$events$'\n' == *$'\n'"$expected"$'\n'* ]]
  save "resultado-$phase" ok
}

step=preparar_ambas_fases
node --check "$program"
if [[ $resume == --reanudar ]]; then
  step=validar_registro_local
  id=$(<"$journal/uuid")
  [[ $id =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ && $(<"$journal/cluster") == "$cluster_arn" ]]
  [[ -f $journal/tarea-preflight ]]
  if [[ -f $journal/token-alta && ! -f $journal/tarea-alta ]]; then
    printf 'sonda_token_ecs alta %s\n' "$(<"$journal/token-alta")"
    step=reconciliar_lanzamiento_alta
    exit 1
  fi
else
  id=$(uuid)
  step=secreto_inicial
  secret_absent
fi
dummy_arn="arn:aws:secretsmanager:$region:$project:secret:$name-000000"
preflight_override=$(override preflight '')
override alta "$dummy_arn" >/dev/null
if [[ $resume != --reanudar ]]; then
  mkdir -m 700 -- "$journal"
  exec 9<"$journal"
  flock -n 9
  save uuid "$id"
  save cluster "$cluster_arn"
fi
printf 'sonda_operacion %s\nregistro_sonda %s/%s\n' "$id" "$root" "$journal"

if [[ $resume != --reanudar ]]; then
  launch_phase preflight "$preflight_override"
fi
if [[ ! -f $journal/tarea-alta ]]; then
  wait_phase preflight preflight_sonda_ok
fi

if [[ -f $journal/secreto-arn ]]; then
  arn=$(<"$journal/secreto-arn")
elif [[ -f $journal/crear-secreto ]]; then
  step=reconciliar_creacion_secreto
  arn=$(a secretsmanager describe-secret --secret-id "$name" --query ARN --output text)
else
  step=antes_de_crear_secreto
  secret_absent
  save crear-secreto "$name"
  step=crear_secreto_sonda
  # El generador entrega la contraseña por una tubería anónima al lector de parámetros.
  # CreateSecret devuelve únicamente metadatos. El token inicial fija el VersionId.
  arn=$(node -e '
      const [host,role,db]=process.argv.slice(1);
      const password=require("node:crypto").randomBytes(32).toString("base64url");
      process.stdout.write(JSON.stringify({connectionString:"postgresql://"+role+":"+password+"@"+host+":5432/"+db}));
    ' "$host" "$db_role" "$db_name" |
    a secretsmanager create-secret --name "$name" --description "Alta verificacion-rds $id" \
      --client-request-token "$id" --secret-string file:///dev/stdin --output json |
    node -e '
      const [id,name]=process.argv.slice(1);
      const d=JSON.parse(require("node:fs").readFileSync(0));
      if (!/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/tenants\/verificacion-rds-[A-Za-z0-9]{6}$/.test(d.ARN) ||
          d.Name!==name || d.VersionId!==id) process.exit(1);
      console.log(d.ARN);
    ' "$id" "$name")
fi

secret_matches() {
  a secretsmanager describe-secret --secret-id "$arn" --output json |
    node -e '
      const [arn,name,id]=process.argv.slice(1);
      const d=JSON.parse(require("node:fs").readFileSync(0));
      const v=d.VersionIdsToStages;
      if (d.ARN!==arn || d.Name!==name || d.Description!=="Alta verificacion-rds "+id ||
          d.DeletedDate || d.KmsKeyId || d.RotationEnabled || !v || Object.keys(v).length!==1 ||
          !Array.isArray(v[id]) || v[id].length!==1 || v[id][0]!=="AWSCURRENT") process.exit(1);
    ' "$arn" "$name" "$id"
}

step=verificar_secreto_sonda
[[ $arn =~ ^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/tenants/verificacion-rds-[A-Za-z0-9]{6}$ ]]
confirmed=0
for delay in 0 2 4 8; do
  sleep "$delay"
  if secret_matches; then confirmed=1; break; fi
done
(( confirmed ))
save secreto-arn "$arn"
printf 'sonda_secreto_arn %s\n' "$arn"
step=preparar_alta
alta_override=$(override alta "$arn")
if [[ ! -f $journal/tarea-alta ]]; then
  launch_phase alta "$alta_override"
fi
wait_phase alta alta_sonda_ok
step=confirmar_metadatos
secret_matches
done_ok=1
printf 'alta_verificacion_rds_completa\n'
