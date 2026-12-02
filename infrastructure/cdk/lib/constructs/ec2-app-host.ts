

import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface Ec2AppHostConstructProps {
  /** S3 bucket permitted for SQLite backup uploads under the backups/ prefix. */
  readonly backupBucket: s3.IBucket;

  /** EC2 instance type (defaults to t3.micro). */
  readonly instanceType?: ec2.InstanceType;

  /** Optional CIDR block allowed to connect over SSH. */
  readonly allowedSshCidr?: string;

  /** Container image pulled on first EC2 boot (defaults to context appImage or aaryashendaware/relief-management:latest). */
  readonly appImage?: string;

  /** SSM Parameter Store SecureString name holding production JWT_SECRET. */
  readonly jwtSecretSsmParamName?: string;

  /** Optional KMS key used to decrypt the JWT secret SecureString parameter. */
  readonly jwtSecretKmsKey?: kms.IKey;
}

/**
 * Creates the VPC, security group, CloudWatch log group,
 * IAM role and Amazon Linux 2023 EC2 Docker host.
 */
export class Ec2AppHostConstruct extends Construct {
  public readonly vpc: ec2.Vpc;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly appLogGroup: logs.LogGroup;
  public readonly instanceRole: iam.Role;
  public readonly instance: ec2.Instance;

