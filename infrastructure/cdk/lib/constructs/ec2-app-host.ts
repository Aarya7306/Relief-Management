import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface Ec2AppHostConstructProps {
  /** S3 bucket permitted for SQLite backup uploads under the `backups/` prefix. */
  readonly backupBucket: s3.IBucket;
  /** EC2 instance type (defaults to t3.micro). */
  readonly instanceType?: ec2.InstanceType;
  /** Optional CIDR block allowed to connect over SSH; omitted by default in favor of SSM Session Manager. */
  readonly allowedSshCidr?: string;
}

/**
 * Provisions a lookup-free VPC, security group, CloudWatch application log group,
 * least-privilege EC2 IAM role, and an Amazon Linux 2023 Docker host for the
 * containerized Vanguard Ops application.
 */
export class Ec2AppHostConstruct extends Construct {
  public readonly vpc: ec2.Vpc;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly appLogGroup: logs.LogGroup;
  public readonly instanceRole: iam.Role;
  public readonly instance: ec2.Instance;

  constructor(scope: Construct, id: string, props: Ec2AppHostConstructProps) {
    super(scope, id);

    // Explicitly defined public-only VPC avoids NAT Gateway cost and requires no
    // AWS account lookups during offline `cdk synth`.
    this.vpc = new ec2.Vpc(this, 'VanguardVpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.40.0.0/16'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    this.securityGroup = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for Vanguard Ops Docker host on EC2',
      allowAllOutbound: true,
    });

    this.securityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'Allow HTTP traffic to reverse proxy / web tier',
    );
    this.securityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(5000),
      'Allow direct HTTP traffic to Vanguard Ops container port 5000',
    );

    if (props.allowedSshCidr) {
      this.securityGroup.addIngressRule(
        ec2.Peer.ipv4(props.allowedSshCidr),
        ec2.Port.tcp(22),
        'Allow SSH only from explicitly specified CIDR',
      );
    }

    this.appLogGroup = new logs.LogGroup(this, 'AppLogGroup', {
      logGroupName: '/vanguard-ops/application',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.instanceRole = new iam.Role(this, 'Ec2InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Least-privilege IAM role for Vanguard Ops EC2 application host',
      managedPolicies: [
        // Enables shell/session access via AWS Systems Manager without opening port 22.
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    // Least-privilege grants via CDK grant methods (no hardcoded ARNs).
    props.backupBucket.grantPut(this.instanceRole, 'backups/*');
    this.appLogGroup.grantWrite(this.instanceRole);

    // CloudWatch PutMetricData requires Resource: "*" in IAM; constrained strictly to
    // the VanguardOps/Application namespace via an IAM condition key.
    this.instanceRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishVanguardOpsCustomMetrics',
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'cloudwatch:namespace': 'VanguardOps/Application',
          },
        },
      }),
    );

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euo pipefail',
      'dnf update -y',
      'dnf install -y docker amazon-cloudwatch-agent awscli',
      'systemctl enable --now docker',
      'usermod -aG docker ec2-user',
      'mkdir -p /usr/local/lib/docker/cli-plugins',
      'mkdir -p /opt/vanguard-ops/backups',
      `cat <<'EOF' > /opt/vanguard-ops/aws-runtime.env`,
      `VANGUARD_BACKUP_BUCKET=${props.backupBucket.bucketName}`,
      `VANGUARD_LOG_GROUP=${this.appLogGroup.logGroupName}`,
      'PORT=5000',
      'NODE_ENV=production',
      'DATA_DIR=/app/data',
      'EOF',
      `cat <<'EOF' > /opt/vanguard-ops/backup-sqlite.sh`,
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'source /opt/vanguard-ops/aws-runtime.env',
      'TIMESTAMP=$(date -u +"%Y%m%dT%H%M%SZ")',
      'BACKUP_FILE="/opt/vanguard-ops/backups/vanguard_ops_${TIMESTAMP}.sqlite"',
      'docker cp vanguard-ops:/app/data/vanguard_ops.sqlite "${BACKUP_FILE}"',
      'aws s3 cp "${BACKUP_FILE}" "s3://${VANGUARD_BACKUP_BUCKET}/backups/vanguard_ops_${TIMESTAMP}.sqlite" --only-show-errors',
      'rm -f "${BACKUP_FILE}"',
      'EOF',
      'chmod +x /opt/vanguard-ops/backup-sqlite.sh',
    );

    this.instance = new ec2.Instance(this, 'VanguardOpsHost', {
      vpc: this.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: this.securityGroup,
      role: this.instanceRole,
      instanceType: props.instanceType ?? ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      requireImdsv2: true,
      userData,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(20, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });
  }
}
