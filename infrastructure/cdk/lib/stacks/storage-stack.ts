import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { BackupStorageConstruct } from '../constructs/backup-storage';
import { IncidentRecordsConstruct } from '../constructs/incident-records';

export interface VanguardStorageStackProps extends cdk.StackProps {
  readonly removalPolicy?: cdk.RemovalPolicy;
}

/**
 * Stateful storage stack owning the S3 SQLite backup bucket and the DynamoDB
 * cloud operational incident records table.
 */
export class VanguardStorageStack extends cdk.Stack {
  public readonly backupBucket: s3.Bucket;
  public readonly incidentsTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: VanguardStorageStackProps = {}) {
    super(scope, id, props);

    const backupStorage = new BackupStorageConstruct(this, 'BackupStorage', {
      removalPolicy: props.removalPolicy,
    });
    this.backupBucket = backupStorage.bucket;

    const incidentRecords = new IncidentRecordsConstruct(this, 'IncidentRecords', {
      removalPolicy: props.removalPolicy,
    });
    this.incidentsTable = incidentRecords.table;

    new cdk.CfnOutput(this, 'BackupBucketName', {
      value: this.backupBucket.bucketName,
      description: 'S3 bucket for Vanguard Ops SQLite backups',
    });

    new cdk.CfnOutput(this, 'IncidentsTableName', {
      value: this.incidentsTable.tableName,
      description: 'DynamoDB table for cloud operational incident records',
    });
  }
}
