#!/usr/bin/env bash
# Operación única. --retirar reanuda exclusivamente la retirada de IAM.
set +x
set -euo pipefail
umask 077

readonly root=/home/jairo/proyectos/programa-cajas
readonly id=85713c38-64d3-47c6-89a4-2ae26bac73ee mode=recuperar
readonly region=us-east-2 project=195920580707 profile=jairo-admin
readonly role=ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT
readonly role_id=AROAS3HOG2BRSRBHXG46S
readonly exec_role=ProgramaCajasEcsDev-TenantMigrationTaskExecutionRol-njZL8vzOa1dC
readonly revision=arn:aws:ecs:$region:$project:task-definition/ProgramaCajasEcsDevTenantMigrationTaskC53214C3:5
readonly original=7d7408d58f6d4c1e9867bea1fb770ebb
readonly name=programa-cajas/dev/restore-admin
readonly report=.consultor/2026-12-08-fase-1B-recuperacion-mantenimiento.md
readonly journal=.consultor/.recuperar-mantenimiento-$id

step=entorno
recovery=fallo
mode_cli=${1:-}
owns_journal=0

die() { exit 1; }
aws_cli() {
  command aws --profile "$profile" --region "$region" --no-cli-pager \
    --cli-connect-timeout 5 --cli-read-timeout 12 "$@"
}
a() { aws_cli "$@" 2>/dev/null; }
record() {
  printf '%s\n' "$2" > "$journal/.$1.tmp" && mv -T -- "$journal/.$1.tmp" "$journal/$1"
}

