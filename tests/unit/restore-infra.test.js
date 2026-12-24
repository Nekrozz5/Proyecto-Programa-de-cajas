const assert = require('node:assert/strict');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const cdk = require('aws-cdk-lib');
const { Template } = require('aws-cdk-lib/assertions');
const { NetworkStack } = require('../../infra/lib/network-stack');
const { EcsStack } = require('../../infra/lib/ecs-stack');

function sintetizar(context = {}) {
    const env = { account: '111111111111', region: 'us-east-2' };
    const arn = 'arn:aws:secretsmanager:us-east-2:111111111111:secret:';
    const app = new cdk.App({ context: {
        imageTag: 'v3.13.3', backupBucketName: 'backups-prueba',
        appSecretArn: arn + 'app-abcdef', rdsMasterSecretArn: arn + 'master-abcdef',
        tenantHostSuffix: 'pos.test', allowedOrigins: 'pos.test', ...context
    } });
    const network = new NetworkStack(app, 'Red', { env, allowedCidr: '192.0.2.1/32' });
    const stack = new EcsStack(app, 'Prueba', {
        env, vpc: network.vpc, applicationSecurityGroup: network.applicationSecurityGroup,
        loadBalancerSecurityGroup: network.loadBalancerSecurityGroup
    });
    return Template.fromStack(stack).toJSON().Resources;
}

function politica(resources) {
    const [, policy] = Object.entries(resources).find(([id]) => id.startsWith('RestoreTaskTaskRoleDefaultPolicy'));
    return policy.Properties.PolicyDocument.Statement;
}

test('la imagen de mantenimiento aísla el registro central sin cambiar el servicio web', () => {
    const recoveryImageTag = 'restore-3.13.3-r2';
    const resources = sintetizar({ recoveryImageTag });
    const tasks = Object.entries(resources).filter(([, r]) => r.Type === 'AWS::ECS::TaskDefinition');
    assert.equal(tasks.length, 5);
    for (const [id, task] of tasks) {
        const [container] = task.Properties.ContainerDefinitions;
        const tag = id.startsWith('TaskDefinition') ? 'v3.13.3' : recoveryImageTag;
        assert.ok(JSON.stringify(container.Image).includes('/programa-cajas:' + tag));
        if (id.startsWith('ControlRecoveryTask')) {
            assert.deepEqual(container.Command, ['node', 'scripts/control-recovery.js']);
            assert.deepEqual(container.Secrets.map(s => s.Name), ['CONTROL_DATABASE_URL', 'RESTORE_DATABASE_URL']);
            assert.match(JSON.stringify(task.Properties.TaskRoleArn), /ControlRecoveryRole/);
        }
    }
    const [policy] = Object.entries(resources).filter(([id, r]) =>
        id.startsWith('ControlRecoveryRole') && r.Type === 'AWS::IAM::Policy').map(([, r]) => r.Properties.PolicyDocument);
    assert.deepEqual(policy.Statement.map(s => s.Action), ['s3:PutObject', 's3:GetObjectVersion']);
    assert.deepEqual(policy.Statement[0].Condition, { StringEquals: { 's3:x-amz-server-side-encryption': 'AES256' } });
    for (const s of policy.Statement) {
        assert.equal(s.Resource['Fn::Join'][1].at(-1), ':s3:::backups-prueba/control_plane/control-*.dump');
    }
    assert.throws(() => sintetizar({ recoveryImageTag: 'latest' }), /recoveryImageTag/);
});

