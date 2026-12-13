const cdk = require('aws-cdk-lib');
const iam = require('aws-cdk-lib/aws-iam');
const s3 = require('aws-cdk-lib/aws-s3');
const { Rules: [retention] } = require('../../deploy/s3-backup-lifecycle.json');

const app = new cdk.App();
const bucketName = app.node.tryGetContext('backupBucketName');
const importBaseline = app.node.tryGetContext('backupImportBaseline') === 'true';
const region = process.env.CDK_DEFAULT_REGION || 'us-east-2';
if (!bucketName || region !== 'us-east-2') {
    throw new Error('El stack de respaldos requiere backupBucketName y la región us-east-2.');
}

const stack = new cdk.Stack(app, 'ProgramaCajasBackupDev', {
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region },
    terminationProtection: true
});
const bucket = new s3.Bucket(stack, 'TenantBackups', {
    bucketName,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
    versioned: true,
    encryption: s3.BucketEncryption.S3_MANAGED,
    blockedEncryptionTypes: [s3.BlockedEncryptionType.SSE_C],
    // La importación adopta la configuración existente sin aplicar lifecycle.
    ...(!importBaseline && {
        lifecycleRules: [{
            id: retention.ID,
            expiration: cdk.Duration.days(retention.Expiration.Days),
            noncurrentVersionExpiration: cdk.Duration.days(retention.NoncurrentVersionExpiration.NoncurrentDays),
            abortIncompleteMultipartUploadAfter: cdk.Duration.days(retention.AbortIncompleteMultipartUpload.DaysAfterInitiation)
        }, {
            id: 'remove-expired-delete-markers',
            expiredObjectDeleteMarker: true
        }]
    })
});
bucket.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'RequireTLS',
    effect: iam.Effect.DENY,
    principals: [new iam.StarPrincipal()],
    actions: ['s3:*'],
    resources: [bucket.bucketArn, bucket.arnForObjects('*')],
    conditions: { Bool: { 'aws:SecureTransport': 'false' } }
}));
bucket.policy.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
app.synth();
