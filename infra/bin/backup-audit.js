#!/usr/bin/env node
const cdk = require('aws-cdk-lib');
const cloudtrail = require('aws-cdk-lib/aws-cloudtrail');
const iam = require('aws-cdk-lib/aws-iam');
const s3 = require('aws-cdk-lib/aws-s3');

const account = '919800783621';
const region = 'us-east-2';
const sourceBucketName = 'programa-cajas-dev-tenant-backups-919800783621';
const destinationBucketName = 'programa-cajas-dev-backup-audit-919800783621';
const trailName = 'programa-cajas-dev-backup-audit';
const logPrefix = 'cloudtrail';

if (process.env.CDK_DEFAULT_REGION && process.env.CDK_DEFAULT_REGION !== region) {
    throw new Error(`La auditoría de backups requiere la región ${region}.`);
}
if (process.env.CDK_DEFAULT_ACCOUNT && process.env.CDK_DEFAULT_ACCOUNT !== account) {
    throw new Error(`La auditoría de backups requiere el proyecto AWS ${account}.`);
}

const app = new cdk.App();
const stack = new cdk.Stack(app, 'ProgramaCajasBackupAuditDev', {
    env: { account, region },
    terminationProtection: true
});
const destination = new s3.Bucket(stack, 'AuditLogs', {
    bucketName: destinationBucketName,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
    encryption: s3.BucketEncryption.S3_MANAGED,
    blockedEncryptionTypes: [s3.BlockedEncryptionType.SSE_C],
    enforceSSL: true,
    lifecycleRules: [{ id: 'expire-audit-logs-after-90-days', expiration: cdk.Duration.days(90) }],
    removalPolicy: cdk.RemovalPolicy.RETAIN
});

const trailArn = stack.formatArn({
    service: 'cloudtrail',
    resource: 'trail',
    resourceName: trailName,
    arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME
});
const cloudTrailPrincipal = new iam.ServicePrincipal('cloudtrail.amazonaws.com');
destination.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'AllowCloudTrailBucketAclCheck',
    principals: [cloudTrailPrincipal],
    actions: ['s3:GetBucketAcl'],
    resources: [destination.bucketArn],
    conditions: { StringEquals: { 'aws:SourceArn': trailArn } }
}));
destination.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'AllowCloudTrailLogDelivery',
    principals: [cloudTrailPrincipal],
    actions: ['s3:PutObject'],
    resources: [destination.arnForObjects(`${logPrefix}/AWSLogs/${account}/*`)],
    conditions: {
        StringEquals: {
            'aws:SourceArn': trailArn,
            's3:x-amz-acl': 'bucket-owner-full-control'
        }
    }
}));
destination.policy.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

const trail = new cloudtrail.CfnTrail(stack, 'TenantBackupObjectTrail', {
    trailName,
    s3BucketName: destination.bucketName,
    s3KeyPrefix: logPrefix,
    isLogging: true,
    isMultiRegionTrail: false,
    includeGlobalServiceEvents: false,
    enableLogFileValidation: true,
    advancedEventSelectors: [{
        name: 'TenantBackupObjects',
        fieldSelectors: [
            { field: 'eventCategory', equalTo: ['Data'] },
            { field: 'resources.type', equalTo: ['AWS::S3::Object'] },
            { field: 'resources.ARN', startsWith: [`arn:aws:s3:::${sourceBucketName}/`] }
        ]
    }]
});
trail.node.addDependency(destination.policy);

app.synth();
