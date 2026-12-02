
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import { VanguardComputeStack } from '../lib/stacks/compute-stack';
import { VanguardObservabilityStack } from '../lib/stacks/observability-stack';
import { VanguardStorageStack } from '../lib/stacks/storage-stack';

function synthesizeAllStacks() {
  const app = new cdk.App();

  const storageStack = new VanguardStorageStack(app, 'TestStorageStack', {
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const computeStack = new VanguardComputeStack(app, 'TestComputeStack', {
    backupBucket: storageStack.backupBucket,
  });

  const observabilityStack = new VanguardObservabilityStack(app, 'TestObservabilityStack', {
    ec2Instance: computeStack.instance,
    incidentsTable: storageStack.incidentsTable,
    appLogGroup: computeStack.appLogGroup,
  });

  return {
    storageTemplate: Template.fromStack(storageStack),
    computeTemplate: Template.fromStack(computeStack),
    observabilityTemplate: Template.fromStack(observabilityStack),
  };
}

describe('Vanguard Ops AWS CDK Infrastructure', () => {
  const { storageTemplate, computeTemplate, observabilityTemplate } = synthesizeAllStacks();

  describe('S3 Backup Storage Security', () => {
    test('provisions private, encrypted, versioned S3 bucket with lifecycle rules', () => {
      storageTemplate.resourceCountIs('AWS::S3::Bucket', 1);
      storageTemplate.hasResourceProperties('AWS::S3::Bucket', {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              ServerSideEncryptionByDefault: {
                SSEAlgorithm: 'AES256',
              },
            },
          ],
        },
        VersioningConfiguration: {
          Status: 'Enabled',
        },
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Id: 'TransitionBackupsToIA',
              Prefix: 'backups/',
              Status: 'Enabled',
              Transitions: [
                {
                  StorageClass: 'STANDARD_IA',
                  TransitionInDays: 30,
                },
              ],
              NoncurrentVersionExpiration: {
                NoncurrentDays: 90,
              },
            }),
          ]),
        },
      });
    });

    test('enforces TLS via Deny aws:SecureTransport=false bucket policy', () => {
      storageTemplate.hasResourceProperties('AWS::S3::BucketPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Deny',
              Condition: {
                Bool: {
                  'aws:SecureTransport': 'false',
                },
              },
            }),
          ]),
        },
      });
    });
  });

  describe('DynamoDB Operational Incident Records', () => {
    test('configures composite key, on-demand billing, PITR, TTL, SSE, and status GSI', () => {
      storageTemplate.resourceCountIs('AWS::DynamoDB::Table', 1);
      storageTemplate.hasResourceProperties('AWS::DynamoDB::Table', {
        KeySchema: [
          { AttributeName: 'incidentId', KeyType: 'HASH' },
          { AttributeName: 'recordedAt', KeyType: 'RANGE' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: {
          PointInTimeRecoveryEnabled: true,
        },
        TimeToLiveSpecification: {
          AttributeName: 'expiresAt',
          Enabled: true,
        },
        SSESpecification: {
          SSEEnabled: true,
        },
        GlobalSecondaryIndexes: [
          Match.objectLike({
            IndexName: 'status-recordedAt-index',
            KeySchema: [
              { AttributeName: 'status', KeyType: 'HASH' },
              { AttributeName: 'recordedAt', KeyType: 'RANGE' },
            ],
            Projection: {
              ProjectionType: 'ALL',
            },
          }),
        ],
      });
    });
    test('retains S3 backup bucket and DynamoDB table by default for disaster-data safety', () => {
      const defaultApp = new cdk.App();
      const defaultStorage = new VanguardStorageStack(defaultApp, 'DefaultStorageStack');
      const defaultStorageTemplate = Template.fromStack(defaultStorage);

      defaultStorageTemplate.hasResource('AWS::S3::Bucket', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
      });
      defaultStorageTemplate.hasResource('AWS::DynamoDB::Table', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
      });
    });
  });

  describe('EC2 Compute, VPC, and CloudWatch App LogGroup', () => {
    test('creates lookup-free public VPC (10.40.0.0/16, 2 AZs, IGW, zero NAT gateways)', () => {
      computeTemplate.resourceCountIs('AWS::EC2::VPC', 1);
      computeTemplate.hasResourceProperties('AWS::EC2::VPC', {
        CidrBlock: '10.40.0.0/16',
        EnableDnsHostnames: true,
        EnableDnsSupport: true,
      });

      computeTemplate.resourceCountIs('AWS::EC2::Subnet', 2);
      computeTemplate.allResourcesProperties('AWS::EC2::Subnet', {
        MapPublicIpOnLaunch: true,
      });
      computeTemplate.hasResourceProperties('AWS::EC2::Subnet', {
        CidrBlock: '10.40.0.0/24',
      });
      computeTemplate.hasResourceProperties('AWS::EC2::Subnet', {
        CidrBlock: '10.40.1.0/24',
      });

      computeTemplate.resourceCountIs('AWS::EC2::InternetGateway', 1);
      computeTemplate.resourceCountIs('AWS::EC2::VPCGatewayAttachment', 1);
      computeTemplate.hasResourceProperties('AWS::EC2::Route', {
        DestinationCidrBlock: '0.0.0.0/0',
        GatewayId: Match.anyValue(),
      });
      computeTemplate.resourceCountIs('AWS::EC2::NatGateway', 0);
    });

    // UPDATED TEST: Port 80 is public, but ports 5000 and 22 are not.
    test('creates secure HTTP security group without public app port or SSH', () => {
      // Public HTTP access on port 80 is allowed.
      computeTemplate.hasResourceProperties('AWS::EC2::SecurityGroup', {
        SecurityGroupIngress: Match.arrayWith([
          Match.objectLike({
            FromPort: 80,
            ToPort: 80,
            IpProtocol: 'tcp',
            CidrIp: '0.0.0.0/0',
          }),
        ]),
      });

      // Public access to application port 5000 is not allowed.
      computeTemplate.hasResourceProperties('AWS::EC2::SecurityGroup', {
        SecurityGroupIngress: Match.not(
          Match.arrayWith([
            Match.objectLike({
              FromPort: 5000,
              ToPort: 5000,
            }),
          ]),
        ),
      });

      // Public SSH access on port 22 is not allowed by default.
      computeTemplate.hasResourceProperties('AWS::EC2::SecurityGroup', {
        SecurityGroupIngress: Match.not(
          Match.arrayWith([
            Match.objectLike({
              FromPort: 22,
              ToPort: 22,
            }),
          ]),
        ),
      });
    });

    test('allows optional SSH only when allowedSshCidr is explicitly provided', () => {
      const sshApp = new cdk.App();
      const sshStorage = new VanguardStorageStack(sshApp, 'SshTestStorageStack');
      const sshCompute = new VanguardComputeStack(sshApp, 'SshTestComputeStack', {
        backupBucket: sshStorage.backupBucket,
        allowedSshCidr: '203.0.113.10/32',
      });
      const sshTemplate = Template.fromStack(sshCompute);

      sshTemplate.hasResourceProperties('AWS::EC2::SecurityGroup', {
        SecurityGroupIngress: Match.arrayWith([
          Match.objectLike({
            FromPort: 22,
            ToPort: 22,
            IpProtocol: 'tcp',
            CidrIp: '203.0.113.10/32',
          }),
        ]),
      });
    });

    test('provisions t3.micro EC2 host with AL2023, IMDSv2 enforced, and encrypted GP3 root volume', () => {
      computeTemplate.resourceCountIs('AWS::EC2::Instance', 1);
      computeTemplate.hasResourceProperties('AWS::EC2::Instance', {
        InstanceType: 't3.micro',
        ImageId: Match.anyValue(),
        BlockDeviceMappings: [
          {
            DeviceName: '/dev/xvda',
            Ebs: {
              DeleteOnTermination: true,
              Encrypted: true,
              VolumeSize: 20,
              VolumeType: 'gp3',
            },
          },
        ],
      });
      computeTemplate.hasResourceProperties('AWS::EC2::LaunchTemplate', {
        LaunchTemplateData: {
          MetadataOptions: {
            HttpTokens: 'required',
          },
        },
      });
    });

    test('configures User Data for Docker, Nginx reverse proxy, SQLite backup, and CloudWatch Agent without secrets', () => {
      const instances = computeTemplate.findResources('AWS::EC2::Instance');
      const instanceLogicalId = Object.keys(instances)[0];
      const userDataStr = JSON.stringify(instances[instanceLogicalId].Properties.UserData);

      expect(userDataStr).toContain('docker');
      expect(userDataStr).toContain('nginx');
      expect(userDataStr).toContain('proxy_pass http://127.0.0.1:5000');
      expect(userDataStr).toContain('error_page 502 =503 /_vanguard_unavailable');
      expect(userDataStr).toContain('return 503');
      expect(userDataStr).toContain('amazon-cloudwatch-agent');
      expect(userDataStr).toContain('amazon-cloudwatch-agent-ctl');
      expect(userDataStr).toContain('awscli-2');
      expect(userDataStr).toContain('aws --version');
      expect(userDataStr).not.toMatch(/\bawscli\b(?!-2)/);
      expect(userDataStr).toContain('/opt/vanguard-ops/bootstrap-container.sh');
      expect(userDataStr).toContain('vanguard-ops-bootstrap.service');
      expect(userDataStr).toContain('/vanguard-ops/prod/jwt-secret');
      expect(userDataStr).toContain('--with-decryption');
      expect(userDataStr).toContain('--env-file /opt/vanguard-ops/app.env');
      expect(userDataStr).toContain('/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json');
      expect(userDataStr).toContain('VanguardOps/Application');
      expect(userDataStr).toContain('CONTAINER_NAME=\\"vanguard-ops\\"');
      expect(userDataStr).toContain('{{.State.Running}}');
      expect(userDataStr).toContain('test -f \\"$DB_PATH\\"');
      expect(userDataStr).toContain('/app/data/vanguard_ops.sqlite');
      expect(userDataStr).toContain('/backups/vanguard_ops_');
      expect(userDataStr).toContain('Local backup preserved at $BACKUP_FILE');
      expect(userDataStr).toContain('aaryashendaware/relief-management:latest');
      expect(userDataStr).not.toContain('riyashah3006/relief-management');

      // Verify container bootstrap runs before starting Nginx so first boot avoids 502 responses.
      const bootstrapIndex = userDataStr.indexOf('/opt/vanguard-ops/bootstrap-container.sh >> /var/log/vanguard-ops-bootstrap.log');
      const nginxStartIndex = userDataStr.indexOf('systemctl enable --now nginx');
      expect(bootstrapIndex).toBeGreaterThan(-1);
      expect(nginxStartIndex).toBeGreaterThan(bootstrapIndex);

      const composePath = path.resolve(__dirname, '../../../docker-compose.yml');
      const composeContent = fs.readFileSync(composePath, 'utf8');
      expect(composeContent).toMatch(/container_name:\s*vanguard-ops/);
      expect(composeContent).toMatch(/DATA_DIR:\s*\/app\/data/);
      expect(composeContent).toMatch(/relief_database:\/app\/data/);
      expect(composeContent).toMatch(/name:\s*vanguard_relief_data/);

      // Ensure no hardcoded secrets appear in User Data (JWT_SECRET is only fetched dynamically from SSM).
      expect(userDataStr).not.toMatch(/JWT_SECRET\s*=\s*['"]?[A-Za-z0-9!@#$%^&*_+-]{6,}/);
      expect(userDataStr).not.toContain('mySuperSecretKey');
      expect(userDataStr).not.toContain('development-only-secret');
      expect(userDataStr).not.toContain('DOCKER_PASSWORD');
    });

    test('provisions CloudWatch application log group with 30-day retention', () => {
      computeTemplate.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/vanguard-ops/application',
        RetentionInDays: 30,
      });
    });

    test('exports all required compute stack outputs using resource attributes', () => {
      const outputs = computeTemplate.toJSON().Outputs ?? {};

      expect(outputs).toHaveProperty('Ec2InstanceId');
      expect(outputs).toHaveProperty('Ec2PublicIp');
      expect(outputs).toHaveProperty('Ec2PublicDns');
      expect(outputs).toHaveProperty('AppLogGroupName');
      expect(outputs).toHaveProperty('VpcId');
      expect(outputs).toHaveProperty('SecurityGroupId');

      computeTemplate.hasOutput('Ec2InstanceId', { Value: { Ref: Match.anyValue() } });
      computeTemplate.hasOutput('Ec2PublicIp', {
        Value: { 'Fn::GetAtt': [Match.anyValue(), 'PublicIp'] },
      });
      computeTemplate.hasOutput('Ec2PublicDns', {
        Value: { 'Fn::GetAtt': [Match.anyValue(), 'PublicDnsName'] },
      });
      computeTemplate.hasOutput('AppLogGroupName', { Value: { Ref: Match.anyValue() } });
      computeTemplate.hasOutput('VpcId', { Value: { Ref: Match.anyValue() } });
      computeTemplate.hasOutput('SecurityGroupId', {
        Value: { 'Fn::GetAtt': [Match.anyValue(), 'GroupId'] },
      });
    });
  });

  describe('IAM Least-Privilege Roles and Policies', () => {
    test('never creates static IAM users or permanent IAM access keys', () => {
      for (const tpl of [storageTemplate, computeTemplate, observabilityTemplate]) {
        tpl.resourceCountIs('AWS::IAM::User', 0);
        tpl.resourceCountIs('AWS::IAM::AccessKey', 0);
      }
    });

    test('configures EC2 IAM role trust policy, SSM managed policy, and scoped S3/CloudWatch permissions', () => {
      computeTemplate.hasResourceProperties('AWS::IAM::Role', {
        AssumeRolePolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: 'sts:AssumeRole',
              Effect: 'Allow',
              Principal: { Service: 'ec2.amazonaws.com' },
            }),
          ]),
        },
        ManagedPolicyArns: Match.arrayWith([
          Match.objectLike({
            'Fn::Join': Match.arrayWith([
              Match.arrayWith([Match.stringLikeRegexp('AmazonSSMManagedInstanceCore')]),
            ]),
          }),
        ]),
      });

      computeTemplate.resourceCountIs('AWS::IAM::InstanceProfile', 1);

      computeTemplate.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: Match.arrayWith(['s3:PutObject', 's3:Abort*']),
              Resource: {
                'Fn::Join': [
                  '',
                  [
                    Match.anyValue(),
                    '/backups/*',
                  ],
                ],
              },
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: 'logs:DescribeLogStreams',
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: 'cloudwatch:PutMetricData',
              Condition: {
                StringEquals: {
                  'cloudwatch:namespace': 'VanguardOps/Application',
                },
              },
            }),
            Match.objectLike({
              Sid: 'ReadJwtSecretSsmParameter',
              Effect: 'Allow',
              Action: 'ssm:GetParameter',
              Resource: {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':ssm:',
                    { Ref: 'AWS::Region' },
                    ':',
                    { Ref: 'AWS::AccountId' },
                    ':parameter/vanguard-ops/prod/jwt-secret',
                  ],
                ],
              },
            }),
            Match.objectLike({
              Sid: 'DecryptJwtSecretSsmParameter',
              Effect: 'Allow',
              Action: 'kms:Decrypt',
              Resource: {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':kms:',
                    { Ref: 'AWS::Region' },
                    ':',
                    { Ref: 'AWS::AccountId' },
                    ':key/*',
                  ],
                ],
              },
              Condition: {
                StringEquals: {
                  'kms:ViaService': {
                    'Fn::Join': ['', ['ssm.', { Ref: 'AWS::Region' }, '.amazonaws.com']],
                  },
                  'kms:EncryptionContext:PARAMETER_ARN': {
                    'Fn::Join': [
                      '',
                      [
                        'arn:',
                        { Ref: 'AWS::Partition' },
                        ':ssm:',
                        { Ref: 'AWS::Region' },
                        ':',
                        { Ref: 'AWS::AccountId' },
                        ':parameter/vanguard-ops/prod/jwt-secret',
                      ],
                    ],
                  },
                },
              },
            }),
          ]),
        },
      });
    });

    test('scopes EC2 KMS decryption permission to an explicit jwtSecretKmsKey when provided', () => {
      const kmsApp = new cdk.App();
      const kmsStorage = new VanguardStorageStack(kmsApp, 'KmsTestStorageStack');
      const customKey = new kms.Key(kmsStorage, 'JwtSecretCmk');
      const kmsCompute = new VanguardComputeStack(kmsApp, 'KmsTestComputeStack', {
        backupBucket: kmsStorage.backupBucket,
        jwtSecretKmsKey: customKey,
      });
      const kmsComputeTemplate = Template.fromStack(kmsCompute);

      kmsComputeTemplate.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Sid: 'DecryptJwtSecretSsmParameter',
              Effect: 'Allow',
              Action: 'kms:Decrypt',
              Resource: {
                'Fn::ImportValue': Match.stringLikeRegexp('JwtSecretCmk'),
              },
              Condition: {
                StringEquals: {
                  'kms:ViaService': {
                    'Fn::Join': ['', ['ssm.', { Ref: 'AWS::Region' }, '.amazonaws.com']],
                  },
                  'kms:EncryptionContext:PARAMETER_ARN': {
                    'Fn::Join': [
                      '',
                      [
                        'arn:',
                        { Ref: 'AWS::Partition' },
                        ':ssm:',
                        { Ref: 'AWS::Region' },
                        ':',
                        { Ref: 'AWS::AccountId' },
                        ':parameter/vanguard-ops/prod/jwt-secret',
                      ],
                    ],
                  },
                },
              },
            }),
          ]),
        },
      });
    });

    test('configures Lambda execution role with scoped DynamoDB, SNS, and LogGroup permissions', () => {
      observabilityTemplate.hasResourceProperties('AWS::IAM::Role', {
        AssumeRolePolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: 'sts:AssumeRole',
              Effect: 'Allow',
              Principal: { Service: 'lambda.amazonaws.com' },
            }),
          ]),
        },
        ManagedPolicyArns: Match.absent(),
      });

      observabilityTemplate.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              Resource: {
                'Fn::GetAtt': [Match.stringLikeRegexp('IncidentHandlerLogGroup'), 'Arn'],
              },
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: Match.arrayWith(['dynamodb:BatchGetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']),
              Resource: [
                {
                  'Fn::ImportValue': Match.stringLikeRegexp('OperationalIncidentsTable'),
                },
                {
                  'Fn::Join': [
                    '',
                    [
                      {
                        'Fn::ImportValue': Match.stringLikeRegexp('OperationalIncidentsTable'),
                      },
                      '/index/*',
                    ],
                  ],
                },
              ],
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: 'sns:Publish',
              Resource: {
                Ref: Match.stringLikeRegexp('OperationalAlertsTopic'),
              },
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
              Resource: {
                'Fn::GetAtt': [Match.stringLikeRegexp('OperationalAlertsKey'), 'Arn'],
              },
            }),
          ]),
        },
      });
    });
  });

  describe('CloudWatch, SNS, Lambda, and EventBridge Automation', () => {
    test('provisions customer-managed KMS key and encrypted SNS topic allowing CloudWatch Alarm publishing over TLS', () => {
      observabilityTemplate.resourceCountIs('AWS::KMS::Key', 1);
      observabilityTemplate.hasResource('AWS::KMS::Key', {
        DeletionPolicy: 'Delete',
        UpdateReplacePolicy: 'Delete',
        Properties: {
          EnableKeyRotation: true,
          PendingWindowInDays: 7,
          KeyPolicy: {
            Statement: Match.arrayWith([
              Match.objectLike({
                Sid: 'AllowCloudWatchAlarmsKmsUsage',
                Effect: 'Allow',
                Principal: { Service: 'cloudwatch.amazonaws.com' },
                Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                Resource: '*',
                Condition: {
                  StringEquals: {
                    'aws:SourceAccount': { Ref: 'AWS::AccountId' },
                  },
                  ArnLike: {
                    'aws:SourceArn': {
                      'Fn::Join': [
                        '',
                        ['arn:', { Ref: 'AWS::Partition' }, ':cloudwatch:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':alarm:*'],
                      ],
                    },
                  },
                },
              }),
            ]),
          },
        },
      });

      observabilityTemplate.resourceCountIs('AWS::SNS::Topic', 1);
      observabilityTemplate.hasResourceProperties('AWS::SNS::Topic', {
        DisplayName: 'Vanguard Ops Cloud Operational Alerts',
        KmsMasterKeyId: {
          'Fn::GetAtt': [Match.stringLikeRegexp('OperationalAlertsKey'), 'Arn'],
        },
      });
      observabilityTemplate.hasResourceProperties('AWS::SNS::TopicPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Sid: 'DenyInsecureTransport',
              Effect: 'Deny',
              Action: 'sns:Publish',
              Condition: {
                Bool: {
                  'aws:SecureTransport': 'false',
                },
              },
            }),
            Match.objectLike({
              Sid: 'AllowCloudWatchAlarmsPublish',
              Effect: 'Allow',
              Principal: { Service: 'cloudwatch.amazonaws.com' },
              Action: 'sns:Publish',
              Resource: {
                Ref: Match.stringLikeRegexp('OperationalAlertsTopic'),
              },
              Condition: {
                StringEquals: {
                  'aws:SourceAccount': { Ref: 'AWS::AccountId' },
                },
                ArnLike: {
                  'aws:SourceArn': {
                    'Fn::GetAtt': [Match.stringLikeRegexp('Ec2HighCpuAlarm'), 'Arn'],
                  },
                },
              },
            }),
          ]),
        },
      });
    });

    test('provisions Node.js 22 incident handler Lambda with DynamoDB and SNS env vars', () => {
      observabilityTemplate.resourceCountIs('AWS::Lambda::Function', 1);
      observabilityTemplate.hasResourceProperties('AWS::Lambda::Function', {
        Runtime: 'nodejs22.x',
        Handler: 'incident-handler.handler',
        Timeout: 30,
        MemorySize: 256,
        LoggingConfig: {
          LogGroup: {
            Ref: Match.stringLikeRegexp('IncidentHandlerLogGroup'),
          },
        },
        Environment: {
          Variables: Match.objectLike({
            INCIDENTS_TABLE_NAME: Match.anyValue(),
            ALERT_TOPIC_ARN: Match.anyValue(),
            APP_LOG_GROUP_NAME: Match.anyValue(),
            EC2_INSTANCE_ID: Match.anyValue(),
          }),
        },
      });

      observabilityTemplate.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/aws/lambda/vanguard-ops-incident-handler',
        RetentionInDays: 30,
      });
    });

    test('provisions EC2 high-CPU CloudWatch alarm wired to SNS and operational dashboard', () => {
      observabilityTemplate.resourceCountIs('AWS::CloudWatch::Alarm', 1);
      observabilityTemplate.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/EC2',
        MetricName: 'CPUUtilization',
        Threshold: 80,
        EvaluationPeriods: 2,
        DatapointsToAlarm: 2,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        Statistic: 'Average',
        Period: 300,
        Dimensions: [
          {
            Name: 'InstanceId',
            Value: Match.anyValue(),
          },
        ],
        AlarmActions: [
          {
            Ref: Match.stringLikeRegexp('OperationalAlertsTopic'),
          },
        ],
        OKActions: [
          {
            Ref: Match.stringLikeRegexp('OperationalAlertsTopic'),
          },
        ],
      });

      observabilityTemplate.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
      observabilityTemplate.hasResourceProperties('AWS::CloudWatch::Dashboard', {
        DashboardName: 'VanguardOps-CloudOperations',
      });

      const dashboards = observabilityTemplate.findResources('AWS::CloudWatch::Dashboard');
      const dashboardBodyStr = JSON.stringify(Object.values(dashboards)[0].Properties.DashboardBody);
      expect(dashboardBodyStr).toContain('EC2 Host CPU Utilization (%)');
      expect(dashboardBodyStr).toContain('Incident Lambda Invocations & Errors');
      expect(dashboardBodyStr).toContain('Operational Alarm Status');
    });

    test('provisions scheduled and event-driven EventBridge rules targeting Lambda with permissions', () => {
      observabilityTemplate.resourceCountIs('AWS::Events::Rule', 3);
      observabilityTemplate.resourceCountIs('AWS::Lambda::Permission', 3);

      observabilityTemplate.hasResourceProperties('AWS::Events::Rule', {
        ScheduleExpression: 'rate(6 hours)',
        State: 'ENABLED',
        Targets: [
          Match.objectLike({
            Arn: {
              'Fn::GetAtt': [Match.stringLikeRegexp('IncidentHandlerFunction'), 'Arn'],
            },
          }),
        ],
      });
      observabilityTemplate.hasResourceProperties('AWS::Events::Rule', {
        EventPattern: {
          source: ['aws.ec2'],
          'detail-type': ['EC2 Instance State-change Notification'],
          detail: {
            'instance-id': [Match.anyValue()],
            state: ['stopped', 'stopping', 'terminated', 'shutting-down'],
          },
        },
        Targets: [
          Match.objectLike({
            Arn: {
              'Fn::GetAtt': [Match.stringLikeRegexp('IncidentHandlerFunction'), 'Arn'],
            },
          }),
        ],
      });
      observabilityTemplate.hasResourceProperties('AWS::Events::Rule', {
        EventPattern: {
          source: ['aws.cloudwatch'],
          'detail-type': ['CloudWatch Alarm State Change'],
          resources: [
            {
              'Fn::GetAtt': [Match.stringLikeRegexp('Ec2HighCpuAlarm'), 'Arn'],
            },
          ],
        },
        Targets: [
          Match.objectLike({
            Arn: {
              'Fn::GetAtt': [Match.stringLikeRegexp('IncidentHandlerFunction'), 'Arn'],
            },
          }),
        ],
      });
      observabilityTemplate.hasResourceProperties('AWS::Lambda::Permission', {
        Action: 'lambda:InvokeFunction',
        Principal: 'events.amazonaws.com',
        SourceArn: {
          'Fn::GetAtt': [Match.anyValue(), 'Arn'],
        },
      });
    });

    test('exports required observability stack outputs', () => {
      const outputs = observabilityTemplate.toJSON().Outputs ?? {};
      expect(outputs).toHaveProperty('AlertTopicArn');
      expect(outputs).toHaveProperty('IncidentLambdaName');
      expect(outputs).toHaveProperty('HighCpuAlarmName');
    });

    test('incident-handler Lambda records DynamoDB incidents and publishes SNS alerts for EC2/Alarm events', async () => {
      const ddbSend = jest.fn().mockResolvedValue({});
      const snsSend = jest.fn().mockResolvedValue({});

      jest.resetModules();
      jest.doMock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }), { virtual: true });
      jest.doMock(
        '@aws-sdk/lib-dynamodb',
        () => ({
          DynamoDBDocumentClient: { from: jest.fn(() => ({ send: ddbSend })) },
          PutCommand: jest.fn((input) => ({ input })),
        }),
        { virtual: true },
      );
      jest.doMock(
        '@aws-sdk/client-sns',
        () => ({
          SNSClient: jest.fn(() => ({ send: snsSend })),
          PublishCommand: jest.fn((input) => ({ input })),
        }),
        { virtual: true },
      );

      process.env.INCIDENTS_TABLE_NAME = 'test-incidents-table';
      process.env.ALERT_TOPIC_ARN = 'arn:aws:sns:ap-south-1:123456789012:test-topic';
      process.env.EC2_INSTANCE_ID = 'i-test12345';

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { handler } = require('../lib/lambda/incident-handler.js');

      const ec2Result = await handler({
        source: 'aws.ec2',
        'detail-type': 'EC2 Instance State-change Notification',
        detail: { 'instance-id': 'i-test12345', state: 'stopped' },
      });
      expect(ec2Result).toMatchObject({ statusCode: 200, severity: 'CRITICAL', status: 'OPEN', notified: true });

      const alarmOkResult = await handler({
        source: 'aws.cloudwatch',
        'detail-type': 'CloudWatch Alarm State Change',
        detail: { alarmName: 'HighCpu', state: { value: 'OK' } },
      });
      expect(alarmOkResult).toMatchObject({ statusCode: 200, severity: 'INFO', status: 'RESOLVED', notified: false });

      const scheduledResult = await handler({
        source: 'aws.events',
        'detail-type': 'Scheduled Event',
        detail: {},
      });
      expect(scheduledResult).toMatchObject({
        statusCode: 200,
        severity: 'INFO',
        status: 'HEALTH_CHECK_LOGGED',
        notified: false,
      });

      expect(ddbSend).toHaveBeenCalledTimes(3);
      expect(snsSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('Stack Dependencies & Deployment Order', () => {
    test('orders storage before compute and compute/storage before observability', () => {
      const depApp = new cdk.App();
      const storage = new VanguardStorageStack(depApp, 'VanguardOpsStorageStack');
      const compute = new VanguardComputeStack(depApp, 'VanguardOpsComputeStack', {
        backupBucket: storage.backupBucket,
      });
      compute.addStackDependency(storage);

      const observability = new VanguardObservabilityStack(depApp, 'VanguardOpsObservabilityStack', {
        ec2Instance: compute.instance,
        incidentsTable: storage.incidentsTable,
        appLogGroup: compute.appLogGroup,
      });
      observability.addStackDependency(compute);
      observability.addStackDependency(storage);

      expect(storage.dependencies).toEqual([]);
      expect(compute.dependencies.map((d) => d.stackName)).toEqual(['VanguardOpsStorageStack']);
      expect(observability.dependencies.map((d) => d.stackName)).toEqual([
        'VanguardOpsComputeStack',
        'VanguardOpsStorageStack',
      ]);
    });
  });

  describe('Jenkins Pipeline Readiness & Security', () => {
    test('configures safe defaults, manual approval gate, ap-south-1 region, and no hardcoded secrets', () => {
      const rootDir = path.resolve(__dirname, '../../..');
      const jenkinsfile = fs.readFileSync(path.join(rootDir, 'Jenkinsfile'), 'utf8');
      const jenkinsfileWin = fs.readFileSync(path.join(rootDir, 'Jenkinsfile.windows'), 'utf8');

      expect(jenkinsfile).toMatch(/name:\s*'DOCKER_IMAGE',\s*defaultValue:\s*'aaryashendaware\/relief-management'/);
      expect(jenkinsfile).not.toContain('riyashah3006/relief-management');
      expect(jenkinsfile).toMatch(/name:\s*'PUBLISH_DOCKER_IMAGE',\s*defaultValue:\s*false/);
      expect(jenkinsfile).toMatch(/name:\s*'DEPLOY_TO_AWS_EC2',\s*defaultValue:\s*false/);
      expect(jenkinsfile).toMatch(/name:\s*'AWS_REGION',\s*defaultValue:\s*'ap-south-1'/);
      expect(jenkinsfile).toContain("name: 'AWS_PROFILE'");
      expect(jenkinsfile).toContain("credentialsId: 'vanguard-ops-jwt-secret'");
      expect(jenkinsfile).toContain("credentialsId: 'dockerhub-credentials'");
      expect(jenkinsfile).toContain('--password-stdin');
      expect(jenkinsfile).toContain("defaultValue: '/vanguard-ops/prod/jwt-secret'");
      expect(jenkinsfile).toMatch(/when\s*\{\s*beforeInput\s+true/);
      expect(jenkinsfile).toContain("input {");
      expect(jenkinsfile).toContain('vanguard-ops-prev');
      expect(jenkinsfile).not.toContain('mySuperSecretKey');
      expect(jenkinsfile).not.toContain('AKIA');

      expect(jenkinsfileWin).toMatch(/IMAGE_NAME\s*=\s*'aaryashendaware\/relief-management'/);
      expect(jenkinsfileWin).not.toContain('riyashah3006/relief-management');
      expect(jenkinsfileWin).toContain("credentialsId: 'vanguard-ops-jwt-secret'");
      expect(jenkinsfileWin).not.toContain('mySuperSecretKey');
      expect(jenkinsfileWin).not.toContain('type .env');
      expect(jenkinsfileWin).not.toMatch(/echo\s+.*JWT_SECRET/i);
      expect(jenkinsfileWin).toMatch(/post\s*\{[\s\S]*always\s*\{[\s\S]*if exist \.env del \/f \/q \.env/);
    });
  });
});
