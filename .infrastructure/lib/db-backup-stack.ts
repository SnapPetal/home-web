import {
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
  CfnOutput,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";

/**
 * Deep Archive backups written by the Nextcloud instance.
 *
 * The glacier cron in `.infrastructure/nextcloud/user-data.sh` uploads
 * database dumps and the weekly file archive with storage class DEEP_ARCHIVE.
 * The IAM user can write and read objects. It cannot delete them. The
 * lifecycle rule expires objects after 190 days. Credentials stay in
 * `nextcloud-db-backup-user-secret-key`.
 */
export class DbBackupStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Service account used by the Nextcloud instance's glacier cron.
    const backupUser = new iam.User(this, "DbBackupUser", {
      userName: "nextcloud-db-backup-user",
    });
    backupUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Deep Archive bills a 180-day minimum per object, so expire just after
    // that to avoid early-deletion charges.
    const glacierBucket = new s3.Bucket(this, "GlacierBackupBucket", {
      bucketName: "nextcloud-glacier-backups-thonbecker",
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "glacier-backup-190day-expiry",
          enabled: true,
          expiration: Duration.days(190),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    backupUser.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        // No DeleteObject: a compromised instance must not be able to erase
        // backups. Expiration is handled by the bucket lifecycle rule.
        actions: ["s3:PutObject", "s3:GetObject", "s3:AbortMultipartUpload"],
        resources: [glacierBucket.arnForObjects("*")],
      }),
    );

    backupUser.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:ListBucket", "s3:GetBucketLocation"],
        resources: [glacierBucket.bucketArn],
      }),
    );

    const accessKey = new iam.CfnAccessKey(this, "DbBackupUserAccessKey", {
      userName: backupUser.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new secretsmanager.Secret(this, "DbBackupUserSecretKey", {
      secretName: "nextcloud-db-backup-user-secret-key",
      secretObjectValue: {
        service: SecretValue.unsafePlainText("nextcloud-db-backup"),
        accessKeyId: SecretValue.resourceAttribute(accessKey.ref),
        secretAccessKey: SecretValue.resourceAttribute(
          accessKey.attrSecretAccessKey,
        ),
        region: SecretValue.unsafePlainText(CONFIG.region),
        bucket: SecretValue.unsafePlainText(glacierBucket.bucketName),
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, "GlacierBucketName", {
      value: glacierBucket.bucketName,
      description: "Deep Archive backup S3 bucket name",
    });

    new CfnOutput(this, "AccessKeyId", {
      value: accessKey.ref,
      description: "Access Key ID for the DB backup IAM user",
    });

    new CfnOutput(this, "SecretKeySecretName", {
      value: "nextcloud-db-backup-user-secret-key",
      description: "Secrets Manager secret holding the IAM secret access key",
    });
  }
}
