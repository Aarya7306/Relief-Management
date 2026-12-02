# Vanguard Ops — AWS CDK Infrastructure

> **Capstone Project:** *Intelligent Cloud Operations and Automation for Disaster Management using AWS CDK and Jenkins*

This directory contains the AWS Cloud Development Kit (AWS CDK v2, TypeScript) infrastructure-as-code definitions, unit tests, and operational automation resources for the **Vanguard Ops** disaster relief management platform.

---

## 1. Architecture Overview

The cloud architecture hosts the existing Dockerized Vanguard Ops full-stack application (`Node.js` + `Express` + `React` + `node:sqlite`) on Amazon EC2 while integrating managed AWS storage, monitoring, and event-driven automation:

```text
+-------------------------------------------------------------------+
| VanguardOpsStorageStack                                           |
|  - Amazon S3 Bucket (SQLite backups, SSE-S3, TLS-only, Versioned) |
|  - Amazon DynamoDB Table (Cloud operational incidents, PAY/REQ)   |
+---------------------------------+---------------------------------+
                                  |
          +-----------------------+-----------------------+
          v                                               v
+---------------------------------------+   +---------------------------------------+
| VanguardOpsComputeStack               |   | VanguardOpsObservabilityStack         |
|  - Lookup-free Public VPC (no NAT GW) |   |  - SNS Operational Alerts Topic (KMS) |
|  - Security Group (Port 80; no SSH)   |   |  - CloudWatch EC2 CPU Alarm (>= 80%)  |
|  - EC2 t3.micro (AL2023 + Docker/Nginx)|  |  - CloudWatch Dashboard               |
|  - CloudWatch LogGroup + CW Agent     |   |  - EventBridge Rules (Cron + EC2/CW)  |
|  - Least-Privilege EC2 Instance Role  |   |  - Node.js 22 Incident Lambda + Role  |
+---------------------------------------+   +---------------------------------------+
```

### Database Strategy (SQLite + S3 + DynamoDB)
- **Existing Application Database (`node:sqlite`)**: Kept intact inside the persistent Docker volume (`vanguard_relief_data` mounted at `/app/data`, storing `/app/data/vanguard_ops.sqlite`). Both [docker-compose.yml](../docker-compose.yml) (`container_name: vanguard-ops`) and `/opt/vanguard-ops/backup-sqlite.sh` use the fixed container name `vanguard-ops` so backups remain consistent without relying on Compose project-prefixed names. No unnecessary schema rewrite or forced migration is performed.
- **Amazon S3 (`BackupStorageConstruct`)**: Stores periodic encrypted SQLite backups under the `backups/` prefix, transitions objects to `STANDARD_IA` after 30 days, and expires noncurrent versions after 90 days.
- **Amazon DynamoDB (`IncidentRecordsConstruct`)**: Stores cloud operational incident telemetry (EC2 state transitions, CloudWatch alarm changes, and scheduled health checkpoints) with TTL expiration and a `status-recordedAt-index` GSI.

### AWS CDK Construct Library, Toolkit, and CDK Blocks Evaluation
- **AWS CDK Construct Library (`aws-cdk-lib` + `constructs`)**: Used as the primary L2/L3 construct foundation across all 8 AWS services (`IAM`, `EC2`, `S3`, `CloudWatch`, `SNS`, `Lambda`, `EventBridge`, `DynamoDB`).
- **AWS CDK Toolkit (`aws-cdk`)**: Used for offline template synthesis (`cdk synth`), change inspection (`cdk diff`), and stack listing (`cdk ls`).
- **AWS CDK Blocks Library (`@aws-cdk-blocks/*`) Evaluation**: The official AWS CDK Blocks packages (`@aws-cdk-blocks/core`, `@aws-cdk-blocks/bb-file-bucket`, `@aws-cdk-blocks/bb-kv-store`) were inspected directly prior to implementation. Because `FileBucket` and `KVStore` require a `BlocksStack`/`BlocksBackend` root (which automatically provisions an API Gateway REST API, shared Lambda handler, Resource Groups, and a shared `BlocksRole`), hide underlying `bucket`/`table` properties as TypeScript `private`, and enforce ESM `--conditions=cdk`, they conflict with Vanguard Ops' EC2 Docker hosting model and strict least-privilege IAM separation. Modular L3 CDK constructs built with `aws-cdk-lib` were chosen instead (Option A).

---

## 2. Folder Structure

```text
infrastructure/
├── README.md                              # Infrastructure & operations guide
└── cdk/
    ├── bin/
    │   └── vanguard-ops.ts                # Lookup-free CDK App entrypoint (3 stacks)
    ├── lib/
    │   ├── constructs/
    │   │   ├── backup-storage.ts          # Hardened S3 backup bucket construct
    │   │   ├── incident-records.ts        # DynamoDB operational incidents table construct
    │   │   ├── ec2-app-host.ts            # VPC, SG, AL2023 EC2 Docker host, EC2 IAM role
    │   │   └── ops-monitoring.ts          # CloudWatch, SNS, Lambda, EventBridge construct
    │   ├── stacks/
    │   │   ├── storage-stack.ts           # Stateful S3 + DynamoDB stack
    │   │   ├── compute-stack.ts           # Network + EC2 Docker host stack
    │   │   └── observability-stack.ts     # Monitoring, alerting & automation stack
    │   └── lambda/
    │       └── incident-handler.js        # Node.js 22 operational incident Lambda
    ├── test/
    │   └── vanguard-ops.test.ts           # CDK Template assertions unit tests
    ├── cdk.json
    ├── jest.config.js
    ├── package.json
    └── tsconfig.json
```