# Validadores de respuestas. Nunca imprimen JSON ni mensajes crudos de los servicios.
validator=$(cat <<'JS'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const [op, ...p] = process.argv.slice(1);
const eq = assert.deepStrictEqual;
const need = x => assert.ok(x);
const uuid = '85713c38-64d3-47c6-89a4-2ae26bac73ee';
const account = '195920580707';
const secret = 'programa-cajas/dev/restore-admin';
const secretArn = /^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/restore-admin-[A-Za-z0-9]{6}$/;
const marker = 'inicio-' + uuid;
const taskArn = /^arn:aws:ecs:us-east-2:195920580707:task\/[a-zA-Z0-9_-]+\/[a-f0-9]{32}$/;
const roleName = 'ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT';
const roleArn = 'arn:aws:iam::' + account + ':role/' + roleName;
function checkedList(list, pattern) {
  need(Array.isArray(list) && list.every(x=>pattern.test(x)));
  for (const x of new Set(list)) console.log(x);
}
function description(d) {
  need(secretArn.test(d.ARN) && d.Name === secret &&
    d.Description === 'Alta mantenimiento ' + uuid && !d.DeletedDate && !d.KmsKeyId && !d.RotationEnabled);
}
try {
  const d = JSON.parse(fs.readFileSync(0,'utf8'));
  switch (op) {
    case 'secret': {
      description(d);
      if (p[1]) eq(d.ARN,p[1]);
      const v = d.VersionIdsToStages;
      eq(Object.keys(v).sort(),[uuid,marker].sort());
      if (p[0] === 'inicio') {
        eq(v[marker],['AWSCURRENT']); eq(v[uuid],['RESTOREBOOTSTRAP']);
        console.log(d.ARN);
      } else if (p[0] === 'estado') {
        if (v[marker].join() === 'AWSCURRENT' && v[uuid].join() === 'RESTOREBOOTSTRAP') console.log('candidata');
        else {
          eq(v[marker],['AWSPREVIOUS']);
          eq(v[uuid].slice().sort(),['AWSCURRENT','RESTOREBOOTSTRAP']);
          console.log('publicada');
        }
      } else throw Error();
      break;
    }
    case 'rds': {
      eq(d.DBInstances.length,1);
      const r=d.DBInstances[0];
      eq(r.DBInstanceArn,'arn:aws:rds:us-east-2:'+account+':db:programa-cajas-dev-db');
      eq([r.DBInstanceStatus,r.Engine,r.MasterUsername,r.Endpoint.Address,r.Endpoint.Port,r.DBSubnetGroup.VpcId,r.PubliclyAccessible],
         ['available','postgres','posadmin',p[0],5432,p[1],false]);
      need(/^16\./.test(r.EngineVersion));
      break;
    }
    case 'definition': {
      const t=d.taskDefinition;
      eq([t.taskDefinitionArn,t.status,t.taskRoleArn,t.executionRoleArn,t.cpu,t.memory,t.networkMode],
         [p[0],'ACTIVE',roleArn,p[1],'512','1024','awsvpc']);
      need(t.requiresCompatibilities.includes('FARGATE'));
      eq([t.runtimePlatform.cpuArchitecture,t.runtimePlatform.operatingSystemFamily],['X86_64','LINUX']);
      eq(t.containerDefinitions.length,1);
      const c=t.containerDefinitions[0];
      eq(c.name,'App');
      need(!c.entryPoint?.length);
      eq(c.image,account+'.dkr.ecr.us-east-2.amazonaws.com/programa-cajas:v3.5.8');
      const l=c.logConfiguration;
      eq([l.logDriver,l.options['awslogs-group'],l.options['awslogs-stream-prefix'],l.options['awslogs-region']],
         ['awslogs','/ecs/programa-cajas-dev','app','us-east-2']);
      for (const field of ['host','username','password']) {
        const entries=c.secrets.filter(x=>x.name==='RDS_MASTER_'+field.toUpperCase());
        eq(entries.map(x=>x.valueFrom),[p[2]+':'+field+'::']);
      }
      eq(c.environment.filter(x=>x.name==='RDS_MASTER_PORT').map(x=>x.value),['5432']);
      break;
    }
    case 'unused': {
      const t=d.taskDefinition;
      need(t && t.taskDefinitionArn===p[0] && t.taskRoleArn!==roleArn && t.executionRoleArn!==roleArn);
      break;
    }
    case 'clusters':
      checkedList(d.clusterArns,/^arn:aws:ecs:us-east-2:195920580707:cluster\/[a-zA-Z0-9_-]+$/);
      break;
    case 'arns': checkedList(d.taskArns,taskArn); break;
    case 'tasks': {
      const [kind, cluster, ...args] = p;
      eq(d.failures,[]);
      const wanted=kind==='find'?args.slice(2):args.slice(kind==='inspect'?0:2);
      eq(d.tasks.map(t=>t.taskArn).sort(),wanted.sort());
      for (const t of d.tasks) {
        eq(t.clusterArn,cluster);
        need(taskArn.test(t.taskArn));
        if (kind==='inspect') {
          need(typeof t.lastStatus==='string');
          if (t.lastStatus==='STOPPED') continue;
          need(t.overrides?.taskRoleArn!==roleArn && t.overrides?.executionRoleArn!==roleArn);
          need(/^arn:aws:ecs:us-east-2:195920580707:task-definition\/[a-zA-Z0-9_-]+:[1-9][0-9]*$/.test(t.taskDefinitionArn));
          console.log(t.taskDefinitionArn);
        } else if (kind!=='find' || t.startedBy===args[0]) {
          eq(t.startedBy,args[0]); eq(t.taskDefinitionArn,args[1]);
          if (kind==='find') console.log(t.taskArn);
          else {
            eq(t.lastStatus,'STOPPED');
            const apps=t.containers.filter(c=>c.name==='App');
            eq(apps.length,1);
            need(Number.isInteger(apps[0].exitCode));
            console.log(apps[0].exitCode);
          }
        }
      }
      break;
    }
    case 'original': {
      eq(d.failures,[]); eq(d.tasks.length,1);
      const t=d.tasks[0];
      eq([t.taskArn,t.clusterArn,t.lastStatus,t.taskDefinitionArn,t.startedBy],[p[0],p[1],'STOPPED',p[2],uuid]);
      eq(t.containers.filter(c=>c.name==='App').map(c=>c.exitCode),[1]);
      break;
    }
    case 'subnets': {
      need(d.Subnets.length>0);
      const ids=d.Subnets.map(s=>{
        eq([s.VpcId,s.State],[p[0],'available']);
        need(s.Tags.some(t=>t.Key==='aws-cdk:subnet-type'&&t.Value==='Public') && /^subnet-[a-f0-9]+$/.test(s.SubnetId));
        return s.SubnetId;
      });
      console.log([...new Set(ids)].sort().join(','));
      break;
    }
    case 'sg':
      eq(d.SecurityGroups.map(x=>[x.GroupId,x.VpcId]),[[p[0],p[1]]]); break;
    case 'role':
      eq([d.Role.RoleName,d.Role.RoleId,d.Role.Arn],[roleName,p[0],roleArn]); break;
    case 'execRole':
      eq([d.Role.RoleName,d.Role.Arn],[p[0],'arn:aws:iam::'+account+':role/'+p[0]]);
      need(/^AROA[A-Z0-9]+$/.test(d.Role.RoleId)); break;
    case 'policy': {
      const x=d.Policy;
      eq([x.Arn,x.Description,x.DefaultVersionId,x.PermissionsBoundaryUsageCount],[p[0],p[1],'v1',0]);
      need(/^ANPA[A-Z0-9]{12,28}$/.test(x.PolicyId));
      if (p[2]) eq(x.PolicyId,p[2]);
      console.log(x.PolicyId);
      break;
    }
    case 'created':
      eq(d.Policy.Arn,p[0]);
      need(/^ANPA[A-Z0-9]{12,28}$/.test(d.Policy.PolicyId));
      console.log(d.Policy.PolicyId);
      break;
    case 'policyDoc': eq(d.PolicyVersion.Document,JSON.parse(p[0])); break;
    case 'entities': {
      eq(d.PolicyGroups,[]); eq(d.PolicyUsers,[]);
      need(Array.isArray(d.PolicyRoles) && d.PolicyRoles.length<=1);
      for (const r of d.PolicyRoles) eq([r.RoleName,r.RoleId],[roleName,p[0]]);
      console.log(d.PolicyRoles.length);
      break;
    }
    case 'attached':
      need(Array.isArray(d.AttachedPolicies));
      console.log(d.AttachedPolicies.filter(x=>x.PolicyArn===p[0]).length);
      break;
    case 'run':
      eq(d.failures,[]); eq(d.tasks.length,1);
      const t=d.tasks[0];
      need(taskArn.test(t.taskArn));
      eq([t.clusterArn,t.startedBy,t.taskDefinitionArn],[p[0],p[1],p[2]]);
      console.log(t.taskArn);
      break;
    case 'logs':
      need(Array.isArray(d.events));
      for (const e of d.events) {
        const msg = e.message;
        if (['candidata_verificada','autenticacion_tls_comprobada','cierre_ok'].includes(msg) ||
            /^(inicio|cierre)_etapas_pendientes$/.test(msg) ||
            /^(detener_y_reconciliar|tiempo_agotado) (arranque|destino|sesion_maestra_tls|lock_catalogo|catalogo_inicial|(?:inicio|pre_ddl|pre_publicar|cierre)_(?:describe|metadatos|etapas|etapas_no_confirmadas)|candidata_(?:get|valor)|autoridad_sql|iniciar_transaccion|catalogo_pre_ddl|crear_rol|grant_connect|catalogo_transaccion|commit_rol|rechazo_tls_sonda|autenticacion_tls_candidata|catalogo_pre_publicar|mover_awscurrent|publicada_(?:get|valor|misma_candidata)|catalogo_cierre|autenticacion_tls_publicada)$/.test(msg)) console.log(msg);
      }
      break;
    default: throw Error();
  }
} catch { process.exitCode=1; }
JS
)
check() { node -e "$validator" "$@"; }