test('solo la recuperación usa la imagen dedicada y los permisos de la pareja actual', () => {
    const resources = sintetizar();
    const tasks = Object.entries(resources).filter(([, r]) => r.Type === 'AWS::ECS::TaskDefinition');
    assert.equal(tasks.length, 4);
    for (const [id, task] of tasks) {
        const image = JSON.stringify(task.Properties.ContainerDefinitions[0].Image);
        assert.match(image, id.startsWith('RestoreTask') ? /programa-cajas:restore-3\.13\.3-1bf13a491f4e/ : /programa-cajas:v3\.13\.3/);
    }
    const statements = politica(resources);
    assert.equal(statements.length, 3);
    for (const [i, ref] of ['tresaromas', 'cafeteria-local-20261216'].entries()) {
        const s = statements[i];
        assert.equal(s.Action, 'secretsmanager:GetSecretValue');
        assert.deepEqual(s.Resource['Fn::Join'][1].slice(-2), [{ Ref: 'TenantSecretPrefix' }, '/' + ref + '-??????']);
        assert.deepEqual(s.Condition, {
            StringEqualsIfExists: { 'secretsmanager:VersionStage': 'AWSCURRENT' },
            Null: { 'secretsmanager:VersionId': 'true' }
        });
    }
    assert.equal(statements[2].Action, 's3:GetObjectVersion');
    assert.deepEqual(statements[2].Resource.map(r => r['Fn::Join'][1].at(-1)),
        ['cafeteria', 'tresaromas'].map(slug => ':s3:::backups-prueba/' + slug + '/caja-backup-' + slug + '-*.dump'));
});

test('otra versión usa su propia imagen y el par histórico solo se activa explícitamente', () => {
    const resources = sintetizar({ imageTag: 'v3.14.0', restorePair: 'historica' });
    const [, task] = Object.entries(resources).find(([id, r]) => id.startsWith('RestoreTask') && r.Type === 'AWS::ECS::TaskDefinition');
    assert.match(JSON.stringify(task.Properties.ContainerDefinitions[0].Image), /programa-cajas:v3\.14\.0/);
    const policy = JSON.stringify(politica(resources));
    assert.match(policy, /verificacion-rds/);
    assert.doesNotMatch(policy, /tresaromas|cafeteria-local/);
    assert.throws(() => sintetizar({ restorePair: 'otro' }), /restorePair/);
    assert.throws(() => sintetizar({ restoreProbeSecretName: 'tenants/tresaromas/propietario' }), /restoreProbeSecretName/);
});

test('mantenimiento conserva la web con túnel y solo cambia la imagen de las tres tareas existentes', () => {
    const tunnel = { disableDevAlb: 'true',
        cloudflaredTokenSecretArn: 'arn:aws:secretsmanager:us-east-2:111111111111:secret:tunnel-abcdef' };
    const antes = sintetizar(tunnel);
    const despues = sintetizar({ ...tunnel, recoveryImageTag: 'restore-3.13.3-r2' });
    const nuevas = Object.keys(despues).filter(id => !antes[id]);
    assert.deepEqual(nuevas.map(id => despues[id].Type).sort(),
        ['AWS::ECS::TaskDefinition', 'AWS::IAM::Policy', 'AWS::IAM::Role']);
    for (const [id, resource] of Object.entries(antes)) {
        if (/^(BackupTask|RestoreTask|TenantMigrationTask)/.test(id) && resource.Type === 'AWS::ECS::TaskDefinition') {
            const image = despues[id].Properties.ContainerDefinitions[0].Image;
            assert.match(JSON.stringify(image), /programa-cajas:restore-3\.13\.3-r2/);
            resource.Properties.ContainerDefinitions[0].Image = image;
        }
        assert.deepEqual(despues[id], resource, id);
    }
});

