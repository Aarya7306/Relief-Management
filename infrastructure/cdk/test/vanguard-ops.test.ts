import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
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
  });

  describe('EC2 Compute, VPC, and CloudWatch App LogGroup', () => {
    test('creates lookup-free public VPC with zero NAT gateways', () => {
      computeTemplate.resourceCountIs('AWS::EC2::VPC', 1);
      computeTemplate.resourceCountIs('AWS::EC2::NatGateway', 0);
    });

    test('creates security group for HTTP and port 5000 without public SSH', () => {
      computeTemplate.hasResourceProperties('AWS::EC2::SecurityGroup', {
        SecurityGroupIngress: Match.arrayWith([
          Match.objectLike({
            FromPort: 80,
            ToPort: 80,
            IpProtocol: 'tcp',
            CidrIp: '0.0.0.0/0',
          }),
          Match.objectLike({
            FromPort: 5000,
            ToPort: 5000,
            IpProtocol: 'tcp',
            CidrIp: '0.0.0.0/0',
          }),
        ]),
      });

      computeTemplate.hasResourceProperties('AWS::EC2::SecurityGroup', {
        SecurityGroupIngress: Match.not(
          Match.arrayWith([
            Match.objectLike({
              FromPort: 22,
            }),
          ]),
        ),
      });
    });

    test('provisions t3.micro EC2 host with IMDSv2 enforced and encrypted GP3 root volume', () => {
      computeTemplate.resourceCountIs('AWS::EC2::Instance', 1);
      computeTemplate.hasResourceProperties('AWS::EC2::Instance', {
        InstanceType: 't3.micro',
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

    test('provisions CloudWatch application log group with 30-day retention', () => {
      computeTemplate.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/vanguard-ops/application',
        RetentionInDays: 30,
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
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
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
      });

      observabilityTemplate.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: Match.arrayWith(['dynamodb:BatchGetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']),
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: 'sns:Publish',
            }),
          ]),
        },
      });
    });
  });

  describe('CloudWatch, SNS, Lambda, and EventBridge Automation', () => {
    test('provisions encrypted SNS topic with TLS enforcement policy', () => {
      observabilityTemplate.resourceCountIs('AWS::SNS::Topic', 1);
      observabilityTemplate.hasResourceProperties('AWS::SNS::Topic', {
        DisplayName: 'Vanguard Ops Cloud Operational Alerts',
      });
      observabilityTemplate.hasResourceProperties('AWS::SNS::TopicPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Deny',
              Action: 'sns:Publish',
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

    test('provisions Node.js 22 incident handler Lambda with DynamoDB and SNS env vars', () => {
      observabilityTemplate.resourceCountIs('AWS::Lambda::Function', 1);
      observabilityTemplate.hasResourceProperties('AWS::Lambda::Function', {
        Runtime: 'nodejs22.x',
        Handler: 'incident-handler.handler',
        Timeout: 30,
        MemorySize: 256,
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

    test('provisions EC2 high-CPU CloudWatch alarm and operational dashboard', () => {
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
      });

      observabilityTemplate.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
      observabilityTemplate.hasResourceProperties('AWS::CloudWatch::Dashboard', {
        DashboardName: 'VanguardOps-CloudOperations',
      });
    });

    test('provisions scheduled and event-driven EventBridge rules targeting Lambda', () => {
      observabilityTemplate.resourceCountIs('AWS::Events::Rule', 3);
      observabilityTemplate.hasResourceProperties('AWS::Events::Rule', {
        ScheduleExpression: 'rate(6 hours)',
        State: 'ENABLED',
      });
      observabilityTemplate.hasResourceProperties('AWS::Events::Rule', {
        EventPattern: {
          source: ['aws.ec2'],
          'detail-type': ['EC2 Instance State-change Notification'],
        },
      });
      observabilityTemplate.hasResourceProperties('AWS::Events::Rule', {
        EventPattern: {
          source: ['aws.cloudwatch'],
          'detail-type': ['CloudWatch Alarm State Change'],
        },
      });
    });
  });
});