materialize() {
  node - "$report" "$1" "$secret_arn" "${expiry:-}" "${host:-}" "$id" "$mode" <<'JS'
const {readFileSync}=require('node:fs');
const {createHash}=require('node:crypto');
const {gzipSync}=require('node:zlib');
try {
  const [path,kind,arn,expiry,host,id,mode]=process.argv.slice(2);
  const text=readFileSync(path,'utf8');
  const program=[...text.matchAll(/^\/\/ BEGIN RECUPERACION ECS\n[\s\S]*?^\/\/ END RECUPERACION ECS$/gm)];
  const policy=[...text.matchAll(/^\x60\x60\x60json\n([\s\S]*?)^\x60\x60\x60$/gm)];
  const hash=x=>createHash('sha256').update(x).digest('hex');
  if (program.length!==1 || hash(program[0][0])!=='ff654810be034d778467143782db1447dd14f9d8f35c70793505a9b4c8ea5b9d' ||
      policy.length!==1 || hash(policy[0][1])!=='daeda467efbc4f39c87992f57360d549bc4705c4c6ecf68f245559107e32f149' ||
      !/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/restore-admin-[A-Za-z0-9]{6}$/.test(arn)) process.exit(1);
  if (kind==='policy') {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(expiry)) process.exit(1);
    const obj=JSON.parse(policy[0][1].replaceAll('@ARN_EXACTO@',arn).replaceAll('@EXPIRA_UTC@',expiry));
    process.stdout.write(JSON.stringify(obj));
  } else {
    if (mode!=='recuperar' || id!=='85713c38-64d3-47c6-89a4-2ae26bac73ee' ||
        !/^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host)) process.exit(1);
    const loader="try { eval(require('node:zlib').gunzipSync(Buffer.from(process.argv.pop(), 'base64')).toString('utf8')); } catch { console.log('detener_y_reconciliar arranque'); process.exitCode = 1; }";
    const command=['node','-e',loader,host,id,mode,arn,gzipSync(program[0][0]).toString('base64')];
    const json=JSON.stringify({containerOverrides:[{name:'App',command}]});
    if (Buffer.byteLength(json)>7400) process.exit(1);
    process.stdout.write(json);
  }
} catch { process.exitCode=1; }
JS
}