// Las únicas interfaces externas del ensayo son dobles locales. Un comando inesperado falla.
function ensayoShell(t) {
    const bin = mkdtempSync(join(tmpdir(), 'pos-plan-'));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    const fake = (name, body) => writeFileSync(join(bin, name), '#!/bin/bash\n' + body, { mode: 0o700 });
    fake('aws', `
case "$1 $2" in
  "sts get-caller-identity") echo arn:aws:iam::195920580707:user/jairo-admin ;;
  "cloudformation describe-stacks") echo 'cluster web None' ;;
  "ecs describe-services") echo 'revision 1 1' ;;
  "ecs describe-task-definition") echo "195920580707.dkr.ecr.us-east-2.amazonaws.com/programa-cajas:$WEB $TUNELES" ;;
  "secretsmanager describe-secret") echo arn:aws:secretsmanager:us-east-2:111111111111:secret:prueba-abcdef ;;
  "ecr describe-images") echo "$REMOTO" ;;
  "ecr get-login-password") exit 0 ;;
  *) echo "Operación inesperada $1 $2" >&2; exit 72 ;;
esac`);
    fake('curl', 'echo 192.0.2.1');
    fake('docker', `
case "$1" in
  info|login) exit 0 ;;
  image) echo "$LOCAL" ;;
  tag|push) echo "$@" ;;
  *) exit 73 ;;
esac`);
    fake('npx', 'echo "$@"');
    const digest = 'sha256:' + 'a'.repeat(64);
    return (script, args, env = {}) => spawnSync('bash', [join(__dirname, '../../deploy', script), ...args], {
        encoding: 'utf8', env: { PATH: bin + ':' + process.env.PATH, WEB: 'v3.13.3',
            RESTORE_DIGEST: digest, LOCAL: digest, REMOTO: digest, TUNELES: '1', ...env }
    });
}

test('recovery diff y plan no arrancan el servicio ni ejecutan el cambio', t => {
    const ejecutar = ensayoShell(t);
    const diff = ejecutar('aws-dev.sh', ['recovery', 'diff']);
    assert.equal(diff.status, 0, diff.stderr);
    assert.match(diff.stdout, /cdk diff ProgramaCajasEcsDev .*--exclusively .*--method=template/);
    assert.match(diff.stdout, /imageTag=v3\.13\.3 /);
    assert.match(diff.stdout, /recoveryImageTag=restore-3\.13\.3-r2 /);
    assert.match(diff.stdout, /disableDevAlb=true/);
    assert.doesNotMatch(diff.stdout, /cdk deploy/);
    const plan = ejecutar('aws-dev.sh', ['recovery', 'plan']);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /cdk deploy ProgramaCajasEcsDev .*--exclusively .*--method=prepare-change-set/);
    assert.doesNotMatch(plan.stdout, /execute-change-set|--require-approval never/);
    for (const env of [{ WEB: 'v3.14.0' }, { TUNELES: '0' }, { REMOTO: 'otro' }, { RESTORE_DIGEST: '' }, { RESTORE_PAIR: 'historica' }]) {
        const intento = ejecutar('aws-dev.sh', ['recovery', 'plan'], env);
        assert.notEqual(intento.status, 0);
        assert.doesNotMatch(intento.stdout, /cdk deploy/);
    }
    assert.notEqual(ejecutar('aws-dev.sh', ['recovery', 'plan', '--apply']).status, 0);
});

test('la publicación usa el identificador ensayado sin reconstruir y exige el mismo digest en ECR', t => {
    const ejecutar = ensayoShell(t);
    const args = ['restore-3.13.3-r2'];
    const intento = ejecutar('push-ecr.sh', args, { LOCAL: 'otra' });
    assert.notEqual(intento.status, 0);
    assert.match(intento.stderr, /imagen local.*RESTORE_DIGEST/i);
    assert.doesNotMatch(intento.stderr, /Operación inesperada/);
    assert.doesNotMatch(intento.stdout, /tag |push /);
    const distinto = ejecutar('push-ecr.sh', args, { REMOTO: 'otro' });
    assert.notEqual(distinto.status, 0);
    assert.match(distinto.stderr, /digest publicado en ECR difiere/);
    const correcto = ejecutar('push-ecr.sh', args);
    assert.equal(correcto.status, 0, correcto.stderr);
    assert.match(correcto.stdout, /tag sha256:a{64} .*:restore-3\.13\.3-r2/);
    assert.match(correcto.stdout, /push .*:restore-3\.13\.3-r2/);
});
