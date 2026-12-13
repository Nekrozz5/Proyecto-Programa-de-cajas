#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

readonly root=/home/jairo/proyectos/programa-cajas
readonly account=195920580707 region=us-east-2
readonly cluster=arn:aws:ecs:$region:$account:cluster/ProgramaCajasEcsDev-ClusterEB0386A7-LWKFqMfVZRP2
readonly task_prefix="${cluster/:cluster\//:task\/}/"
readonly original=0dc3ebb3ec9a41109b8e4f0234be7140
readonly definition=arn:aws:ecs:$region:$account:task-definition/ProgramaCajasEcsDevRestoreTaskEA92C2AA:5
readonly image=$account.dkr.ecr.$region.amazonaws.com/programa-cajas:v3.5.8
readonly expected_sha=9cb9bf236c0db3173f3316261f0afd6507a27ff72bd6fa334d74bdfd2a2f9b5b
readonly group=/ecs/programa-cajas-dev
readonly journal=.consultor/.diagnostico-restore-$original
step=entorno

finish() {
  local rc=$?
  if (( rc )) && [[ $step != ensayo_finalizado ]]; then
    printf 'diagnostico_restauracion_pendiente %s\n' "$step"
    if [[ -d $journal ]]; then
      printf 'registro_diagnostico %s/%s\n' "$root" "$journal"
      printf 'consulta_diagnostico bash %s/.consultor/diagnosticar-restauracion.sh --consultar\n' "$root"
    fi
  fi
}
exec 7>&1
trap 'finish >&7' EXIT

cd -- "$root"
[[ $(pwd -P) == "$root" && $(uname -sr) =~ [Mm]icrosoft ]]
unset NODE_OPTIONS NODE_PATH
[[ $(sha256sum scripts/restore-postgres.js | cut -d ' ' -f1) == "$expected_sha" || ${1:-} == --consultar ]]

# Este cargador corre en /app, con los módulos del ejecutor original.
loader=$(cat <<'JS'
const file = '/app/scripts/restore-postgres.js';
try {
    const { readFileSync } = require('node:fs');
    const { createHash } = require('node:crypto');
    const { dirname } = require('node:path');
    const Module = require('node:module');
    const [expected, key, version] = process.argv.slice(1);
    const bytes = readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error();
    const source = bytes.toString('utf8');
    const anchor = '    if (!muestra.base_correcta || !muestra.sin_registro_central || !muestra.migraciones ||';
    const start = source.indexOf('async function validarRestaurada(');
    const end = source.indexOf('async function validarEsquemaV9(', start);
    const at = source.indexOf(anchor);
    if (!(start >= 0 && at > start && end > at && source.lastIndexOf(anchor) === at)) throw new Error();
    const log = `    console.log(JSON.stringify({
        evento: 'validacion_basica_restaurada',
        base_correcta: muestra.base_correcta,
        sin_registro_central: muestra.sin_registro_central,
        migraciones: muestra.migraciones,
        tiene_cajas: muestra.tiene_cajas,
        usuarios_ajenos: muestra.usuarios_ajenos,
        usuarios_muestreados: muestra.usuarios_muestreados
    }));
`;
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(dirname(file));
    process.argv = [process.execPath, file, key, version, '--apply'];
    m._compile(source.slice(0, at) + log + source.slice(at), file);
} catch {
    console.log(JSON.stringify({evento:'diagnostico_codigo_incompatible'}));
    process.exitCode = 1;
}
JS
)

build_override() {
  node -e '
    const [loader,sha,key,version]=process.argv.slice(1);
    if (!/^cafeteria\/caja-backup-cafeteria-\d{8}T\d{9}Z-[a-f0-9-]{36}\.dump$/.test(key) ||
        !/^[a-zA-Z0-9_./+=~-]{1,1024}$/.test(version) || version==="null") process.exit(1);
    const json=JSON.stringify({containerOverrides:[{name:"App",command:["node","-e",loader,sha,key,version]}]});
    if (Buffer.byteLength(json)>7400) process.exit(1);
    process.stdout.write(json);
  ' "$loader" "$expected_sha" "$1" "$2"
}

measure() {
  local bytes
  bytes=$(printf '%s' "$1" | wc -c)
  printf 'override_bytes %s\nmargen_ecs_bytes %s\n' "$bytes" "$((8192-bytes))"
}

