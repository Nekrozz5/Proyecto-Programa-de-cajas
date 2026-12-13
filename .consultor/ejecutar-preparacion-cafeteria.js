'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { brotliCompressSync, constants } = require('node:zlib');
const { join } = require('node:path');

const root = '/home/jairo/proyectos/programa-cajas';
const region = 'us-east-2';
const project = '195920580707';
const task = `arn:aws:ecs:${region}:${project}:task-definition/ProgramaCajasEcsDevTenantMigrationTaskC53214C3:5`;
const secretName = 'programa-cajas/dev/tenants/cafeteria';
const expectedVersion = process.argv[2];
function need(ok, label) { if (!ok) throw new Error(label); }
function aws(service, operation, ...args) {
    const raw = execFileSync('aws', ['--profile', 'jairo-admin', '--region', region,
        '--no-cli-pager', '--output', 'json', service, operation, ...args],
    { encoding: 'utf8', timeout: operation === 'wait' ? 600000 : 35000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true', AWS_CLI_AUTO_PROMPT: 'off', AWS_PAGER: '' } });
    return raw.trim() ? JSON.parse(raw) : {};
}
function output(stack, name) {
    return aws('cloudformation', 'describe-stacks', '--stack-name', stack)
        .Stacks[0].Outputs.find(x => x.OutputKey === name)?.OutputValue;
}
function main() {
    need(process.cwd() === root && /microsoft/i.test(execFileSync('uname', ['-sr'], { encoding: 'utf8' })), 'WSL requerido');
    need(/^[0-9a-f-]{36}$/.test(expectedVersion || ''), 'VersionId candidato requerido');
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 12000 });
    const identity = aws('sts', 'get-caller-identity');
    need(identity.Arn === `arn:aws:iam::${project}:user/jairo-admin`, 'Identidad AWS');
    const secret = aws('secretsmanager', 'describe-secret', '--secret-id', secretName);
    const secretArn = secret.ARN;
    need(/^arn:aws:secretsmanager:us-east-2:195920580707:secret:programa-cajas\/dev\/tenants\/cafeteria-[A-Za-z0-9]{6}$/.test(secretArn), 'Secreto destino');
    need(secret.VersionIdsToStages?.[expectedVersion]?.includes('AWSPENDING') &&
        Object.entries(secret.VersionIdsToStages).filter(([, stages]) => stages.includes('AWSCURRENT')).length === 1,
        'Etapas del secreto');
    const cluster = output('ProgramaCajasEcsDev', 'ClusterName');
    need(output('ProgramaCajasEcsDev', 'MigrationTaskDefinitionArn') === task, 'Definición vigente');
    const definition = aws('ecs', 'describe-task-definition', '--task-definition', task).taskDefinition;
    need(definition.status === 'ACTIVE' && definition.taskRoleArn ===
        `arn:aws:iam::${project}:role/ProgramaCajasEcsDev-TenantMigrationTaskTaskRoleEC17-6Y5b8MalEtXT` &&
        definition.containerDefinitions?.[0]?.image === `${project}.dkr.ecr.${region}.amazonaws.com/programa-cajas:v3.5.8`,
        'Rol e imagen de tarea');
    const host = output('ProgramaCajasDatabaseDev', 'DatabaseEndpoint');
    const db = aws('rds', 'describe-db-instances', '--db-instance-identifier', 'programa-cajas-dev-db').DBInstances[0];
    need(db.DBInstanceStatus === 'available' && db.PubliclyAccessible === false &&
        db.Endpoint?.Address === host && db.Endpoint?.Port === 5432, 'RDS privado');
    const vpc = output('ProgramaCajasNetworkDev', 'VpcId');
    const sg = output('ProgramaCajasNetworkDev', 'ApplicationSecurityGroupId');
    const subnets = aws('ec2', 'describe-subnets', '--filters', `Name=vpc-id,Values=${vpc}`,
        'Name=tag:aws-cdk:subnet-type,Values=Public', 'Name=state,Values=available')
        .Subnets.map(x => x.SubnetId);
    need(subnets.length === 2 && sg === 'sg-0268bc9b10dfe2387', 'Red ECS');
    const source = readFileSync(join(root, '.consultor/preparar-rol-cafeteria-ecs.js'));
    const payload = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).toString('base64');
    const loader = `const z=require('node:zlib'),M=require('node:module');` +
        `try{const m=new M('/app/.consultor/preparar-rol-cafeteria-ecs.js',module);` +
        `m.filename='/app/.consultor/preparar-rol-cafeteria-ecs.js';m.paths=M._nodeModulePaths('/app');` +
        `const source=z.brotliDecompressSync(Buffer.from(process.argv[1],'base64')).toString();` +
        `process.argv=[process.execPath,process.argv[2],process.argv[3],process.argv[4]];` +
        `m._compile(source,m.filename)}` +
        `catch{console.log(JSON.stringify({evento:'rol_cafeteria_pendiente',paso:'arranque'}));process.exitCode=1}`;
    const overrides = JSON.stringify({ containerOverrides: [{ name: 'App',
        command: ['node', '-e', loader, payload, host, secretArn, expectedVersion] }] });
    need(overrides.length < 7400, 'Override ECS excesivo');
    const launched = aws('ecs', 'run-task', '--cluster', cluster, '--task-definition', task,
        '--launch-type', 'FARGATE', '--count', '1', '--network-configuration',
        `awsvpcConfiguration={subnets=[${subnets.join(',')}],securityGroups=[${sg}],assignPublicIp=ENABLED}`,
        '--overrides', overrides);
    need(!launched.failures?.length && launched.tasks?.length === 1, 'RunTask falló');
    const arn = launched.tasks[0].taskArn;
    console.log(JSON.stringify({ evento: 'tarea_preparacion_lanzada', arn }));
    aws('ecs', 'wait', 'tasks-stopped', '--cluster', cluster, '--tasks', arn);
    const stopped = aws('ecs', 'describe-tasks', '--cluster', cluster, '--tasks', arn).tasks[0];
    const exit = stopped.containers?.find(x => x.name === 'App')?.exitCode;
    const logs = aws('logs', 'get-log-events', '--log-group-name', '/ecs/programa-cajas-dev',
        '--log-stream-name', `app/App/${arn.split('/').at(-1)}`, '--start-from-head');
    for (const event of logs.events || []) {
        try { const row = JSON.parse(event.message); if (row?.evento) console.log(JSON.stringify(row)); } catch { /* sin datos sensibles */ }
    }
    need(exit === 0 && logs.events?.some(x => x.message.includes('rol_cafeteria_preparado')),
        'La tarea no acreditó el rol operativo');
}
try { main(); } catch (error) {
    console.error(JSON.stringify({ evento: 'preparacion_pendiente', motivo: String(error.message).slice(0,140) }));
    process.exitCode = 1;
}
