import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { OpsMonitoringConstruct } from '../constructs/ops-monitoring';

export interface VanguardObservabilityStackProps extends cdk.StackProps {
  readonly ec2Instance: ec2.IInstance;
  readonly incidentsTable: dynamodb.ITable;
  readonly appLogGroup: logs.ILogGroup;
  readonly cpuThresholdPercent?: number;
}

/**
 * Monitoring and automation stack owning CloudWatch alarms/dashboards, SNS alert
 * notifications, Lambda incident automation, and EventBridge rules.
 */
export class VanguardObservabilityStack extends cdk.Stack {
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

  constructor(scope: Construct, id: string, props: VanguardObservabilityStackProps) {
    super(scope, id, props);

    const monitoring = new OpsMonitoringConstruct(this, 'OpsMonitoring', {
      ec2Instance: props.ec2Instance,
      incidentsTable: props.incidentsTable,
      appLogGroup: props.appLogGroup,
      cpuThresholdPercent: props.cpuThresholdPercent,
    });

    this.alertTopicKey = monitoring.alertTopicKey;
    this.alertTopic = monitoring.alertTopic;
    this.lambdaLogGroup = monitoring.lambdaLogGroup;
    this.lambdaRole = monitoring.lambdaRole;
    this.incidentHandler = monitoring.incidentHandler;
    this.highCpuAlarm = monitoring.highCpuAlarm;
    this.scheduledOpsRule = monitoring.scheduledOpsRule;
    this.ec2StateChangeRule = monitoring.ec2StateChangeRule;
    this.alarmStateChangeRule = monitoring.alarmStateChangeRule;
    this.dashboard = monitoring.dashboard;

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: this.alertTopic.topicArn,
      description: 'SNS topic ARN for Vanguard Ops operational alerts',
    });

    new cdk.CfnOutput(this, 'IncidentLambdaName', {
      value: this.incidentHandler.functionName,
      description: 'Lambda function handling operational events and DynamoDB incident logging',
    });

    new cdk.CfnOutput(this, 'HighCpuAlarmName', {
      value: this.highCpuAlarm.alarmName,
      description: 'CloudWatch alarm monitoring EC2 CPU utilization',
    });
  }
}