verify_role() {
  a iam get-role --role-name "$role" --output json | check role "$role_id"
}

policy_read() {
  local result
  if result=$(aws_cli iam get-policy --policy-arn "$policy_arn" --output json 2>&1); then
    printf '%s' "$result" | check policy "$policy_arn" "$description" "${policy_id:-}" || return 1
  elif [[ $result == *'(NoSuchEntity) when calling the GetPolicy operation'* ]]; then
    return 2
  else
    return 1
  fi
}

entities() {
  a iam list-entities-for-policy --policy-arn "$policy_arn" --output json | check entities "$role_id"
}
attachments() {
  a iam list-attached-role-policies --role-name "$role" --output json | check attached "$policy_arn"
}
check_remote_document() {
  a iam get-policy-version --policy-arn "$policy_arn" --version-id v1 --output json | check policyDoc "$policy_doc"
}

load_window() {
  mapfile -t window < "$journal/window" || return 1
  [[ ${#window[@]} == 4 ]] || return 1
  nonce=${window[0]} expiry=${window[1]} secret_arn=${window[2]} cluster_arn=${window[3]}
  [[ $nonce =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ &&
     $cluster_arn =~ ^arn:aws:ecs:us-east-2:195920580707:cluster/[A-Za-z0-9_-]+$ ]] || return 1
  policy_name=ProgramaCajasRestoreRecuperar-$id-$nonce
  policy_arn=arn:aws:iam::$project:policy/$policy_name
  description="Recuperar restore-admin $id $nonce hasta $expiry"
  policy_doc=$(materialize policy) || return 1
  policy_id=''
  if [[ -f $journal/policy-id ]]; then
    IFS= read -r policy_id < "$journal/policy-id" || return 1
    [[ $policy_id =~ ^ANPA[A-Z0-9]{12,28}$ ]] || return 1
  fi
}

revoke() {
  local seen rc delay n count
  load_window && verify_role || return 1
  [[ -f $journal/create-intent ]] || return 0
  for delay in 0 2 4 8 12; do
    sleep "$delay" || return 1
    if seen=$(policy_read); then
      if [[ -z $policy_id ]]; then
        # Una respuesta perdida requiere acreditar el documento del objeto dedicado.
        check_remote_document || continue
        policy_id=$seen
        record policy-id "$policy_id" || return 1
        printf 'policy_id %s\n' "$policy_id"
      fi
      n=$(entities) && count=$(attachments) || continue
      if [[ $n == 1 || $count == 1 || -f $journal/attach-intent ]]; then
        [[ $n =~ ^[01]$ && $count =~ ^[01]$ ]] || return 1
        a iam detach-role-policy --role-name "$role" --policy-arn "$policy_arn" >/dev/null || :
      fi
      [[ $(attachments) == 0 && $(entities) == 0 ]] || continue
      record delete-intent "$policy_id" || return 1
      a iam delete-policy --policy-arn "$policy_arn" >/dev/null || :
    else
      rc=$?
      [[ $rc == 2 ]] || continue
    fi
    # La ausencia temprana tras un CreatePolicy incierto no acredita retirada.
    [[ -n $policy_id && -f $journal/delete-intent &&
       $(<"$journal/delete-intent") == "$policy_id" && $(attachments) == 0 ]] || continue
    if policy_read >/dev/null; then
      continue
    else
      [[ $? == 2 ]] || continue
    fi
    sleep 2 || return 1
    [[ $(attachments) == 0 ]] || continue
    if policy_read >/dev/null; then
      continue
    else
      [[ $? == 2 ]] && return 0
    fi
  done
  return 1
}

finish() {
  local rc=$? removal=no_aplica
  trap - EXIT
  trap '' INT TERM HUP
  if (( owns_journal )) && [[ -f $journal/create-intent && ! -f $journal/create-rejected ]]; then
    if revoke; then
      removal=comprobada
    else
      removal=pendiente
      rc=1
    fi
  fi
  if [[ $mode_cli == --retirar ]]; then
    printf 'resultado_recuperacion %s\n' "$recovery"
    [[ $removal == comprobada ]] || rc=1
  else
    if [[ $recovery != ok ]]; then
      printf 'paso_fallido %s\n' "$step"
      rc=1
    fi
    printf 'resultado_recuperacion %s\n' "$recovery"
  fi
  printf 'retirada_iam %s\n' "$removal"
  if (( owns_journal )); then printf 'registro %s/%s\n' "$root" "$journal"; fi
  if [[ $removal == pendiente ]]; then
    printf 'retirar_desde_terminal_nueva bash %s/.consultor/recuperar-mantenimiento.sh --retirar\n' "$root"
  fi
  if [[ $recovery == ok && $removal == comprobada ]]; then
    printf 'operacion_completa\n'
  elif [[ $mode_cli != --retirar ]]; then
    rc=1
  fi
  exit "$rc"
}

# Una orden fallida con stdout redirigido puede dejar esa redirección activa en EXIT.
exec 7>&1
trap 'finish >&7' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

[[ $# == 0 || ( $# == 1 && $mode_cli == --retirar ) ]] || die
cd -- "$root"
[[ $(pwd -P) == "$root" && $(uname -sr) =~ [Mm]icrosoft ]] || die
command -v aws >/dev/null
command -v node >/dev/null
command -v flock >/dev/null
unset NODE_OPTIONS NODE_PATH
export AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_PAGER='' AWS_CLI_AUTO_PROMPT=off
export AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=1
source deploy/lib/aws-guard.sh
reject_exported_credentials
docker info >/dev/null 2>&1

step=identidad
[[ $(a sts get-caller-identity --query Arn --output text) == arn:aws:iam::$project:user/jairo-admin ]]

if [[ $mode_cli == --retirar ]]; then
  step=registro_retirada
  [[ -d $journal && ! -L $journal ]] || die
  exec 9>"$journal/lock"
  flock -n 9
  owns_journal=1
  recovery=no_revalidada
  if [[ -f $journal/recovery-ok ]]; then recovery=ok; fi
  exit 0
fi
step=registro_preexistente
[[ ! -e $journal && ! -L $journal ]] || die

out() {
  a cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}
step=revision_red
[[ $(out ProgramaCajasEcsDev MigrationTaskDefinitionArn) == "$revision" ]]
cluster=$(out ProgramaCajasEcsDev ClusterName)
[[ $cluster =~ ^ProgramaCajasEcsDev-Cluster[A-Za-z0-9-]+$ ]]
cluster_arn=arn:aws:ecs:$region:$project:cluster/$cluster
vpc=$(out ProgramaCajasNetworkDev VpcId)
sg=$(out ProgramaCajasNetworkDev ApplicationSecurityGroupId)
[[ $vpc =~ ^vpc-[a-f0-9]+$ && $sg =~ ^sg-[a-f0-9]+$ ]]
a ec2 describe-security-groups --group-ids "$sg" --output json | check sg "$sg" "$vpc"
subnets=$(a ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" \
  'Name=tag:aws-cdk:subnet-type,Values=Public' 'Name=state,Values=available' --output json | check subnets "$vpc")

step=rds
host=$(out ProgramaCajasDatabaseDev DatabaseEndpoint)
master=$(out ProgramaCajasDatabaseDev MasterSecretArn)
[[ $(out ProgramaCajasDatabaseDev DatabasePort) == 5432 ]]
[[ $host =~ ^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$ ]]
[[ $master =~ ^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas/dev/rds-master-[A-Za-z0-9]{6}$ ]]
a rds describe-db-instances --db-instance-identifier programa-cajas-dev-db --output json | check rds "$host" "$vpc"

step=roles_revision
verify_role
a iam get-role --role-name "$exec_role" --output json | check execRole "$exec_role"
a ecs describe-task-definition --task-definition "$revision" --output json |
  check definition "$revision" "arn:aws:iam::$project:role/$exec_role" "$master"

step=tarea_original
a ecs describe-tasks --cluster "$cluster_arn" --tasks "${cluster_arn/:cluster\//:task\/}/$original" --output json |
  check original "${cluster_arn/:cluster\//:task\/}/$original" "$cluster_arn" "$revision"

inspect_tasks() {
  local cluster_id=$1 tasks offset defs td
  local -a task_ids
  tasks=$({
    a ecs list-tasks --cluster "$cluster_id" --desired-status RUNNING --output json | check arns || exit 1
    a ecs list-tasks --cluster "$cluster_id" --desired-status STOPPED --output json | check arns
  }) || return 1
  [[ -n $tasks ]] || return 0
  mapfile -t task_ids < <(printf '%s\n' "$tasks" | sort -u)
  local -a batch
  for ((offset=0;offset<${#task_ids[@]};offset+=100)); do
    batch=("${task_ids[@]:offset:100}")
    defs=$(a ecs describe-tasks --cluster "$cluster_id" --tasks "${batch[@]}" --output json |
      check tasks inspect "$cluster_id" "${batch[@]}") || return 1
    while IFS= read -r td; do
      [[ -n $td ]] || continue
      a ecs describe-task-definition --task-definition "$td" --output json | check unused "$td" || return 1
    done <<<"$defs"
  done
}

check_idle() {
  local clusters c
  clusters=$(a ecs list-clusters --output json | check clusters) || return 1
  [[ $'\n'$clusters$'\n' == *$'\n'"$cluster_arn"$'\n'* ]] || return 1
  while IFS= read -r c; do
    inspect_tasks "$c" || return 1
  done <<<"$clusters"
}

step=tareas_que_usan_el_rol
check_idle
step=etapas_iniciales
secret_arn=$(a secretsmanager describe-secret --secret-id "$name" --output json | check secret inicio)
step=fuente_y_override
override=$(materialize override)
nonce=$(node -p 'require("node:crypto").randomUUID()')
expiry=$(date -u -d '+45 minutes' +%FT%TZ)

step=registro_ventana
mkdir -m 700 -- "$journal"
exec 9>"$journal/lock"
flock -n 9
owns_journal=1
printf -v window_data '%s\n%s\n%s\n%s' "$nonce" "$expiry" "$secret_arn" "$cluster_arn"
record window "$window_data"
load_window
printf 'operacion %s %s\nsecreto_arn %s\npolitica_arn %s\nvence_utc %s\ncluster_arn %s\ntoken_ecs %s\n' \
  "$id" "$mode" "$secret_arn" "$policy_arn" "$expiry" "$cluster_arn" "$nonce"

step=nueva_politica
if policy_read >/dev/null; then
  die
else
  [[ $? == 2 ]]
fi
record create-intent "$policy_arn"
if new_policy=$(aws_cli iam create-policy --policy-name "$policy_name" --description "$description" \
  --policy-document "$policy_doc" --output json 2>&1); then
  policy_id=$(printf '%s' "$new_policy" | check created "$policy_arn")
else
  if [[ $new_policy =~ \((AccessDenied|AccessDeniedException|EntityAlreadyExists|InvalidInput|LimitExceeded|MalformedPolicyDocument)\)\ when\ calling\ the\ CreatePolicy\ operation ]]; then
    record create-rejected "$policy_arn"
  fi
  die
fi
record policy-id "$policy_id"
printf 'policy_id %s\n' "$policy_id"

step=verificacion_documento_iam
confirmed=0
for delay in 0 2 4 8; do
  sleep "$delay"
  if policy_read >/dev/null && check_remote_document && [[ $(entities) == 0 && $(attachments) == 0 ]]; then
    confirmed=1
    break
  fi
done
(( confirmed ))
step=antes_de_adjuntar
verify_role
check_idle
a secretsmanager describe-secret --secret-id "$secret_arn" --output json | check secret inicio "$secret_arn" >/dev/null
(( $(date -u -d "$expiry" +%s) - $(date -u +%s) >= 600 ))
record attach-intent "$policy_id"
step=adjuntar_y_verificar
a iam attach-role-policy --role-name "$role" --policy-arn "$policy_arn" >/dev/null
confirmed=0
for delay in 0 2 4 8 12; do
  sleep "$delay"
  if policy_read >/dev/null && check_remote_document && [[ $(entities) == 1 && $(attachments) == 1 ]]; then
    confirmed=1
    break
  fi
done
(( confirmed ))

find_launch() {
  local active stopped tasks offset found
  local -a task_ids batch
  # startedBy del lanzamiento es el token único. El UUID del secreto viaja en el override.
  active=$(a ecs list-tasks --cluster "$cluster_arn" --started-by "$nonce" --output json | check arns) || return 1
  stopped=$(a ecs list-tasks --cluster "$cluster_arn" --desired-status STOPPED --output json | check arns) || return 1
  tasks=$(printf '%s\n%s\n' "$active" "$stopped" | awk 'NF' | sort -u) || return 1
  [[ -n $tasks ]] || return 0
  mapfile -t task_ids <<<"$tasks"
  for ((offset=0;offset<${#task_ids[@]};offset+=100)); do
    batch=("${task_ids[@]:offset:100}")
    found=$(a ecs describe-tasks --cluster "$cluster_arn" --tasks "${batch[@]}" --output json |
      check tasks find "$cluster_arn" "$nonce" "$revision" "${batch[@]}") || return 1
    if [[ -n $found ]]; then printf '%s\n' "$found"; fi
  done
}

step=preflight_lanzamiento
check_idle
a secretsmanager describe-secret --secret-id "$secret_arn" --output json | check secret inicio "$secret_arn" >/dev/null
(( $(date -u -d "$expiry" +%s) - $(date -u +%s) >= 600 ))
step=lanzamiento
record launch-intent "$nonce"
printf 'lanzamiento_token %s\n' "$nonce"
if ! task=$(a ecs run-task --cluster "$cluster_arn" --task-definition "$revision" \
  --client-token "$nonce" --started-by "$nonce" --launch-type FARGATE --platform-version 1.4.0 --count 1 \
  --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=ENABLED}" \
  --overrides "$override" --output json | check run "$cluster_arn" "$nonce" "$revision"); then
  printf 'lanzamiento_respuesta_incierta\n'
  step=reconciliar_lanzamiento
  task=''
  for delay in 0 2 4 8 12; do
    sleep "$delay"
    if candidates=$(find_launch) && [[ -n $candidates ]]; then
      [[ $candidates != *$'\n'* ]] || die
      task=$candidates
      break
    fi
  done
  [[ -n $task ]] || die
  printf 'lanzamiento_reconciliado\n'
fi
record task-arn "$task"
printf 'tarea_ecs %s\n' "${task##*/}"

step=esperar_tarea
code=''
# Espera acotada, consultando siempre la misma tarea.
for ((i=0;i<48;i++)); do
  if code=$(a ecs describe-tasks --cluster "$cluster_arn" --tasks "$task" --output json |
      check tasks result "$cluster_arn" "$nonce" "$revision" "$task"); then
    break
  fi
  sleep 10
done
[[ $code =~ ^[0-9]+$ ]]
printf 'salida_app %s\n' "$code"

step=leer_cierre
events=''
for delay in 0 2 4 8 12; do
  sleep "$delay"
  if events=$(a logs get-log-events --log-group-name /ecs/programa-cajas-dev \
    --log-stream-name "app/App/${task##*/}" --start-from-head --no-paginate --output json | check logs) &&
    [[ $events =~ (^|$'\n')(cierre_ok|detener_y_reconciliar[[:space:]][a-z_]+|tiempo_agotado[[:space:]][a-z_]+)($|$'\n') ]]; then
    break
  fi
done
if [[ -n $events ]]; then printf '%s\n' "$events"; fi

step=metadatos_cierre
metadata=''
for delay in 0 2 4 8; do
  sleep "$delay"
  metadata=$(a secretsmanager describe-secret --secret-id "$secret_arn" --output json |
    check secret estado "$secret_arn") || continue
  [[ $metadata != publicada ]] || break
  [[ $code == 0 ]] || break
done
if [[ $metadata == publicada ]]; then
  printf 'metadatos_cierre_ok\n'
else
  printf 'metadatos_cierre %s\n' "${metadata:-no_acreditados}"
fi
step=resultado_tarea
[[ $code == 0 && $metadata == publicada && $'\n'$events$'\n' == *$'\n'cierre_ok$'\n'* ]]
record recovery-ok ok
recovery=ok