  constructor(scope: Construct, id: string, props: Ec2AppHostConstructProps) {
    super(scope, id);

    // VPC configuration: public subnets, no NAT Gateway.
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

    // EC2 Security Group.
    this.securityGroup = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for Vanguard Ops Docker host on EC2',
      allowAllOutbound: true,
    });

    // Public HTTP access.
    this.securityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'Allow public HTTP traffic to Vanguard Ops',
    );

    // Port 5000 is intentionally NOT exposed publicly.
    // The application will use an internal container port mapping.

    // SSH is disabled by default; allow only an explicitly supplied CIDR.
    if (props.allowedSshCidr) {
      this.securityGroup.addIngressRule(
        ec2.Peer.ipv4(props.allowedSshCidr),
        ec2.Port.tcp(22),
        'Allow SSH only from explicitly specified CIDR',
      );
    }

    // CloudWatch application log group.
    this.appLogGroup = new logs.LogGroup(this, 'AppLogGroup', {
      logGroupName: '/vanguard-ops/application',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // EC2 IAM role.
    this.instanceRole = new iam.Role(this, 'Ec2InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Least-privilege IAM role for Vanguard Ops EC2 application host',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'AmazonSSMManagedInstanceCore',
        ),
      ],
    });

    // S3 backup upload permission.
    props.backupBucket.grantPut(
      this.instanceRole,
      'backups/*',
    );

    // CloudWatch log publishing permission (scoped strictly to AppLogGroup).
    this.appLogGroup.grantWrite(this.instanceRole);
    this.instanceRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DescribeAppLogStreams',
        actions: ['logs:DescribeLogStreams'],
        resources: [this.appLogGroup.logGroupArn],
      }),
    );

    // Custom CloudWatch metrics permission.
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

    const jwtSecretParamName = props.jwtSecretSsmParamName ?? '/vanguard-ops/prod/jwt-secret';
    const normalizedJwtParamPath = jwtSecretParamName.startsWith('/')
      ? jwtSecretParamName.slice(1)
      : jwtSecretParamName;
    const jwtSecretParamArn = cdk.Stack.of(this).formatArn({
      service: 'ssm',
      resource: 'parameter',
      resourceName: normalizedJwtParamPath,
    });
    const kmsKeyResourceArn =
      props.jwtSecretKmsKey?.keyArn ??
      cdk.Stack.of(this).formatArn({
        service: 'kms',
        resource: 'key',
        resourceName: '*',
      });
    const appImage =
      props.appImage ??
      (this.node.tryGetContext('appImage') as string | undefined) ??
      'aaryashendaware/relief-management:latest';

    // Least-privilege SSM Parameter Store read for production JWT secret (SecureString).
    this.instanceRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadJwtSecretSsmParameter',
        actions: ['ssm:GetParameter'],
        resources: [jwtSecretParamArn],
      }),
    );

    // Scoped KMS decryption strictly via SSM Parameter Store for the JWT secret parameter ARN.
    this.instanceRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DecryptJwtSecretSsmParameter',
        actions: ['kms:Decrypt'],
        resources: [kmsKeyResourceArn],
        conditions: {
          StringEquals: {
            'kms:ViaService': `ssm.${cdk.Aws.REGION}.amazonaws.com`,
            'kms:EncryptionContext:PARAMETER_ARN': jwtSecretParamArn,
          },
        },
      }),
    );

    // EC2 User Data configuration.
    const userData = ec2.UserData.forLinux();

    userData.addCommands(
      'set -euo pipefail',

      // Install required packages (Docker, CloudWatch Agent, Cron, Nginx reverse proxy).
      // Amazon Linux 2023 provides AWS CLI v2 preinstalled (package name awscli-2, not awscli).
      'dnf update -y',
      'dnf install -y docker amazon-cloudwatch-agent cronie nginx',
      'command -v aws >/dev/null 2>&1 || dnf install -y awscli-2',
      'aws --version',

      // Configure bounded JSON logging so container logs work with both `docker logs` and CloudWatch Agent.
      'mkdir -p /etc/docker',
      `cat <<'EOF' > /etc/docker/daemon.json`,
      '{',
      '  "log-driver": "json-file",',
      '  "log-opts": {',
      '    "max-size": "10m",',
      '    "max-file": "3"',
      '  }',
      '}',
      'EOF',

      // Start Docker and Cron services.
      'systemctl enable --now docker',
      'systemctl enable --now crond',
      'usermod -aG docker ec2-user',

      // Configure Nginx reverse proxy: public port 80 -> internal container port 127.0.0.1:5000.
      // Return HTTP 503 JSON instead of 502 Bad Gateway when no upstream container is running yet.
      `cat <<'EOF' > /etc/nginx/nginx.conf`,
      'user nginx;',
      'worker_processes auto;',
      'error_log /var/log/nginx/error.log notice;',
      'pid /run/nginx.pid;',
      '',
      'events {',
      '    worker_connections 1024;',
      '}',
      '',
      'http {',
      '    include /etc/nginx/mime.types;',
      '    default_type application/octet-stream;',
      '    sendfile on;',
      '    keepalive_timeout 65;',
      '',
      '    server {',
      '        listen 80 default_server;',
      '        listen [::]:80 default_server;',
      '        server_name _;',
      '',
      '        error_page 502 =503 /_vanguard_unavailable;',
      '',
      '        location = /_vanguard_unavailable {',
      '            internal;',
      '            default_type application/json;',
      '            add_header Retry-After 10 always;',
      '            return 503 \'{"status":"UNAVAILABLE","message":"Vanguard Ops container is starting or awaiting deployment."}\';',
      '        }',
      '',
      '        location / {',
      '            proxy_pass http://127.0.0.1:5000;',
      '            proxy_http_version 1.1;',
      '            proxy_set_header Host $host;',
      '            proxy_set_header X-Real-IP $remote_addr;',
      '            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '            proxy_set_header X-Forwarded-Proto $scheme;',
      '        }',
      '    }',
      '}',
      'EOF',
      'nginx -t',

      // Create application and backup directories.
      'mkdir -p /usr/local/lib/docker/cli-plugins',
      'mkdir -p /opt/vanguard-ops/backups',
      'mkdir -p /opt/vanguard-ops/data',
      'chmod 700 /opt/vanguard-ops',
      'chmod 700 /opt/vanguard-ops/backups',
      'chmod 700 /opt/vanguard-ops/data',

      // AWS runtime configuration (non-secret metadata only; production secret is fetched from SSM at runtime).
      `cat <<'EOF' > /opt/vanguard-ops/aws-runtime.env`,
      `VANGUARD_BACKUP_BUCKET=${props.backupBucket.bucketName}`,
      `VANGUARD_LOG_GROUP=${this.appLogGroup.logGroupName}`,
      'PORT=5000',
      'NODE_ENV=production',
      'DATA_DIR=/app/data',
      'EOF',
      'chmod 600 /opt/vanguard-ops/aws-runtime.env',

      // First-boot container bootstrap script (fetches SSM SecureString at runtime, starts vanguard-ops, and waits for /api/health).
      `cat <<'EOF' > /opt/vanguard-ops/bootstrap-container.sh`,
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'set +x',
      'umask 077',
      '',
      `AWS_REGION="${cdk.Aws.REGION}"`,
      `JWT_SECRET_SSM_PARAM="${jwtSecretParamName}"`,
      `TARGET_IMAGE="${appImage}"`,
      'CONTAINER_NAME="vanguard-ops"',
      '',
      'echo "Starting Vanguard Ops container bootstrap..."',
      '',
      'if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then',
      '  echo "WARN: Docker daemon is not ready; deferring container startup."',
      '  exit 1',
      'fi',
      '',
      'if docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then',
      '  CONTAINER_STATE=$(docker inspect -f "{{.State.Running}}" "$CONTAINER_NAME" 2>/dev/null || true)',
      '  if [[ "$CONTAINER_STATE" != "true" ]]; then',
      '    docker start "$CONTAINER_NAME" >/dev/null',
      '  fi',
      '  echo "Existing container $CONTAINER_NAME is active."',
      '  exit 0',
      'fi',
      '',
      'if ! JWT_VAL=$(aws ssm get-parameter \\',
      '  --region "$AWS_REGION" \\',
      '  --name "$JWT_SECRET_SSM_PARAM" \\',
      '  --with-decryption \\',
      '  --query "Parameter.Value" \\',
      '  --output text); then',
      '  echo "WARN: Unable to read SSM parameter $JWT_SECRET_SSM_PARAM yet; deferring container startup until Jenkins Stage 14 or next boot."',
      '  exit 1',
      'fi',
      '',
      'if [[ -z "$JWT_VAL" || "$JWT_VAL" == "None" ]]; then',
      '  echo "WARN: SSM parameter $JWT_SECRET_SSM_PARAM returned empty; deferring container startup."',
      '  exit 1',
      'fi',
      '',
      `printf 'JWT_SECRET=%s\\n' "$JWT_VAL" > /opt/vanguard-ops/app.env`,
      'chmod 600 /opt/vanguard-ops/app.env',
      'unset JWT_VAL',
      '',
      'if ! docker pull "$TARGET_IMAGE"; then',
      '  echo "WARN: Unable to pull $TARGET_IMAGE yet; deferring container startup until image is available or Jenkins Stage 14 deploys."',
      '  exit 1',
      'fi',
      '',
      'docker run -d \\',
      '  --name "$CONTAINER_NAME" \\',
      '  --restart unless-stopped \\',
      '  -p 127.0.0.1:5000:5000 \\',
      '  --env-file /opt/vanguard-ops/aws-runtime.env \\',
      '  --env-file /opt/vanguard-ops/app.env \\',
      '  -v vanguard_relief_data:/app/data \\',
      '  --read-only \\',
      '  --tmpfs /tmp \\',
      '  --security-opt no-new-privileges:true \\',
      '  --cap-drop ALL \\',
      '  "$TARGET_IMAGE"',
      '',
      'for i in $(seq 1 12); do',
      '  if curl -fsS http://127.0.0.1:5000/api/health >/dev/null 2>&1; then',
      '    echo "Vanguard Ops container passed /api/health on 127.0.0.1:5000."',
      '    exit 0',
      '  fi',
      '  sleep 5',
      'done',
      '',
      'echo "WARN: Container started but /api/health did not succeed within 60s."',
      'docker logs --tail 20 "$CONTAINER_NAME" || true',
      'exit 1',
      'EOF',
      'chmod 700 /opt/vanguard-ops/bootstrap-container.sh',
      'touch /var/log/vanguard-ops-bootstrap.log',
      'chmod 640 /var/log/vanguard-ops-bootstrap.log',

      // Ensure subsequent reboots also recover container startup if initial pull/SSM was deferred.
      `cat <<'EOF' > /etc/systemd/system/vanguard-ops-bootstrap.service`,
      '[Unit]',
      'Description=Bootstrap Vanguard Ops Docker Container on First Boot',
      'After=docker.service network-online.target',
      'Requires=docker.service',
      'Wants=network-online.target',
      'Before=nginx.service',
      '',
      '[Service]',
      'Type=oneshot',
      'ExecStart=/bin/bash -c "/opt/vanguard-ops/bootstrap-container.sh >> /var/log/vanguard-ops-bootstrap.log 2>&1 || true"',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      'EOF',
      'chmod 0644 /etc/systemd/system/vanguard-ops-bootstrap.service',
      'systemctl daemon-reload',
      'systemctl enable vanguard-ops-bootstrap.service',

      // SQLite backup script with validation and failure handling.
      `cat <<'EOF' > /opt/vanguard-ops/backup-sqlite.sh`,
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'umask 077',
      'source /opt/vanguard-ops/aws-runtime.env',
      '',
      'CONTAINER_NAME="vanguard-ops"',
      'DB_PATH="/app/data/vanguard_ops.sqlite"',
      'TIMESTAMP=$(date -u +"%Y%m%dT%H%M%SZ")',
      'BACKUP_FILE="/opt/vanguard-ops/backups/vanguard_ops_${TIMESTAMP}.sqlite"',
      '',
      'echo "Starting Vanguard Ops SQLite backup: ${TIMESTAMP}"',
      '',
      'CONTAINER_STATE=$(docker inspect -f "{{.State.Running}}" "$CONTAINER_NAME" 2>/dev/null || true)',
      'if [[ "$CONTAINER_STATE" != "true" ]]; then',
      '  echo "ERROR: Vanguard Ops container is not running."',
      '  exit 1',
      'fi',
      '',
      'if ! docker exec "$CONTAINER_NAME" test -f "$DB_PATH"; then',
      '  echo "ERROR: SQLite database not found: $DB_PATH"',
      '  exit 1',
      'fi',
      '',
      'echo "Copying SQLite database from container..."',
      'docker cp "${CONTAINER_NAME}:${DB_PATH}" "$BACKUP_FILE"',
      '',
      'echo "Uploading backup to S3..."',
      'if aws s3 cp "$BACKUP_FILE" "s3://${VANGUARD_BACKUP_BUCKET}/backups/vanguard_ops_${TIMESTAMP}.sqlite" --only-show-errors; then',
      '  echo "Backup uploaded successfully."',
      '  rm -f "$BACKUP_FILE"',
      'else',
      '  echo "ERROR: S3 upload failed. Local backup preserved at $BACKUP_FILE"',
      '  exit 1',
      'fi',
      '',
      'echo "Vanguard Ops backup completed successfully."',
      'EOF',

      'chmod 700 /opt/vanguard-ops/backup-sqlite.sh',

      // Ensure backup log file exists before CloudWatch Agent starts tailing it.
      'touch /var/log/vanguard-ops-backup.log',
      'chmod 640 /var/log/vanguard-ops-backup.log',

      // Schedule daily SQLite backup at 2:00 AM UTC.
      `cat <<'EOF' > /etc/cron.d/vanguard-ops-backup`,
      '0 2 * * * root /opt/vanguard-ops/backup-sqlite.sh >> /var/log/vanguard-ops-backup.log 2>&1',
      'EOF',
      'chmod 0644 /etc/cron.d/vanguard-ops-backup',

      // Attempt initial container startup BEFORE starting Nginx so port 80 is ready immediately when healthy.
      '/opt/vanguard-ops/bootstrap-container.sh >> /var/log/vanguard-ops-bootstrap.log 2>&1 || echo "WARN: Initial container bootstrap deferred; check /var/log/vanguard-ops-bootstrap.log"',
      'systemctl enable --now nginx',

      // Configure and start Amazon CloudWatch Agent for log forwarding and host metrics.
      'mkdir -p /opt/aws/amazon-cloudwatch-agent/etc',
      `cat <<'EOF' > /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json`,
      '{',
      '  "agent": {',
      '    "metrics_collection_interval": 60,',
      '    "run_as_user": "root"',
      '  },',
      '  "logs": {',
      '    "logs_collected": {',
      '      "files": {',
      '        "collect_list": [',
      '          {',
      '            "file_path": "/var/lib/docker/containers/*/*-json.log",',
      `            "log_group_name": "${this.appLogGroup.logGroupName}",`,
      '            "log_stream_name": "{instance_id}/docker-containers"',
      '          },',
      '          {',
      '            "file_path": "/var/log/vanguard-ops-bootstrap.log",',
      `            "log_group_name": "${this.appLogGroup.logGroupName}",`,
      '            "log_stream_name": "{instance_id}/bootstrap"',
      '          },',
      '          {',
      '            "file_path": "/var/log/vanguard-ops-backup.log",',
      `            "log_group_name": "${this.appLogGroup.logGroupName}",`,
      '            "log_stream_name": "{instance_id}/sqlite-backup"',
      '          },',
      '          {',
      '            "file_path": "/var/log/nginx/access.log",',
      `            "log_group_name": "${this.appLogGroup.logGroupName}",`,
      '            "log_stream_name": "{instance_id}/nginx-access"',
      '          },',
      '          {',
      '            "file_path": "/var/log/nginx/error.log",',
      `            "log_group_name": "${this.appLogGroup.logGroupName}",`,
      '            "log_stream_name": "{instance_id}/nginx-error"',
      '          }',
      '        ]',
      '      }',
      '    }',
      '  },',
      '  "metrics": {',
      '    "namespace": "VanguardOps/Application",',
      '    "append_dimensions": {',
      '      "InstanceId": "${aws:InstanceId}"',
      '    },',
      '    "metrics_collected": {',
      '      "mem": {',
      '        "measurement": ["mem_used_percent"]',
      '      },',
      '      "disk": {',
      '        "measurement": ["used_percent"],',
      '        "resources": ["/"]',
      '      }',
      '    }',
      '  }',
      '}',
      'EOF',
      'chmod 600 /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json',
      '/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json',
    );

    // EC2 instance configuration.
    this.instance = new ec2.Instance(this, 'VanguardOpsHost', {
      vpc: this.vpc,
      vpcSubnets: {
        subnetType: ec2.SubnetType.PUBLIC,
      },
      securityGroup: this.securityGroup,
      role: this.instanceRole,

      instanceType:
        props.instanceType ??
        ec2.InstanceType.of(
          ec2.InstanceClass.T3,
          ec2.InstanceSize.MICRO,
        ),

      machineImage: ec2.MachineImage.latestAmazonLinux2023(),

      // Require IMDSv2 for improved instance metadata security.
      requireImdsv2: true,

      userData,

      // Encrypted root EBS volume.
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
