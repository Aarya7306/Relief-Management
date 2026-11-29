#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { VanguardComputeStack } from '../lib/stacks/compute-stack';
import { VanguardObservabilityStack } from '../lib/stacks/observability-stack';
import { VanguardStorageStack } from '../lib/stacks/storage-stack';

const app = new cdk.App();

// Keep stacks environment-agnostic when CDK_DEFAULT_ACCOUNT/REGION are not set
// so `cdk synth` and `cdk diff` work completely offline without AWS credentials.
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION;
const env: cdk.Environment | undefined = account && region ? { account, region } : undefined;

const storageStack = new VanguardStorageStack(app, 'VanguardOpsStorageStack', {
  env,
  description: 'Vanguard Ops S3 SQLite backup storage and DynamoDB operational incident records',
});

const computeStack = new VanguardComputeStack(app, 'VanguardOpsComputeStack', {
  env,
  backupBucket: storageStack.backupBucket,
  description: 'Vanguard Ops VPC, EC2 Docker host, application log group, and least-privilege IAM',
});
computeStack.addStackDependency(storageStack);

const observabilityStack = new VanguardObservabilityStack(app, 'VanguardOpsObservabilityStack', {
  env,
  ec2Instance: computeStack.instance,
  incidentsTable: storageStack.incidentsTable,
  appLogGroup: computeStack.appLogGroup,
  description: 'Vanguard Ops CloudWatch alarms/dashboard, SNS alerting, Lambda automation, and EventBridge rules',
});
observabilityStack.addStackDependency(computeStack);
observabilityStack.addStackDependency(storageStack);

cdk.Tags.of(app).add('Project', 'VanguardOps');
cdk.Tags.of(app).add('ManagedBy', 'AWS-CDK');
