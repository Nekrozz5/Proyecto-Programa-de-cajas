'use strict';
// Lanzador bajo demanda: preflight AWS en WSL y SQL de solo lectura en una tarea Fargate.
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { readFileSync } = require('node:fs');
const { brotliCompressSync, constants } = require('node:zlib');
const { join } = require('node:path');
const exec = promisify(execFile);
const root = '/home/jairo/proyectos/programa-cajas';
const region = 'us-east-2';
const account = '195920580707';
const stack = 'ProgramaCajasEcsDev';
const network = 'ProgramaCajasNetworkDev';
const image = `${account}.dkr.ecr.${region}.amazonaws.com/programa-cajas:v3.5.8`;
const taskArn = `arn:aws:ecs:${region}:${account}:task-definition/ProgramaCajasEcsDevRestoreTaskEA92C2AA:5`;
const probeRoleName = 'ProgramaCajasEcsDev-TaskDefinitionTaskRoleFD40A61D-JMKAbL95Nb43';
const probeRoleArn = `arn:aws:iam::${account}:role/${probeRoleName}`;
const output = (values, key) => values.find(x => x.OutputKey === key)?.OutputValue;
async function cli(service, operation, ...args) {
    const { stdout } = await exec('aws', ['--profile', process.env.AWS_PROFILE,
        '--region', region, '--no-cli-pager', '--output', 'json', service, operation, ...args],
    { timeout: service === 'ecs' && operation === 'wait' ? 600000 : 30000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true', AWS_CLI_AUTO_PROMPT: 'off', AWS_PAGER: '' } });
    return stdout.trim() ? JSON.parse(stdout) : {};
}
function need(ok, label) { if (!ok) throw new Error('Preflight: ' + label); }
async function main() {
    need(process.cwd() === root && /microsoft/i.test(execFileSync('uname', ['-sr'], { encoding: 'utf8' })), 'workspace WSL');
    need(process.env.AWS_PROFILE === 'jairo-admin', 'perfil jairo-admin requerido');
    need(!['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','AWS_WEB_IDENTITY_TOKEN_FILE']
        .some(k => process.env[k]), 'credenciales exportadas inesperadas');
    await exec('docker', ['info'], { timeout: 15000 });
    const identity = await cli('sts', 'get-caller-identity');
    need(identity.Account === account && identity.Arn === `arn:aws:iam::${account}:user/jairo-admin`, 'identidad AWS');
    const [ecs, net, rds, task, subnets, groups, adminSecret, tenantSecret, probeRole, probePolicy,
        attachedPolicies] = await Promise.all([
        cli('cloudformation', 'describe-stacks', '--stack-name', stack),
        cli('cloudformation', 'describe-stacks', '--stack-name', network),
        cli('rds', 'describe-db-instances', '--db-instance-identifier', 'programa-cajas-dev-db'),
        cli('ecs', 'describe-task-definition', '--task-definition', taskArn),
        cli('ec2', 'describe-subnets', '--filters', 'Name=tag:aws-cdk:subnet-type,Values=Public'),
        cli('ec2', 'describe-security-groups', '--group-ids', 'sg-0268bc9b10dfe2387', 'sg-063baa81789f61ca6'),
        cli('secretsmanager', 'describe-secret', '--secret-id', 'programa-cajas/dev/restore-admin'),
        cli('secretsmanager', 'describe-secret', '--secret-id', 'programa-cajas/dev/tenants/verificacion-rds'),
        cli('iam', 'get-role', '--role-name', probeRoleName),
        cli('iam', 'get-role-policy', '--role-name', probeRoleName,
            '--policy-name', 'TaskDefinitionTaskRoleDefaultPolicy282E8624'),
        cli('iam', 'list-attached-role-policies', '--role-name', probeRoleName)
    ]);
    const eo = ecs.Stacks?.[0]?.Outputs || [];
    const no = net.Stacks?.[0]?.Outputs || [];
    const cluster = output(eo, 'ClusterName');
    const logGroup = output(eo, 'LogGroupName');
    const vpc = output(no, 'VpcId');
    const appSg = output(no, 'ApplicationSecurityGroupId');
    const dbSg = output(no, 'DatabaseSecurityGroupId');
    const db = rds.DBInstances?.[0];
    const td = task.taskDefinition;
    const app = td?.containerDefinitions?.[0];
    const host = db?.Endpoint?.Address;
    need(cluster && logGroup === '/ecs/programa-cajas-dev' && output(eo, 'RestoreTaskDefinitionArn') === taskArn,
        'salidas ECS');
    need(vpc === 'vpc-0d0b4348f8ee8a6ed' && appSg === 'sg-0268bc9b10dfe2387' &&
        dbSg === 'sg-063baa81789f61ca6', 'salidas de red');
    need(db?.DBInstanceStatus === 'available' && db.PubliclyAccessible === false &&
        db.Engine === 'postgres' && db.Endpoint?.Port === 5432 &&
        /^programa-cajas-dev-db\.[a-z0-9]+\.us-east-2\.rds\.amazonaws\.com$/.test(host) &&
        db.DBSubnetGroup?.VpcId === vpc && db.VpcSecurityGroups?.some(x => x.VpcSecurityGroupId === dbSg), 'RDS privado');
    need(td?.taskDefinitionArn === taskArn && td.status === 'ACTIVE' && td.networkMode === 'awsvpc' &&
        td.requiresCompatibilities?.includes('FARGATE') && td.containerDefinitions.length === 1 &&
        td.taskRoleArn === `arn:aws:iam::${account}:role/ProgramaCajasEcsDev-RestoreTaskTaskRoleA2B3FC9A-FIWu1ba8HSEY` &&
        td.executionRoleArn === `arn:aws:iam::${account}:role/ProgramaCajasEcsDev-RestoreTaskExecutionRole2FC1DC6-NzogNDVJKEzS` &&
        app.name === 'App' && app.image === image && app.command?.join(' ') === 'node scripts/restore-postgres.js' &&
        app.environment?.some(x => x.name === 'AWS_REGION' && x.value === region) &&
        app.environment?.some(x => x.name === 'TENANT_SECRETS_PROVIDER' && x.value === 'aws') &&
        app.logConfiguration?.options?.['awslogs-group'] === logGroup &&
        app.logConfiguration?.options?.['awslogs-stream-prefix'] === 'app', 'definición RestoreTask');
    const injected = Object.fromEntries((app.secrets || []).map(x => [x.name, x.valueFrom]));
    need(injected.CONTROL_DATABASE_URL?.endsWith(':CONTROL_DATABASE_URL::') &&
        injected.RESTORE_DATABASE_URL === `arn:aws:secretsmanager:${region}:${account}:secret:programa-cajas/dev/restore-admin:connectionString::`,
        'referencias inyectadas');
    need(adminSecret.ARN?.startsWith(`arn:aws:secretsmanager:${region}:${account}:secret:programa-cajas/dev/restore-admin-`) &&
        tenantSecret.ARN?.startsWith(`arn:aws:secretsmanager:${region}:${account}:secret:programa-cajas/dev/tenants/verificacion-rds-`) &&
        [adminSecret, tenantSecret].every(s => !s.DeletedDate &&
            Object.values(s.VersionIdsToStages || {}).filter(stages => stages.includes('AWSCURRENT')).length === 1),
        'secretos AWSCURRENT');
    const grant = probePolicy.PolicyDocument?.Statement?.[0];
    need(probeRole.Role?.Arn === probeRoleArn &&
        attachedPolicies.AttachedPolicies?.length === 0 &&
        probeRole.Role.AssumeRolePolicyDocument?.Statement?.some(s => s.Effect === 'Allow' &&
            s.Action === 'sts:AssumeRole' && s.Principal?.Service === 'ecs-tasks.amazonaws.com') &&
        probePolicy.PolicyDocument?.Statement?.length === 1 && grant?.Effect === 'Allow' &&
        grant.Action === 'secretsmanager:GetSecretValue' &&
        grant.Resource === `arn:aws:secretsmanager:${region}:${account}:secret:programa-cajas/dev/tenants/*` &&
        grant.Condition?.Null?.['secretsmanager:VersionId'] === 'true' &&
        grant.Condition?.StringEqualsIfExists?.['secretsmanager:VersionStage'] === 'AWSCURRENT',
        'rol de lectura de secretos de tenants');
    const service = await cli('ecs', 'describe-services', '--cluster', cluster,
        '--services', output(eo, 'ServiceName'));
    const liveServiceTask = service.services?.[0]?.taskDefinition;
    need(liveServiceTask?.startsWith(`arn:aws:ecs:${region}:${account}:task-definition/`),
        'definición activa del servicio');
    const liveServiceDefinition = await cli('ecs', 'describe-task-definition', '--task-definition', liveServiceTask);
    need(liveServiceDefinition.taskDefinition?.taskRoleArn === probeRoleArn,
        'rol vigente del servicio');
    const publicSubnets = subnets.Subnets.filter(x => x.VpcId === vpc && x.State === 'available' &&
        x.MapPublicIpOnLaunch && x.Tags?.some(t => t.Key === 'aws-cdk:subnet-type' && t.Value === 'Public'));
    need(publicSubnets.length === 2, 'dos subredes públicas vigentes');
    const appGroup = groups.SecurityGroups.find(x => x.GroupId === appSg && x.VpcId === vpc);
    const dbGroup = groups.SecurityGroups.find(x => x.GroupId === dbSg && x.VpcId === vpc);
    need(appGroup?.IpPermissionsEgress?.some(x => x.IpProtocol === '-1') &&
        dbGroup?.IpPermissions?.some(x => x.IpProtocol === 'tcp' && x.FromPort === 5432 && x.ToPort === 5432 &&
            x.UserIdGroupPairs?.some(y => y.GroupId === appSg)), 'reglas de seguridad RDS 5432');
    console.log(JSON.stringify({ evento: 'preflight_aws', tarea: taskArn, rol_sonda: probeRoleArn,
        subredes: publicSubnets.map(x => x.SubnetId).sort(), grupo: appSg, rds_privado: true }));
    const historical = await exec(process.execPath, [join(root, '.consultor/sonda-restauracion-v9.js'), '--aws-only'],
        { cwd: root, timeout: 180000, maxBuffer: 8 * 1024 * 1024, env: process.env });
    process.stdout.write(historical.stdout);
    const source = readFileSync(join(root, '.consultor/sonda-sql-fargate.js'));
    const payload = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).toString('base64');
    const loader = `const z=require('node:zlib'),M=require('node:module'),p=require('node:path');` +
        `try{const m=new M('/app/.consultor/sonda-sql-fargate.js',module);` +
        `m.filename='/app/.consultor/sonda-sql-fargate.js';m.paths=M._nodeModulePaths('/app');` +
        `m._compile(z.brotliDecompressSync(Buffer.from(process.argv[1],'base64')).toString(),m.filename);` +
        `m.exports.run(process.argv[2]).catch(()=>{console.log(JSON.stringify({evento:'resultado_sonda',resultado:'error_interno'}));process.exitCode=5})}` +
        `catch{console.log(JSON.stringify({evento:'resultado_sonda',resultado:'error_arranque'}));process.exitCode=5}`;
    const overrides = JSON.stringify({ taskRoleArn: probeRoleArn,
        containerOverrides: [{ name: 'App', command: ['node','-e',loader,payload,host] }] });
    need(overrides.length < 8192, 'override ECS supera 8192 caracteres');
    const run = await cli('ecs', 'run-task', '--cluster', cluster, '--task-definition', taskArn,
        '--launch-type', 'FARGATE', '--count', '1', '--network-configuration',
        `awsvpcConfiguration={subnets=[${publicSubnets.map(x => x.SubnetId).join(',')}],securityGroups=[${appSg}],assignPublicIp=ENABLED}`,
        '--overrides', overrides);
    need(!run.failures?.length && run.tasks?.length === 1 && run.tasks[0].taskArn, 'RunTask no creó una tarea');
    const arn = run.tasks[0].taskArn;
    console.log(JSON.stringify({ evento: 'tarea_lanzada', arn }));
    await cli('ecs', 'wait', 'tasks-stopped', '--cluster', cluster, '--tasks', arn);
    const final = await cli('ecs', 'describe-tasks', '--cluster', cluster, '--tasks', arn);
    const code = final.tasks?.[0]?.containers?.find(x => x.name === 'App')?.exitCode;
    const id = arn.split('/').at(-1);
    const logs = await cli('logs', 'get-log-events', '--log-group-name', logGroup,
        '--log-stream-name', `app/App/${id}`, '--start-from-head');
    for (const event of logs.events || []) {
        try { const item = JSON.parse(event.message); if (item && typeof item === 'object') console.log(JSON.stringify(item)); }
        catch { /* Omitir líneas ajenas a la sonda. */ }
    }
    need(Number.isInteger(code), 'sin código de salida de App');
    process.exitCode = code;
}
main().catch(e => { console.error(JSON.stringify({ evento: 'sonda_pendiente', motivo: e.message })); process.exitCode = 1; });
