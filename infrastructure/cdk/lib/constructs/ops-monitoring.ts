import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cw_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export interface OpsMonitoringConstructProps {
  /** Monitored EC2 host running the containerized Vanguard Ops server. */
  readonly ec2Instance: ec2.IInstance;
  /** DynamoDB table storing cloud operational incident records. */
  readonly incidentsTable: dynamodb.ITable;
  /** Application log group name passed to automation context. */
  readonly appLogGroup: logs.ILogGroup;
  /** CPU percentage threshold that triggers the high-CPU alarm (defaults to 80). */
  readonly cpuThresholdPercent?: number;
}

/**
 * Provisions CloudWatch monitoring, SNS operational alerting, a least-privilege
 * Lambda incident automation function, EventBridge scheduled/event-driven rules,
 * and an operational CloudWatch dashboard.
 */
export class OpsMonitoringConstruct extends Construct {
  public readonly alertTopicKey: kms.Key;
  public readonly alertTopic: sns.Topic;
  public readonly lambdaLogGroup: logs.LogGroup;
  public readonly lambdaRole: iam.Role;
  public readonly incidentHandler: lambda.Function;
  public readonly highCpuAlarm: cloudwatch.Alarm;
  public readonly scheduledOpsRule: events.Rule;
  public readonly ec2StateChangeRule: events.Rule;
  public readonly alarmStateChangeRule: events.Rule;
  public readonly dashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: OpsMonitoringConstructProps) {
    super(scope, id);

    const cpuThreshold = props.cpuThresholdPercent ?? 80;

    // Customer-managed KMS key required so CloudWatch Alarms can be granted
    // kms:Decrypt and kms:GenerateDataKey* permissions (not possible on alias/aws/sns).
    this.alertTopicKey = new kms.Key(this, 'OperationalAlertsKey', {
      description: 'Customer-managed KMS key for Vanguard Ops SNS operational alerts',
      enableKeyRotation: true,
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.alertTopicKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarmsKmsUsage',
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:SourceAccount': cdk.Aws.ACCOUNT_ID,
          },
          ArnLike: {
            'aws:SourceArn': `arn:${cdk.Aws.PARTITION}:cloudwatch:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:alarm:*`,
          },
        },
      }),
    );

    this.alertTopic = new sns.Topic(this, 'OperationalAlertsTopic', {
      displayName: 'Vanguard Ops Cloud Operational Alerts',
      masterKey: this.alertTopicKey,
    });

    // Enforce TLS-only publishing on the SNS topic.
    this.alertTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyInsecureTransport',
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
        conditions: {
          Bool: {
            'aws:SecureTransport': 'false',
          },
        },
      }),
    );

    this.lambdaLogGroup = new logs.LogGroup(this, 'IncidentHandlerLogGroup', {
      logGroupName: '/aws/lambda/vanguard-ops-incident-handler',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Explicit least-privilege role: scoped only to this Lambda's log group,
    // the DynamoDB incidents table, and the operational SNS alert topic.
    this.lambdaRole = new iam.Role(this, 'IncidentHandlerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Least-privilege execution role for Vanguard Ops operational incident Lambda',
    });

    this.lambdaLogGroup.grantWrite(this.lambdaRole);
    props.incidentsTable.grantReadWriteData(this.lambdaRole);
    this.alertTopic.grantPublish(this.lambdaRole);

    this.incidentHandler = new lambda.Function(this, 'IncidentHandlerFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'incident-handler.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda')),
      role: this.lambdaRole,
      logGroup: this.lambdaLogGroup,
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      description: 'Processes EventBridge operational events, records DynamoDB incidents, and sends SNS alerts',
      environment: {
        INCIDENTS_TABLE_NAME: props.incidentsTable.tableName,
        ALERT_TOPIC_ARN: this.alertTopic.topicArn,
        APP_LOG_GROUP_NAME: props.appLogGroup.logGroupName,
        EC2_INSTANCE_ID: props.ec2Instance.instanceId,
      },
    });

    const ec2CpuMetric = new cloudwatch.Metric({
      namespace: 'AWS/EC2',
      metricName: 'CPUUtilization',
      dimensionsMap: {
        InstanceId: props.ec2Instance.instanceId,
      },
      period: cdk.Duration.minutes(5),
      statistic: 'Average',
    });

    this.highCpuAlarm = new cloudwatch.Alarm(this, 'Ec2HighCpuAlarm', {
      alarmDescription: 'Triggers when Vanguard Ops EC2 CPU utilization stays >= 80% for 10 minutes',
      metric: ec2CpuMetric,
      threshold: cpuThreshold,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.MISSING,
    });

    const snsAlarmAction = new cw_actions.SnsAction(this.alertTopic);
    this.highCpuAlarm.addAlarmAction(snsAlarmAction);
    this.highCpuAlarm.addOkAction(snsAlarmAction);

    // Explicit SNS topic policy permission required alongside the custom TopicPolicy
    // so CloudWatch Alarms can publish alarm/OK state transitions to this topic.
    this.alertTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarmsPublish',
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
        conditions: {
          StringEquals: {
            'aws:SourceAccount': cdk.Aws.ACCOUNT_ID,
          },
          ArnLike: {
            'aws:SourceArn': this.highCpuAlarm.alarmArn,
          },
        },
      }),
    );

    // 1. Scheduled operational checkpoint (every 6 hours)
    this.scheduledOpsRule = new events.Rule(this, 'ScheduledOpsCheckRule', {
      description: 'Periodic operational verification checkpoint for Vanguard Ops',
      schedule: events.Schedule.rate(cdk.Duration.hours(6)),
    });
    this.scheduledOpsRule.addTarget(new targets.LambdaFunction(this.incidentHandler));

    // 2. Event-driven EC2 instance state-change detection
    this.ec2StateChangeRule = new events.Rule(this, 'Ec2StateChangeRule', {
      description: 'Captures unexpected EC2 host stop/termination events into DynamoDB and SNS',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        detail: {
          'instance-id': [props.ec2Instance.instanceId],
          state: ['stopped', 'stopping', 'terminated', 'shutting-down'],
        },
      },
    });
    this.ec2StateChangeRule.addTarget(new targets.LambdaFunction(this.incidentHandler));

    // 3. Event-driven CloudWatch Alarm state-change tracking
    this.alarmStateChangeRule = new events.Rule(this, 'AlarmStateChangeRule', {
      description: 'Records CloudWatch Alarm transitions into DynamoDB operational incidents',
      eventPattern: {
        source: ['aws.cloudwatch'],
        detailType: ['CloudWatch Alarm State Change'],
        resources: [this.highCpuAlarm.alarmArn],
      },
    });
    this.alarmStateChangeRule.addTarget(new targets.LambdaFunction(this.incidentHandler));

    this.dashboard = new cloudwatch.Dashboard(this, 'VanguardOpsDashboard', {
      dashboardName: 'VanguardOps-CloudOperations',
      widgets: [
        [
          new cloudwatch.GraphWidget({
            title: 'EC2 Host CPU Utilization (%)',
            left: [ec2CpuMetric],
            width: 12,
          }),
          new cloudwatch.GraphWidget({
            title: 'Incident Lambda Invocations & Errors',
            left: [
              this.incidentHandler.metricInvocations({ period: cdk.Duration.minutes(5) }),
              this.incidentHandler.metricErrors({ period: cdk.Duration.minutes(5) }),
            ],
            width: 12,
          }),
        ],
        [
          new cloudwatch.AlarmStatusWidget({
            title: 'Operational Alarm Status',
            alarms: [this.highCpuAlarm],
            width: 24,
          }),
        ],
      ],
    });
  }
}
