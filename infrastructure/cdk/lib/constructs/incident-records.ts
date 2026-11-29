import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';

export interface IncidentRecordsConstructProps {
  /** Removal policy for the DynamoDB table (defaults to RETAIN). */
  readonly removalPolicy?: cdk.RemovalPolicy;
}

/**
 * Provisions the DynamoDB table used to store cloud operational incident records
 * (EC2 state changes, CPU alarms, and scheduled health checks) without replacing the
 * application's existing SQLite relational database.
 */
export class IncidentRecordsConstruct extends Construct {
  public readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: IncidentRecordsConstructProps = {}) {
    super(scope, id);

    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;

    this.table = new dynamodb.Table(this, 'OperationalIncidentsTable', {
      partitionKey: {
        name: 'incidentId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'recordedAt',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
      timeToLiveAttribute: 'expiresAt',
      removalPolicy,
    });

    this.table.addGlobalSecondaryIndex({
      indexName: 'status-recordedAt-index',
      partitionKey: {
        name: 'status',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'recordedAt',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });
  }
}
