import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { Ec2AppHostConstruct } from '../constructs/ec2-app-host';

export interface VanguardComputeStackProps extends cdk.StackProps {
  readonly backupBucket: s3.IBucket;
  readonly allowedSshCidr?: string;
  readonly appImage?: string;
  readonly jwtSecretSsmParamName?: string;
  readonly jwtSecretKmsKey?: kms.IKey;
}

/**
 * Compute stack hosting the Dockerized Vanguard Ops application on Amazon EC2,
 * along with its lookup-free VPC, security group, application log group, and
 * least-privilege EC2 instance role.
 */
export class VanguardComputeStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly appLogGroup: logs.LogGroup;
  public readonly instanceRole: iam.Role;
  public readonly instance: ec2.Instance;

  constructor(scope: Construct, id: string, props: VanguardComputeStackProps) {
    super(scope, id, props);

    const appHost = new Ec2AppHostConstruct(this, 'Ec2AppHost', {
      backupBucket: props.backupBucket,
      allowedSshCidr: props.allowedSshCidr,
      appImage: props.appImage,
      jwtSecretSsmParamName: props.jwtSecretSsmParamName,
      jwtSecretKmsKey: props.jwtSecretKmsKey,
    });

    this.vpc = appHost.vpc;
    this.securityGroup = appHost.securityGroup;
    this.appLogGroup = appHost.appLogGroup;
    this.instanceRole = appHost.instanceRole;
    this.instance = appHost.instance;

    new cdk.CfnOutput(this, 'Ec2InstanceId', {
      value: this.instance.instanceId,
      description: 'EC2 instance ID hosting the Vanguard Ops Docker container',
    });

    new cdk.CfnOutput(this, 'Ec2PublicIp', {
      value: this.instance.instancePublicIp,
      description: 'Public IPv4 address of the Vanguard Ops EC2 host',
    });

    new cdk.CfnOutput(this, 'Ec2PublicDns', {
      value: this.instance.instancePublicDnsName,
      description: 'Public DNS name of the Vanguard Ops EC2 host',
    });

    new cdk.CfnOutput(this, 'AppLogGroupName', {
      value: this.appLogGroup.logGroupName,
      description: 'CloudWatch log group for Vanguard Ops application logs',
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: this.vpc.vpcId,
      description: 'VPC ID for Vanguard Ops compute resources',
    });

    new cdk.CfnOutput(this, 'SecurityGroupId', {
      value: this.securityGroup.securityGroupId,
      description: 'Security group ID protecting the Vanguard Ops EC2 host',
    });
  }
}
