const assert = require('node:assert/strict');
const test = require('node:test');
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
