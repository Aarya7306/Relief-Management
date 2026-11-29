'use strict';

const crypto = require('node:crypto');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand } = require('@aws-sdk/lib-dynamodb');
const { SNSClient, PublishCommand } = require('@aws-sdk/client-sns');

const ddbDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const snsClient = new SNSClient({});

/**
 * Operational incident automation handler triggered by EventBridge (scheduled health
 * inspections, EC2 instance state changes, or CloudWatch Alarm state changes).
 */
exports.handler = async (event) => {
  const tableName = process.env.INCIDENTS_TABLE_NAME;
  const topicArn = process.env.ALERT_TOPIC_ARN;
  const ec2InstanceId = process.env.EC2_INSTANCE_ID || 'unknown';
  const nowIso = new Date().toISOString();

  const detailType = event['detail-type'] || 'ManualOrCustomEvent';
  const source = event.source || 'vanguard.ops.automation';
  const detail = event.detail || {};

  let severity = 'INFO';
  let status = 'RECORDED';
  let summary = `Operational event (${detailType}) processed for instance ${ec2InstanceId}.`;
  let shouldNotify = false;

  if (source === 'aws.ec2' && detailType === 'EC2 Instance State-change Notification') {
    const state = detail.state || 'unknown';
    severity = ['stopped', 'terminated', 'shutting-down'].includes(state) ? 'CRITICAL' : 'WARNING';
    status = 'OPEN';
    summary = `EC2 host ${detail['instance-id'] || ec2InstanceId} entered state '${state}'.`;
    shouldNotify = true;
  } else if (source === 'aws.cloudwatch' && detailType === 'CloudWatch Alarm State Change') {
    const alarmName = detail.alarmName || 'UnknownAlarm';
    const newState = detail.state?.value || 'UNKNOWN';
    severity = newState === 'ALARM' ? 'HIGH' : 'INFO';
    status = newState === 'ALARM' ? 'OPEN' : 'RESOLVED';
    summary = `CloudWatch Alarm '${alarmName}' transitioned to ${newState}.`;
    shouldNotify = newState === 'ALARM';
  } else if (source === 'aws.events' && detailType === 'Scheduled Event') {
    severity = 'INFO';
    status = 'HEALTH_CHECK_LOGGED';
    summary = `Scheduled operational verification recorded for EC2 host ${ec2InstanceId}.`;
  }

  const incidentId = `INC-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const expiresAt = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60;

  const item = {
    incidentId,
    recordedAt: nowIso,
    source,
    detailType,
    severity,
    status,
    ec2InstanceId,
    summary,
    rawDetail: JSON.stringify(detail),
    expiresAt,
  };

  if (tableName) {
    await ddbDocClient.send(
      new PutCommand({
        TableName: tableName,
        Item: item,
      }),
    );
  }

  if (shouldNotify && topicArn) {
    await snsClient.send(
      new PublishCommand({
        TopicArn: topicArn,
        Subject: `[Vanguard Ops][${severity}] Operational Incident ${incidentId}`,
        Message: JSON.stringify(
          {
            incidentId,
            recordedAt: nowIso,
            severity,
            status,
            ec2InstanceId,
            summary,
          },
          null,
          2,
        ),
      }),
    );
  }

  return {
    statusCode: 200,
    incidentId,
    severity,
    status,
    notified: shouldNotify && Boolean(topicArn),
  };
};