if [[ ${1:-} == --local ]]; then
  [[ $# == 1 ]]
  fixture_key=cafeteria/caja-backup-cafeteria-20261207T211838064Z-7fb5a43b-728b-402e-abeb-54cb6d5a105c.dump
  version_max=$(node -p '"A".repeat(1024)')
  step=validacion_local
  payload=$(build_override "$fixture_key" "$version_max")
  measure "$payload"
  printf 'codigo_local_verificado %s\n' "$expected_sha"
  exit 0
fi

step=identidad
[[ $# == 0 || ( $# -le 2 && ${1:-} == --consultar ) ]]
if [[ ${1:-} == --consultar && ! -e $journal && ! -L $journal ]]; then
  step=sin_lanzamiento_registrado
  printf 'Inicia el diagnóstico una sola vez con este comando, sin argumentos.\n'
  printf 'bash %s/.consultor/diagnosticar-restauracion.sh\n' "$root"
  exit 1
fi
source deploy/lib/aws-guard.sh
reject_exported_credentials
command -v aws >/dev/null
docker info >/dev/null 2>&1
export AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_PAGER='' AWS_CLI_AUTO_PROMPT=off
export AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=1
a() {
  command aws --profile jairo-admin --region "$region" --no-cli-pager \
    --cli-connect-timeout 5 --cli-read-timeout 20 "$@"
}
[[ $(a sts get-caller-identity --query Arn --output text) == arn:aws:iam::$account:user/jairo-admin ]]

save() {
  printf '%s\n' "$2" > "$journal/.$1.tmp" && mv -T -- "$journal/.$1.tmp" "$journal/$1"
}
logs() {
  a logs get-log-events --log-group-name "$group" --log-stream-name "app/App/$1" \
    --start-from-head --no-paginate --output json
}
read_task() {
  a ecs describe-tasks --cluster "$cluster" --tasks "$task_prefix$1" --output json
}

inspect_task() {
  local task_id=$1
  read_task "$task_id" |
    node -e '
      const [task,definition,token,digest]=process.argv.slice(1);
      const r=JSON.parse(require("node:fs").readFileSync(0));
      const [t]=r.tasks, app=t?.containers.filter(c=>c.name==="App");
      if (r.failures.length || r.tasks.length!==1 || t.taskArn!==task || t.taskDefinitionArn!==definition ||
          t.startedBy!==token || app.length!==1) process.exit(1);
      if (app[0].imageDigest && app[0].imageDigest!==digest) process.exit(1);
      if (!/^[A-Z]+$/.test(t.lastStatus)) process.exit(1);
      console.log(t.lastStatus);
      if (t.lastStatus==="STOPPED" && Number.isInteger(app[0].exitCode)) console.log(app[0].exitCode);
    ' "$task_prefix$task_id" "$definition" "$token" "$digest"
}

show_result() {
  local task_id=$1 wait=$2 answer='' status code attempt
  printf 'tarea_diagnostico %s\n' "$task_id"
  step=consultar_estado
  for ((attempt=0;attempt<wait;attempt++)); do
    if answer=$(inspect_task "$task_id"); then
      status=${answer%%$'\n'*}
      if [[ $status == STOPPED || $wait == 1 ]]; then break; fi
    fi
    if (( attempt+1 < wait )); then sleep 8; fi
  done
  [[ -n $answer ]]
  status=${answer%%$'\n'*}
  printf 'estado_diagnostico %s\n' "$status"
  if [[ $status != STOPPED ]]; then return 0; fi
  code=${answer#*$'\n'}
  step=salida_app
  [[ $code =~ ^[0-9]+$ ]]
  printf 'salida_app %s\n' "$code"
  step=consultar_logs
  AWS_MAX_ATTEMPTS=3 logs "$task_id" |
    node -e '
      const eventos=JSON.parse(require("node:fs").readFileSync(0)).events;
      const allowed=new Set(["dump_verificado","pg_restore_fin","lecturas_solapadas","validacion_basica_restaurada",
        "restauracion_verificada","esquema_v9_verificado","temporal_eliminada","lectura_segundo_tenant",
        "ensayo_fallido","diagnostico_codigo_incompatible"]);
      let terminal=false;
      for (const {message} of eventos) {
        let d;
        try {d=JSON.parse(message);} catch {continue;}
        if (!allowed.has(d?.evento)) continue;
        if (["ensayo_fallido","diagnostico_codigo_incompatible"].includes(d.evento) ||
            (d.evento==="lectura_segundo_tenant" && d.fase==="despues_de_eliminar")) terminal=true;
        console.log(JSON.stringify(d));
      }
      if (!terminal) process.exitCode=1;
    '
  step=ensayo_finalizado
  return "$code"
}

find_task_by_token() {
  local active stopped matches batch_start
  local -a stopped_tasks batch
  active=$(a ecs list-tasks --cluster "$cluster" --started-by "$token" --output json |
    node -e '
      const list=JSON.parse(require("node:fs").readFileSync(0)).taskArns;
      if (!Array.isArray(list) || list.length>1) process.exit(1);
      if (list.length) console.log(list[0]);
    ') || return 1
  if [[ -n $active ]]; then
    printf '%s\n' "${active##*/}"
    return
  fi
  stopped=$(a ecs list-tasks --cluster "$cluster" --desired-status STOPPED --output json |
    node -e '
      const list=JSON.parse(require("node:fs").readFileSync(0)).taskArns;
      if (!Array.isArray(list)) process.exit(1);
      for(const arn of list) {
        if (!/^arn:aws:ecs:us-east-2:195920580707:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/.test(arn)) process.exit(1);
        console.log(arn);
      }
    ') || return 1
  [[ -n $stopped ]] || return 1
  mapfile -t stopped_tasks <<<"$stopped"
  for ((batch_start=0;batch_start<${#stopped_tasks[@]};batch_start+=100)); do
    batch=("${stopped_tasks[@]:batch_start:100}")
    matches=$(a ecs describe-tasks --cluster "$cluster" --tasks "${batch[@]}" --output json |
      node -e '
        const [token,revision]=process.argv.slice(1);
        const d=JSON.parse(require("node:fs").readFileSync(0));
        for(const task of d.tasks) {
          if (task.startedBy===token && task.taskDefinitionArn===revision) console.log(task.taskArn.split("/").at(-1));
        }
      ' "$token" "$definition") || return 1
    if [[ -n $matches ]]; then printf '%s\n' "$matches"; fi
  done
}

if [[ ${1:-} == --consultar ]]; then
  step=registro_diagnostico
  [[ -d $journal && ! -L $journal ]]
  token=$(<"$journal/token")
  digest=$(<"$journal/digest")
  [[ $token =~ ^[a-f0-9-]{36}$ && $digest =~ ^sha256:[a-f0-9]{64}$ ]]
  if [[ $# == 2 ]]; then
    task_id=$2
  elif [[ -f $journal/tarea ]]; then
    task_id=$(<"$journal/tarea")
  else
    step=buscar_tarea_por_token
    printf 'token_ecs %s\n' "$token"
    task_id=$(find_task_by_token)
  fi
  [[ $task_id =~ ^[a-f0-9]{32}$ ]]
  show_result "$task_id" 1
  exit
fi

step=registro_preexistente
[[ ! -e $journal && ! -L $journal ]]
step=revision_restore
[[ $(a cloudformation describe-stacks --stack-name ProgramaCajasEcsDev \
  --query "Stacks[0].Outputs[?OutputKey=='RestoreTaskDefinitionArn'].OutputValue | [0]" --output text) == "$definition" ]]
a ecs describe-task-definition --task-definition "$definition" --output json |
  node -e '
    const [definition,image]=process.argv.slice(1);
    const t=JSON.parse(require("node:fs").readFileSync(0)).taskDefinition;
    const [c]=t.containerDefinitions;
    const s=Object.fromEntries(c.secrets.map(x=>[x.name,x.valueFrom]));
    const p="arn:aws:iam::195920580707:role/ProgramaCajasEcsDev-";
    if (t.taskDefinitionArn!==definition || t.status!=="ACTIVE" || !t.requiresCompatibilities.includes("FARGATE") ||
        t.taskRoleArn!==p+"RestoreTaskTaskRoleA2B3FC9A-FIWu1ba8HSEY" ||
        t.executionRoleArn!==p+"RestoreTaskExecutionRole2FC1DC6-NzogNDVJKEzS" ||
        t.containerDefinitions.length!==1 || c.name!=="App" || c.image!==image || c.entryPoint?.length ||
        c.command?.join(" ")!=="node scripts/restore-postgres.js" ||
        !/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/app-[A-Za-z0-9]{6}:CONTROL_DATABASE_URL::$/.test(s.CONTROL_DATABASE_URL) ||
        !/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/restore-admin(?:-[A-Za-z0-9]{6})?:connectionString::$/.test(s.RESTORE_DATABASE_URL) ||
        !c.environment.some(x=>x.name==="BACKUP_S3_BUCKET" && x.value==="programa-cajas-dev-tenant-backups-195920580707") ||
        c.logConfiguration?.logDriver!=="awslogs" ||
        c.logConfiguration.options["awslogs-group"]!=="/ecs/programa-cajas-dev" ||
        c.logConfiguration.options["awslogs-stream-prefix"]!=="app" ||
        c.logConfiguration.options["awslogs-region"]!=="us-east-2") process.exit(1);
  ' "$definition" "$image"

step=tarea_anterior
digest=$(read_task "$original" | node -e '
    const [task,definition]=process.argv.slice(1);
    const d=JSON.parse(require("node:fs").readFileSync(0));
    const [t]=d.tasks;
    const app=t?.containers.filter(c=>c.name==="App");
    if (d.failures.length || d.tasks.length!==1 || t.taskArn!==task || t.lastStatus!=="STOPPED" ||
        t.taskDefinitionArn!==definition || app.length!==1 || app[0].exitCode!==1 ||
        !/^sha256:[a-f0-9]{64}$/.test(app[0].imageDigest)) process.exit(1);
    console.log(app[0].imageDigest);
  ' "$task_prefix$original" "$definition")
step=digest_imagen
[[ $(a ecr describe-images --repository-name programa-cajas --image-ids imageTag=v3.5.8 \
  --query 'imageDetails[0].imageDigest' --output text) == "$digest" ]]

step=dump_del_ensayo_anterior
pair=$(AWS_MAX_ATTEMPTS=3 logs "$original" | node -e '
    const rows=JSON.parse(require("node:fs").readFileSync(0)).events.flatMap(({message})=>{
      try{return [JSON.parse(message)];}catch{return [];}
    });
    const dumps=rows.filter(x=>x?.evento==="dump_verificado");
    const drops=rows.filter(x=>x?.evento==="temporal_eliminada");
    if (dumps.length!==1 || drops.length!==1 || !/^restore_cafeteria_[a-f0-9]{32}$/.test(drops[0].destino) ||
        !/^[1-9][0-9]*$/.test(drops[0].oid) ||
        !rows.some(x=>x?.evento==="pg_restore_fin" && x.estado==="ok") ||
        !rows.some(x=>x?.evento==="lecturas_solapadas" && x.cantidad===2) ||
        !rows.some(x=>x?.evento==="ensayo_fallido" && x.motivo==="La base restaurada no pasó la verificación de esquema y datos de cafeteria.") ||
        !/^cafeteria\/caja-backup-cafeteria-\d{8}T\d{9}Z-[a-f0-9-]{36}\.dump$/.test(dumps[0].key) ||
        !/^[a-zA-Z0-9_./+=~-]{1,1024}$/.test(dumps[0].versionId) || dumps[0].versionId==="null") process.exit(1);
    console.log(dumps[0].key);
    console.log(dumps[0].versionId);
  ')
key=${pair%%$'\n'*}
version=${pair#*$'\n'}
payload=$(build_override "$key" "$version")
measure "$payload"

step=red
vpc=$(a cloudformation describe-stacks --stack-name ProgramaCajasNetworkDev \
  --query "Stacks[0].Outputs[?OutputKey=='VpcId'].OutputValue | [0]" --output text)
sg=$(a cloudformation describe-stacks --stack-name ProgramaCajasNetworkDev \
  --query "Stacks[0].Outputs[?OutputKey=='ApplicationSecurityGroupId'].OutputValue | [0]" --output text)
[[ $vpc =~ ^vpc-[a-f0-9]+$ && $sg =~ ^sg-[a-f0-9]+$ ]]
subnets=$(a ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" \
  'Name=tag:aws-cdk:subnet-type,Values=Public' 'Name=state,Values=available' --output json |
  node -e '
    const s=JSON.parse(require("node:fs").readFileSync(0)).Subnets;
    if (!s.length || !s.every(x=>x.VpcId===process.argv[1] && x.State==="available" && /^subnet-[a-f0-9]+$/.test(x.SubnetId))) process.exit(1);
    console.log(s.map(x=>x.SubnetId).sort().join(","));
  ' "$vpc")

step=registrar_lanzamiento
token=$(node -p 'require("node:crypto").randomUUID()')
mkdir -m 700 -- "$journal"
save token "$token"
save digest "$digest"
save dump "$pair"
printf 'token_ecs %s\ndump_clave %s\ndump_version %s\n' "$token" "$key" "$version"
step=respuesta_lanzamiento
task_id=$(a ecs run-task --cluster "$cluster" --task-definition "$definition" --launch-type FARGATE \
  --platform-version 1.4.0 --count 1 --client-token "$token" --started-by "$token" \
  --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=ENABLED}" \
  --overrides "$payload" --output json |
  node -e '
    const [prefix,definition,token]=process.argv.slice(1);
    const r=JSON.parse(require("node:fs").readFileSync(0));
    const [t]=r.tasks;
    if (r.failures.length || r.tasks.length!==1 || t.taskDefinitionArn!==definition ||
        t.startedBy!==token || !t.taskArn.startsWith(prefix)) process.exit(1);
    const id=t.taskArn.slice(prefix.length);
    if (!/^[a-f0-9]{32}$/.test(id)) process.exit(1);
    console.log(id);
  ' "$task_prefix" "$definition" "$token")
save tarea "$task_id"
show_result "$task_id" 36