---

## 3. IAM Roles & Least-Privilege Permissions

No permanent IAM users or static access keys (`AWS::IAM::User`, `AWS::IAM::AccessKey`) are created anywhere in the CDK stacks.

| Role | Trust Principal | Granted Permissions | Scope / Constraints |
|---|---|---|---|
| **EC2 Instance Role** (`Ec2InstanceRole`) | `ec2.amazonaws.com` | `s3:PutObject*`, `s3:Abort*` | Scoped strictly to `backups/*` in the backup S3 bucket via `grantPut(role, 'backups/*')`. |
| | | `logs:CreateLogStream`, `logs:PutLogEvents`, `logs:DescribeLogStreams` | Scoped strictly to `/vanguard-ops/application` log group via `appLogGroup.grantWrite(role)` and log-group ARN policy. |
| | | `cloudwatch:PutMetricData` | `Resource: "*"` is required by AWS IAM for `PutMetricData`, constrained via `StringEquals` on `cloudwatch:namespace = VanguardOps/Application`. |
| | | `ssm:GetParameter`, `kms:Decrypt` | Scoped strictly to `/vanguard-ops/prod/jwt-secret` parameter ARN (`kms:Decrypt` conditioned on `kms:ViaService = ssm.<region>.amazonaws.com` and `kms:EncryptionContext:PARAMETER_ARN`). |
| | | `AmazonSSMManagedInstanceCore` | Enables AWS Systems Manager Session Manager access without opening SSH port 22. |
| **Lambda Execution Role** (`IncidentHandlerRole`) | `lambda.amazonaws.com` | DynamoDB CRUD + Query | Scoped strictly to `OperationalIncidentsTable` and its GSI via `grantReadWriteData(role)`. |
| | | `sns:Publish` | Scoped strictly to `OperationalAlertsTopic` via `grantPublish(role)`. |
| | | `logs:CreateLogStream`, `logs:PutLogEvents` | Scoped strictly to `/aws/lambda/vanguard-ops-incident-handler` via `lambdaLogGroup.grantWrite(role)` (avoids wildcard `AWSLambdaBasicExecutionRole`). |

