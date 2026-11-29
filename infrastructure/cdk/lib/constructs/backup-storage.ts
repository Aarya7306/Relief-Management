import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface BackupStorageConstructProps {
  /** Removal policy for the backup bucket (defaults to RETAIN for disaster-data safety). */
  readonly removalPolicy?: cdk.RemovalPolicy;
  /** Number of days before backup objects transition to Infrequent Access storage. */
  readonly transitionToIaDays?: number;
  /** Number of days after which noncurrent backup object versions expire. */
  readonly noncurrentExpirationDays?: number;
}

/**
 * Provisions a hardened Amazon S3 bucket for Vanguard Ops SQLite database backups
 * and operational artifacts, enforcing TLS, block public access, versioning, and lifecycle rules.
 */
export class BackupStorageConstruct extends Construct {
  public readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: BackupStorageConstructProps = {}) {
    super(scope, id);

    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;
    const transitionDays = props.transitionToIaDays ?? 30;
    const noncurrentDays = props.noncurrentExpirationDays ?? 90;

    this.bucket = new s3.Bucket(this, 'BackupBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      autoDeleteObjects: removalPolicy === cdk.RemovalPolicy.DESTROY,
      lifecycleRules: [
        {
          id: 'TransitionBackupsToIA',
          prefix: 'backups/',
          enabled: true,
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(transitionDays),
            },
          ],
          noncurrentVersionExpiration: cdk.Duration.days(noncurrentDays),
        },
        {
          id: 'AbortIncompleteMultipartUploads',
          enabled: true,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
      ],
    });
  }
}
