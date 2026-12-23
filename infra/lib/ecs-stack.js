const cdk = require('aws-cdk-lib');
const ec2 = require('aws-cdk-lib/aws-ec2');
const ecr = require('aws-cdk-lib/aws-ecr');
const ecs = require('aws-cdk-lib/aws-ecs');
const elbv2 = require('aws-cdk-lib/aws-elasticloadbalancingv2');
const iam = require('aws-cdk-lib/aws-iam');
const logs = require('aws-cdk-lib/aws-logs');
const s3 = require('aws-cdk-lib/aws-s3');
const secretsmanager = require('aws-cdk-lib/aws-secretsmanager');

const REGION = 'us-east-2';
const APP_PORT = 3000;
const HEALTH_PATH = '/api/health';
const CLOUDFLARED_VERSION = '2026.11.2';
const CLOUDFLARED_METRICS = '127.0.0.1:20241';

function requireContext(app, key) {
    const value = app.node.tryGetContext(key);
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`EcsStack requiere el contexto CDK "${key}" (-c ${key}=...).`);
    }
    return value.trim();
}

class EcsStack extends cdk.Stack {
    constructor(scope, id, props = {}) {
        super(scope, id, props);

        if (this.region !== REGION) {
            throw new Error(`EcsStack requiere la región ${REGION}.`);
        }

        const app = this.node.root;
        const imageTag = requireContext(app, 'imageTag');
        const appSecretArn = requireContext(app, 'appSecretArn');
        const rdsMasterSecretArn = requireContext(app, 'rdsMasterSecretArn');
        const tenantHostSuffix = requireContext(app, 'tenantHostSuffix');
        const allowedOrigins = requireContext(app, 'allowedOrigins');
        const disableDevAlb = app.node.tryGetContext('disableDevAlb') === 'true';
        const cloudflaredTokenArn = app.node.tryGetContext('cloudflaredTokenSecretArn');
        if (disableDevAlb && !cloudflaredTokenArn) {
            throw new Error('Desactivar el ALB requiere el secreto del túnel de Cloudflare.');
        }
        const backupBucketContext = app.node.tryGetContext('backupBucketName');
        const backupBucketName = backupBucketContext === undefined ? undefined : requireContext(app, 'backupBucketName');
        if (imageTag === 'latest') {
            throw new Error('EcsStack requiere un imageTag distinto de "latest".');
        }

        const { vpc } = props;
        const applicationSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(
            this, 'ApplicationSecurityGroup', props.applicationSecurityGroup.securityGroupId,
            { mutable: false }
        );
        const publicSubnets = { subnetType: ec2.SubnetType.PUBLIC };

        const repository = ecr.Repository.fromRepositoryName(this, 'Repository', 'programa-cajas');
        const appSecret = secretsmanager.Secret.fromSecretCompleteArn(this, 'AppSecret', appSecretArn);
        const rdsMasterSecret = secretsmanager.Secret.fromSecretCompleteArn(
            this, 'RdsMasterSecret', rdsMasterSecretArn
        );
        const logGroup = new logs.LogGroup(this, 'AppLogs', {
            logGroupName: '/ecs/programa-cajas-dev',
            retention: logs.RetentionDays.TWO_WEEKS,
            removalPolicy: cdk.RemovalPolicy.DESTROY
        });
        const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
        const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
            cpu: 256,
            memoryLimitMiB: 512,
            runtimePlatform: {
                operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
                cpuArchitecture: ecs.CpuArchitecture.X86_64
            }
        });
        const tenantSecretPrefix = new cdk.CfnParameter(this, 'TenantSecretPrefix', {
            type: 'String',
            description: 'Prefijo confirmado de los secretos de tenant, sin la barra final.',
            allowedPattern: '[A-Za-z0-9_+=.@-]+(/[A-Za-z0-9_+=.@-]+)*'
        });
        cdk.Validations.of(this).acknowledge({
            id: 'CloudFormation-Validate::W2509',
            reason: 'TenantSecretPrefix contiene un prefijo de nombres de Secrets Manager para IAM.'
        });
        const tenantSecretPolicy = (resourceName) => new iam.PolicyStatement({
            actions: ['secretsmanager:GetSecretValue'],
            conditions: {
                StringEqualsIfExists: { 'secretsmanager:VersionStage': 'AWSCURRENT' },
                Null: { 'secretsmanager:VersionId': 'true' }
            },
            resources: [this.formatArn({
                service: 'secretsmanager',
                resource: 'secret',
                resourceName,
                arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME
            })]
        });
        const tenantSecrets = tenantSecretPolicy(`${tenantSecretPrefix.valueAsString}/*`);
        taskDefinition.addToTaskRolePolicy(tenantSecrets);
        const image = ecs.ContainerImage.fromEcrRepository(repository, imageTag);
        // La imagen de mantenimiento se activa por separado de la aplicación publicada.
        const recoveryTag = app.node.tryGetContext('recoveryImageTag');
        if (recoveryTag !== undefined && (!backupBucketName ||
            !/^(?:restore-[0-9]+\.[0-9]+\.[0-9]+-r[1-9]\d*|v\d+\.\d+\.\d+)$/.test(recoveryTag))) {
            throw new Error('recoveryImageTag requiere una etiqueta de recuperación y backupBucketName.');
        }
        const maintenanceImage = recoveryTag ? ecs.ContainerImage.fromEcrRepository(repository, recoveryTag) : image;
        const controlDatabase = ecs.Secret.fromSecretsManager(appSecret, 'CONTROL_DATABASE_URL');

        // Tarea puntual para aplicar el esquema común a los negocios registrados.
        // Las credenciales maestras solo se inyectan en esta tarea, nunca en el servicio web.
        const migrationTask = new ecs.FargateTaskDefinition(this, 'TenantMigrationTask', {
            cpu: 512,
            memoryLimitMiB: 1024,
            runtimePlatform: {
                operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
                cpuArchitecture: ecs.CpuArchitecture.X86_64
            }
        });
        migrationTask.addToTaskRolePolicy(tenantSecrets);
        // ECS obtiene los secretos al iniciar el contenedor con el execution role.
        appSecret.grantRead(migrationTask.obtainExecutionRole());
        rdsMasterSecret.grantRead(migrationTask.obtainExecutionRole());
        migrationTask.addContainer('App', {
            image: maintenanceImage,
            command: ['node', 'scripts/migrate-registered-tenants.js'],
            environment: {
                NODE_ENV: 'production',
                AWS_REGION: REGION,
                TENANT_SECRETS_PROVIDER: 'aws',
                PG_SSL: 'true',
                PG_POOL_MAX: '1',
                RDS_MASTER_PORT: '5432'
            },
            secrets: {
                CONTROL_DATABASE_URL: controlDatabase,
                DEVELOPER_PASSWORD: ecs.Secret.fromSecretsManager(appSecret, 'DEVELOPER_PASSWORD'),
                SMTP_ENCRYPTION_KEY: ecs.Secret.fromSecretsManager(appSecret, 'SMTP_ENCRYPTION_KEY'),
                RDS_MASTER_HOST: ecs.Secret.fromSecretsManager(rdsMasterSecret, 'host'),
                RDS_MASTER_USERNAME: ecs.Secret.fromSecretsManager(rdsMasterSecret, 'username'),
                RDS_MASTER_PASSWORD: ecs.Secret.fromSecretsManager(rdsMasterSecret, 'password')
            },
            logging: ecs.LogDriver.awsLogs({ logGroup, streamPrefix: 'app' })
        });
        new cdk.CfnOutput(this, 'MigrationTaskDefinitionArn', {
            value: migrationTask.taskDefinitionArn
        });

        if (backupBucketName) {
            const backupBucket = s3.Bucket.fromBucketName(this, 'BackupBucket', backupBucketName);
            const restoreAdmin = secretsmanager.Secret.fromSecretNameV2(
                this, 'RestoreAdminSecret', 'programa-cajas/dev/restore-admin'
            );
            const restorePair = app.node.tryGetContext('restorePair') ?? 'actual';
            if (!['actual', 'historica'].includes(restorePair)) {
                throw new Error('restorePair debe ser actual o historica.');
            }
            if (app.node.tryGetContext('restoreProbeSecretName') !== undefined) {
                throw new Error('Sustituye restoreProbeSecretName por restorePair para acotar los permisos.');
            }
            const [probe, cafeteriaRef] = restorePair === 'actual'
                ? ['tresaromas', 'cafeteria-local-20261216'] : ['verificacion-rds', 'cafeteria'];
            // La versión web v3.13.3 solo incluye el restaurador v9/v10.
            const restoreImage = !recoveryTag && imageTag === 'v3.13.3'
                ? ecs.ContainerImage.fromEcrRepository(repository, 'restore-3.13.3-1bf13a491f4e') : maintenanceImage;

            const addBackupTask = (id, output, script, secrets, taskImage = maintenanceImage, roles = {}) => {
                const task = new ecs.FargateTaskDefinition(this, id, {
                    ...roles,
                    cpu: 512,
                    memoryLimitMiB: 1024
                });
                task.addContainer('App', {
                    image: taskImage,
                    command: ['node', script],
                    environment: {
                        NODE_ENV: 'production',
                        AWS_REGION: REGION,
                        TENANT_SECRETS_PROVIDER: 'aws',
                        PG_SSL: 'true',
                        PG_POOL_MAX: '1',
                        BACKUP_S3_BUCKET: backupBucketName
                    },
                    secrets: { CONTROL_DATABASE_URL: controlDatabase, ...secrets },
                    logging: ecs.LogDriver.awsLogs({ logGroup, streamPrefix: 'app' })
                });
                new cdk.CfnOutput(this, output, { value: task.taskDefinitionArn });
                return task;
            };
            const backupTask = addBackupTask('BackupTask', 'BackupTaskDefinitionArn', 'scripts/backup-postgres.js', {
                RDS_MASTER_HOST: ecs.Secret.fromSecretsManager(rdsMasterSecret, 'host'),
                RDS_MASTER_USERNAME: ecs.Secret.fromSecretsManager(rdsMasterSecret, 'username'),
                RDS_MASTER_PASSWORD: ecs.Secret.fromSecretsManager(rdsMasterSecret, 'password')
            });
            rdsMasterSecret.grantRead(backupTask.obtainExecutionRole());
            backupTask.addToTaskRolePolicy(tenantSecretPolicy(`${tenantSecretPrefix.valueAsString}/*`));
            backupTask.addToTaskRolePolicy(new iam.PolicyStatement({
                actions: ['s3:PutObject'],
                resources: [backupBucket.arnForObjects('*/caja-backup-*.dump')],
                conditions: { StringEquals: { 's3:x-amz-server-side-encryption': 'AES256' } }
            }));
            const restoreTask = addBackupTask('RestoreTask', 'RestoreTaskDefinitionArn', 'scripts/restore-postgres.js', {
                RESTORE_DATABASE_URL: ecs.Secret.fromSecretsManager(restoreAdmin, 'connectionString')
            }, restoreImage);
            for (const ref of [probe, cafeteriaRef]) {
                restoreTask.addToTaskRolePolicy(tenantSecretPolicy(`${tenantSecretPrefix.valueAsString}/${ref}-??????`));
            }
            restoreTask.addToTaskRolePolicy(new iam.PolicyStatement({
                actions: ['s3:GetObjectVersion'],
                resources: [
                    backupBucket.arnForObjects('cafeteria/caja-backup-cafeteria-*.dump'),
                    backupBucket.arnForObjects(`${probe}/caja-backup-${probe}-*.dump`)
                ]
            }));
            if (recoveryTag) {
                const taskRole = new iam.Role(this, 'ControlRecoveryRole', {
                    assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', {
                        conditions: {
                            StringEquals: { 'aws:SourceAccount': this.account },
                            ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'ecs', resource: '*' }) }
                        }
                    })
                });
                const resources = [backupBucket.arnForObjects('control_plane/control-*.dump')];
                taskRole.addToPolicy(new iam.PolicyStatement({
                    actions: ['s3:PutObject'], resources,
                    conditions: { StringEquals: { 's3:x-amz-server-side-encryption': 'AES256' } }
                }));
                taskRole.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetObjectVersion'], resources }));
                addBackupTask('ControlRecoveryTask', 'ControlRecoveryTaskDefinitionArn', 'scripts/control-recovery.js', {
                    RESTORE_DATABASE_URL: ecs.Secret.fromSecretsManager(restoreAdmin, 'connectionString')
                }, maintenanceImage, { taskRole, executionRole: restoreTask.obtainExecutionRole() });
            }
        }

        const container = taskDefinition.addContainer('App', {
            image,
            essential: true,
            portMappings: [{ containerPort: APP_PORT }],
            stopTimeout: cdk.Duration.seconds(30),
            linuxParameters: new ecs.LinuxParameters(this, 'LinuxParameters', {
                initProcessEnabled: true
            }),
            environment: {
                NODE_ENV: 'production',
                PORT: String(APP_PORT),
                HOSTNAME: '0.0.0.0',
                TENANCY_MODE: 'AWS_MULTI_TENANT',
                TENANT_SECRETS_PROVIDER: 'aws',
                AWS_REGION: REGION,
                PG_SSL: 'true',
                PG_POOL_MAX: '3',
                TRUST_PROXY: 'true',
                TENANT_HOST_SUFFIX: tenantHostSuffix,
                ALLOWED_ORIGINS: allowedOrigins
            },
            secrets: {
                SESSION_SECRET: ecs.Secret.fromSecretsManager(appSecret, 'SESSION_SECRET'),
                DEVELOPER_PASSWORD: ecs.Secret.fromSecretsManager(appSecret, 'DEVELOPER_PASSWORD'),
                SMTP_ENCRYPTION_KEY: ecs.Secret.fromSecretsManager(appSecret, 'SMTP_ENCRYPTION_KEY'),
                CONTROL_DATABASE_URL: controlDatabase,
                NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: ecs.Secret.fromSecretsManager(appSecret, 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY')
            },
            logging: ecs.LogDriver.awsLogs({ logGroup, streamPrefix: 'app' }),
            healthCheck: {
                command: [
                    'CMD', 'node', '-e',
                    `fetch('http://127.0.0.1:${APP_PORT}${HEALTH_PATH}').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))`
                ],
                interval: cdk.Duration.seconds(30),
                timeout: cdk.Duration.seconds(5),
                retries: 3,
                startPeriod: cdk.Duration.seconds(60)
            }
        });

        if (cloudflaredTokenArn !== undefined) {
            const tokenSecretArn = requireContext(app, 'cloudflaredTokenSecretArn');
            if (!/^arn:aws:secretsmanager:us-east-2:\d{12}:secret:[\w/+=.@-]+-[A-Za-z0-9]{6}$/.test(tokenSecretArn)) {
                throw new Error('cloudflaredTokenSecretArn debe ser el ARN completo de un secreto en us-east-2.');
            }
            const tokenSecret = secretsmanager.Secret.fromSecretCompleteArn(this, 'CloudflaredTokenSecret', tokenSecretArn);
            const cloudflared = taskDefinition.addContainer('Cloudflared', {
                image: ecs.ContainerImage.fromRegistry(`cloudflare/cloudflared:${CLOUDFLARED_VERSION}`),
                essential: true,
                command: ['tunnel', '--no-autoupdate', '--metrics', CLOUDFLARED_METRICS, 'run'],
                secrets: {
                    TUNNEL_TOKEN: ecs.Secret.fromSecretsManager(tokenSecret)
                },
                logging: ecs.LogDriver.awsLogs({ logGroup, streamPrefix: 'cloudflared' }),
                memoryReservationMiB: 128,
                healthCheck: {
                    command: ['CMD', 'cloudflared', 'tunnel', '--metrics', CLOUDFLARED_METRICS, 'ready'],
                    interval: cdk.Duration.seconds(30),
                    timeout: cdk.Duration.seconds(5),
                    retries: 3,
                    startPeriod: cdk.Duration.seconds(60)
                }
            });
            cloudflared.addContainerDependencies({ container, condition: ecs.ContainerDependencyCondition.HEALTHY });
        }

        const service = new ecs.FargateService(this, 'Service', {
            cluster,
            taskDefinition,
            desiredCount: 1,
            vpcSubnets: publicSubnets,
            assignPublicIp: true,
            securityGroups: [applicationSecurityGroup],
            platformVersion: ecs.FargatePlatformVersion.VERSION1_4,
            circuitBreaker: { rollback: true },
            minHealthyPercent: 100,
            maxHealthyPercent: 200,
            healthCheckGracePeriod: cdk.Duration.seconds(60)
        });

        if (disableDevAlb) {
            // CloudFormation necesita un arreglo vacío para retirar el target group del servicio.
            service.node.defaultChild.loadBalancers = [];
        } else {
            const loadBalancerSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(
                this, 'LoadBalancerSecurityGroup', props.loadBalancerSecurityGroup.securityGroupId,
                { mutable: false }
            );
            const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
                vpc,
                vpcSubnets: publicSubnets,
                internetFacing: true,
                securityGroup: loadBalancerSecurityGroup
            });
            const listener = alb.addListener('Http', {
                port: 80,
                protocol: elbv2.ApplicationProtocol.HTTP,
                open: false
            });
            listener.addTargets('AppTargets', {
                port: APP_PORT,
                protocol: elbv2.ApplicationProtocol.HTTP,
                targetType: elbv2.TargetType.IP,
                targets: [service.loadBalancerTarget({ containerName: container.containerName, containerPort: APP_PORT })],
                healthCheck: { path: HEALTH_PATH, healthyHttpCodes: '200' },
                deregistrationDelay: cdk.Duration.seconds(30)
            });
            new cdk.CfnOutput(this, 'AlbDnsName', { value: alb.loadBalancerDnsName });
        }

        new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
        new cdk.CfnOutput(this, 'ServiceName', { value: service.serviceName });
        new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
    }
}

module.exports = { EcsStack };