### Secure Future Jenkins Deployment Authentication
The local CI stages in [Jenkinsfile](../Jenkinsfile) (Stages 1–12) run offline without AWS credentials or deployment. Registry publishing (`PUBLISH_DOCKER_IMAGE=false`) and EC2 SSM deployment (`DEPLOY_TO_AWS_EC2=false`) are disabled by default and additionally gated by explicit manual approval (`input`). When AWS deployment is enabled in the future:
1. **Do NOT** generate IAM User access keys (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`) or commit secrets.
2. **Preferred approaches**:
   - **Jenkins hosted on EC2**: Attach an EC2 Instance Profile IAM Role to the Jenkins agent and use `sts:AssumeRole` into a scoped `VanguardOpsDeploymentRole` (granting `ssm:SendCommand` and `ssm:GetCommandInvocation` on the target EC2 instance).
   - **External / GitHub-integrated CI**: Configure an IAM OIDC Identity Provider (`sts:AssumeRoleWithWebIdentity`) with short-lived temporary tokens.
3. **Least-privilege deployment policy**: Grant the deployment role permission only to assume CDK bootstrap roles (`arn:aws:iam::<ACCOUNT_ID>:role/cdk-*`) and run scoped SSM commands on the `VanguardOps` EC2 host rather than `AdministratorAccess`.
4. **Required Jenkins Credentials**:
   - `vanguard-ops-jwt-secret` (**Secret text**): used by local Smoke Test and Docker Compose stages.
   - `dockerhub-credentials` (**Username with password**, optional): used only when `PUBLISH_DOCKER_IMAGE=true` with your own `DOCKER_IMAGE` repo.
5. **EC2 Runtime Secret (`JWT_SECRET_SSM_PARAM`)**: Create the EC2 production `JWT_SECRET` in AWS SSM Parameter Store (`SecureString`, default `/vanguard-ops/prod/jwt-secret`) prior to first boot or Stage 14. `Ec2InstanceRole` already grants least-privilege `ssm:GetParameter` and scoped `kms:Decrypt` (`kms:ViaService` + `kms:EncryptionContext:PARAMETER_ARN`) for that parameter so the secret is fetched on EC2 and never passes through SSM `SendCommand` arguments.

### Secure Container Image Pull & Runtime Secrets on EC2
- Never hardcode Docker Hub/GHCR tokens, `JWT_SECRET`, or passwords in CDK source code or EC2 User Data.
- On EC2, Nginx forwards public port `80` to `127.0.0.1:5000` (port `5000` is kept internal-only), and the container should be launched with `--name vanguard-ops` and `-p 127.0.0.1:5000:5000 --env-file /opt/vanguard-ops/aws-runtime.env` so `/opt/vanguard-ops/backup-sqlite.sh` can back up `/app/data/vanguard_ops.sqlite`.
- Supply private registry credentials and `JWT_SECRET` only at deploy/runtime via **Jenkins Credentials** (over AWS SSM Session Manager / `SendCommand`), **AWS Systems Manager Parameter Store (`SecureString`)**, or **AWS Secrets Manager** (granting the EC2 role read access strictly to the specific parameter/secret ARN when enabled).

---

## 4. Local Setup & Validation (No AWS Credentials Required)

All CDK TypeScript compilation, synthesis, and unit tests run offline without AWS credentials or account lookups:

```bash
cd infrastructure/cdk

# 1. Install dependencies
npm ci

# 2. Type-check / compile TypeScript
npm run build

# 3. Run CDK unit tests (Jest + aws-cdk-lib/assertions)
npm test

# 4. Synthesize CloudFormation templates
npx cdk synth
```

To also run the existing Vanguard Ops application validation from the repository root:

```bash
npm test
npm run build:client
```

---

## 5. Locally Tested vs. Requires Real AWS Environment

| Capability | Status | Verification Scope |
|---|---|---|
| TypeScript compilation (`tsc --noEmit`) | **Tested Locally** | Verified offline with zero errors. |
| CDK template synthesis (`cdk synth`) | **Tested Locally** | Synthesizes all 3 CloudFormation templates without AWS credentials or context lookups. |
| CDK Assertions unit tests (`jest`) | **Tested Locally** | Verifies IAM roles/policies, S3 security, DynamoDB schema, EC2/VPC/SG, CloudWatch, SNS, Lambda, and EventBridge resources. |
| Vanguard Ops backend API & health tests | **Tested Locally** | Verified via `npm test --prefix server`. |
| `cdk bootstrap` & `cdk deploy --all` | **Requires Real AWS** | Not executed; requires AWS account, region, and deployment permissions. |
| Live EC2 UserData Docker pull/run & SSM session | **Requires Real AWS** | Requires running EC2 instance in an AWS VPC. |
| Live S3 SQLite backup cron upload | **Requires Real AWS** | Requires deployed EC2 host and S3 bucket. |
| Live CloudWatch Alarm → SNS email/SMS & EventBridge → Lambda → DynamoDB | **Requires Real AWS** | Requires deployed stacks and confirmed SNS subscription. |

---

## 6. Future AWS Deployment Instructions

Once valid AWS credentials and lab/account permissions are configured:

```bash
cd infrastructure/cdk

# 1. Bootstrap CDK once per AWS account & region
npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION>

# 2. Preview infrastructure changes
npx cdk diff

# 3. Deploy all stacks
npx cdk deploy --all

# 4. Subscribe an email address to the operational SNS topic (optional)
aws sns subscribe \
  --topic-arn <AlertTopicArn-from-Output> \
  --protocol email \
  --notification-endpoint <ops-email@example.com>
```

---

## 7. Expected AWS Resources & Estimated Cost Notes

| Service | Resource | Free Tier / Low-Cost Notes |
|---|---|---|
| **EC2** | 1× `t3.micro` + 20 GB GP3 EBS | Eligible under AWS Free Tier (750 hrs/mo for 12 months on new accounts); otherwise ~$7.50–$10/month in `us-east-1`. |
| **VPC** | 1× Public VPC (`10.40.0.0/16`), **0 NAT Gateways** | Eliminates ~$32+/month NAT Gateway cost. |
| **S3** | 1× Backup Bucket (SSE-S3, IA lifecycle) | First 5 GB free (12 mo), minimal cost for small SQLite backups. |
| **DynamoDB** | 1× On-Demand Table (`PAY_PER_REQUEST`) | 25 GB storage + 25 WCU/RCU equivalent Free Tier; near-zero cost for operational incident volume. |
| **Lambda** | 1× Node.js 22 Function (256 MB) | 1M requests + 400,000 GB-seconds/month Always Free. |
| **EventBridge** | 3× Rules (1 scheduled + 2 AWS service events) | AWS service events and scheduled rules at low frequency incur negligible/zero cost. |
| **CloudWatch** | 2× LogGroups (30-day retention), 1× Alarm, 1× Dashboard | Up to 10 alarms, 3 dashboards, 5 GB log ingestion/month Always Free. |
| **SNS** | 1× Operational Alert Topic | 1,000 email notifications/month free. |

---

## 8. Cleanup Instructions

To tear down deployed resources and stop recurring charges:

```bash
cd infrastructure/cdk
npx cdk destroy --all
```

> **Note:** By default, `VanguardOpsStorageStack` sets `RemovalPolicy.RETAIN` on the S3 backup bucket and DynamoDB table to protect disaster-recovery data from accidental deletion. If deleting a temporary lab environment completely, empty and delete the retained S3 bucket and DynamoDB table via the AWS Console or CLI after `cdk destroy --all`.
